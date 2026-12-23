/**
 * What the emitters of a concrete `mono` kTVM module share: the C99 backend
 * (`ktvm/llvm`), the WebAssembly backend (`ktvm/wasm`), and uVM (`uvm`).
 *
 *   - Global Moore-minimized schema table with interned tags
 *   - Canonical `k-wire` bits of pattern headers and tags
 *   - 16-byte rows and layout of the static tables
 *   - Index maps and block order of `kernel`s
 */

import { childBodies, unpackInt32Base64 } from "./ast.mjs";
import { compareLabels, compileSchemaExprToPlist, mooreMinimize } from "./schema.mjs";
import { BitDeque } from "./bit-deque.mjs";
import { dequeToPaddedBytes, encodePayloadToDeque } from "./wire.mjs";
import { Value } from "../Value.mjs";
import { choiceWidth, CORE_PATTERN_PROPERTY_LIST } from "../codecs/runtime/prefix-codec.mjs";
import { textToStringValue } from "../codecs/runtime/unicode-string.mjs";

// --- Pattern Headers and Tags ---

const UNIT = Value.product({});

function bitsValue(n) {
  const digits = n === 0 ? "" : n.toString(2);
  return [...digits].reduce((tail, bit) => Value.variant(bit, tail), Value.variant("_", UNIT));
}

function listValue(items) {
  return items.reduceRight(
    (cdr, car) => Value.variant("cons", Value.product({ car, cdr })),
    Value.variant("nil", UNIT)
  );
}

function propertyListToPatternVal(plist) {
  return listValue(plist.map(([kind, edges]) => {
    if (kind === "any") return Value.variant("any", UNIT);
    return Value.variant(kind, listValue(edges.map(([label, target]) =>
      Value.product({ label: textToStringValue(label), target: bitsValue(target) })
    )));
  }));
}

function encodePatternValueBits(value, rootId) {
  const dq = new BitDeque(-1);
  encodePayloadToDeque(value, CORE_PATTERN_PROPERTY_LIST, dq, rootId);
  const bitLen = dq.length;
  const bytes = dequeToPaddedBytes(dq);
  dq.release();
  return { bytes, bitLen };
}

/** The `k-wire` header of the pattern `plist`: `{ bytes, bitLen }`. */
export function encodePatternHeaderBits(plist) {
  return encodePatternValueBits(propertyListToPatternVal(plist), 0);
}

/** The `k-wire` bits of a tag as it is written in a pattern header: `{ bytes, bitLen }`. */
export function encodeTagWireBits(tag) {
  return encodePatternValueBits(textToStringValue(String(tag)), 7);
}

// --- Schemas ---

/** The proc or kernel called `name`. */
export function findCallable(mod, name) {
  return [...(mod.kernels || []), ...(mod.procs || [])].findLast((callable) => callable.name === name);
}

/**
 * Intern every schema and tag that `mod` refers to. `schemaNodes[id]` is
 * `{ id, key, kind: "union" | "product", edges: [{ label, tagId, ordinal, target }], width }`,
 * with one node for each class of equivalent schemas; id 0 is `unit`.
 */
export function internModuleSchemas(mod, entryTarget) {
  const schemaDecls = new Map((mod.schemas || []).map((s) => [s.name, s]));
  const tagToId = new Map();
  const tagStrings = [];
  const internTag = (tag) => {
    const s = String(tag);
    if (!tagToId.has(s)) {
      tagToId.set(s, tagStrings.length);
      tagStrings.push(s);
    }
    return tagToId.get(s);
  };

  const plistCache = new Map();
  const resolvePlist = (expr) => {
    const key = JSON.stringify(expr);
    if (!plistCache.has(key)) {
      const raw = compileSchemaExprToPlist(expr, schemaDecls, { allowOpen: false });
      plistCache.set(key, mooreMinimize(raw, 0).plist);
    }
    return plistCache.get(key);
  };

  const nodeByKey = new Map();
  const schemaNodes = [];
  const internPlist = (plist) => {
    const min = mooreMinimize(plist, 0);
    if (nodeByKey.has(min.key)) return nodeByKey.get(min.key).id;
    // Register all states before their edges, which may be cyclic
    const added = [];
    const ids = min.plist.map(([kind, edges], i) => {
      const { key } = i === 0 ? min : mooreMinimize(min.plist, i);
      if (!nodeByKey.has(key)) {
        const isUnion = kind === "closed-union";
        const node = {
          id: schemaNodes.length,
          key,
          kind: isUnion ? "union" : "product",
          edges: [],
          width: isUnion ? choiceWidth(edges.length) : 0
        };
        schemaNodes.push(node);
        nodeByKey.set(key, node);
        added.push([node, edges]);
      }
      return nodeByKey.get(key).id;
    });
    for (const [node, edges] of added) {
      node.edges = edges.map(([label, target], ordinal) => ({
        label,
        tagId: internTag(label),
        ordinal,
        target: ids[target]
      }));
    }
    return ids[0];
  };
  const internSchemaExpr = (expr) => internPlist(resolvePlist(expr));

  internPlist([["closed-product", []]]); // ID 0 = unit
  const inPlist = resolvePlist(entryTarget.inputs[0].schema);
  const outPlist = resolvePlist(entryTarget.outputs[0].schema);
  const inSchemaId = internPlist(inPlist);
  const outSchemaId = internPlist(outPlist);

  const internStmts = (stmts) => {
    for (const s of stmts || []) {
      for (const expr of [s.nextSchema, s.schema, s.srcSchema, s.dstSchema]) if (expr) internSchemaExpr(expr);
      if (s.tag !== undefined) internTag(s.tag);
      childBodies(s).forEach((body, i) => {
        for (const p of s.arms?.[i]?.patterns || []) if (p.kind === "tag") internTag(p.tag);
        internStmts(body);
      });
    }
  };
  for (const { inputs, outputs, body, blocks } of [...(mod.procs || []), ...(mod.kernels || [])]) {
    for (const port of [...inputs, ...outputs]) internSchemaExpr(port.schema);
    internStmts(body);
    for (const b of blocks || []) internStmts(b.stmts);
  }

  return {
    inPlist,
    outPlist,
    inSchemaId,
    outSchemaId,
    tagStrings,
    tagToId,
    internTag,
    schemaNodes,
    internSchemaExpr,
    resolvePlist
  };
}

// --- Static Tables ---

const ENTRY_KINDS = ["CONT", "EXIT", "NEED_MORE", "FAIL"];
const EXIT = 1;
const NEED_MORE = 2;
const FAIL = 3;

function entryKindCode(kind, missingKind) {
  const code = ENTRY_KINDS.indexOf(typeof kind === "string" ? kind : kind?.ident ?? missingKind);
  return code < 0 ? FAIL : code;
}

/** Rows of a table given as `packed_base64`, as `[w0, w1]` pairs, or null if it lists its entries. */
export function unpackTableRows(t) {
  if (!t.packedBase64) return null;
  const words = unpackInt32Base64(t.packedBase64);
  const stride = t.props?.stride || 2;
  return Array.from({ length: Math.floor(words.length / stride) }, (_, i) =>
    t.kind === "chunk_table" ? [words[i * stride], stride >= 2 ? words[i * stride + 1] : 0] : [NEED_MORE, 0]
  );
}

/**
 * The 16-byte rows of table `t`, at least `minRows`: `{ bytes, numEntries }`. A row that
 * is not given asks for more input; `missingKind` stands for a row without a kind.
 */
export function packTableRows(t, { packedRows = unpackTableRows(t), minRows = 0, missingKind = "NEED_MORE" } = {}) {
  const entries = t.entries || [];
  const numEntries = packedRows
    ? packedRows.length
    : entries.reduce((count, row) => Math.max(count, row.index + 1), 0);
  const bytes = new Uint8Array(Math.max(minRows, numEntries) * 16);
  const dv = new DataView(bytes.buffer);
  const writeRow = (index, head, word0, word1) => {
    head.forEach((value, i) => dv.setUint8(index * 16 + i, value & 0xff));
    dv.setUint32(index * 16 + 8, word0 >>> 0, true);
    dv.setUint32(index * 16 + 12, word1 >>> 0, true);
  };

  if (packedRows) {
    packedRows.forEach(([w0, w1], i) => {
      writeRow(i, [w0 & 3, (w0 >>> 2) & 0x3f, w0 >>> 8, w0 >>> 16, w0 >>> 24], w1, 0);
    });
    return { bytes, numEntries };
  }

  for (let i = 0; i < numEntries; i++) bytes[i * 16] = NEED_MORE;
  for (const { index, value: v } of entries) {
    const kind = entryKindCode(v.kind, missingKind);
    const target = (kind === EXIT ? v.exit : v.next_q) ?? 0;
    if (t.kind === "stack_table") {
      const head = [kind, target, v.shift_stream ?? 0, v.pop_stack ?? 0, v.push_stack_len ?? 0, v.emit_len ?? 0];
      writeRow(index, head, v.push_stack_word ?? 0, v.emit_word ?? 0);
      continue;
    }
    const itemOf = (list, i) => list?.[i] ?? 0;
    const head = t.kind === "fsm_table"
      ? [kind, v.exit ?? 0, itemOf(v.shift, 0), 0]
      : [kind, target, itemOf(v.shift, 0), itemOf(v.shift, 1)];
    head.push(itemOf(v.emit_len, 0), itemOf(v.emit_len, 1));
    writeRow(index, head, itemOf(v.emit_word, 0), itemOf(v.emit_word, 1));
  }
  return { bytes, numEntries };
}

const identOf = (value, missing) => value?.ident ?? value ?? missing;
/** 1 for the output mode `unshift`, 0 for `push`. */
export const unshiftFlag = (mode) => (identOf(mode, "push") === "unshift" ? 1 : 0);

/**
 * The properties of table `t` as numbers. `inputs` holds the raw bits, the bits left after
 * compression, and the compression mask (-1: none) of two inputs.
 */
export function tableLayout({ kind, props }) {
  if (kind === "chunk_table") {
    const inputs = props.inputs || [];
    const outputs = props.outputs || [];
    const inputLayout = (inp) => [
      inp?.raw_bits ?? 0,
      inp?.eff_bits ?? inp?.raw_bits ?? 0,
      typeof inp?.compress?.mask === "number" ? inp.compress.mask | 0 : -1
    ];
    return {
      kindId: 0,
      states: props.states ?? 1,
      numInputs: inputs.length,
      numOutputs: outputs.length,
      inputs: [...inputLayout(inputs[0]), ...inputLayout(inputs[1])],
      modes: [unshiftFlag(outputs[0]?.mode), unshiftFlag(outputs[1]?.mode)],
      stackBits: 0,
      stackStride: 0
    };
  }
  if (kind === "stack_table") {
    const streamBits = props.stream_bits ?? 0;
    const stackBits = props.stack_bits ?? 0;
    const isDepthOnly = identOf(props.stack_encoding, "bits") === "depth_only";
    return {
      kindId: 1,
      states: props.states ?? 1,
      numInputs: 1,
      numOutputs: 1,
      inputs: [streamBits, streamBits, isDepthOnly ? 1 : 0, 0, 0, -1], // the mask holds the stack encoding
      modes: [unshiftFlag(props.output_mode), 0],
      stackBits,
      stackStride: isDepthOnly ? stackBits + 1 : (1 << (stackBits + 1)) - 1
    };
  }
  const inputBits = props.input_bits ?? 0;
  return {
    kindId: 2,
    states: 1,
    numInputs: 1,
    numOutputs: (props.outputs || []).length || 1,
    inputs: [inputBits, inputBits, -1, 0, 0, -1],
    modes: [0, 0],
    stackBits: 0,
    stackStride: 0
  };
}

/** Every byte as two hexadecimal digits */
export const HEX_BYTES = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"));

/** C initializer of the bytes of a non-empty array. */
export function formatCBytes(bytes) {
  const texts = Array.from(bytes, (byte) => `0x${HEX_BYTES[byte]}`);
  const rows = [];
  for (let i = 0; i < texts.length; i += 24) rows.push("  " + texts.slice(i, i + 24).join(", "));
  return "{\n" + rows.join(",\n") + "\n}";
}

/**
 * C declarations of the tables of `mod`, in arrays `<prefix>_TBL_DATA_<i>` and descriptors
 * `<prefix>_TBL_META_<i>` of type `metaType`: `{ decls, varByName, totalBytes }`.
 */
export function emitCTables(mod, prefix, metaType) {
  const decls = [];
  const varByName = new Map();
  let totalBytes = 0;
  for (const [i, t] of (mod.tables || []).entries()) {
    const { bytes, numEntries } = packTableRows(t, { minRows: 1 });
    const { kindId, states, numInputs, numOutputs, inputs, modes, stackBits, stackStride } = tableLayout(t);
    const dataVar = `${prefix}_TBL_DATA_${i}`;
    const metaVar = `${prefix}_TBL_META_${i}`;
    const fields = [
      kindId, states, numInputs, numOutputs, ...inputs, ...modes, stackBits, stackStride, numEntries, dataVar
    ];
    decls.push(`static const uint8_t ${dataVar}[] = ${formatCBytes(bytes)};`);
    decls.push(`static const ${metaType} ${metaVar} = { ${fields.join(", ")} };`);
    varByName.set(t.name, metaVar);
    totalBytes += bytes.length;
  }
  return { decls, varByName, totalBytes };
}

// --- Statements and Kernels ---

/** Channel names of the `fields` of a `mux` or `demux`, in the order of their labels on the wire. */
export function fieldNamesInOrder(fields) {
  return [...fields].sort((a, b) => compareLabels(a.label, b.label)).map((f) => f.name);
}

/** Mask of the inputs of a `switch` that at least one arm tests. */
export function testedInputMask(arms) {
  let mask = 0;
  for (const { patterns } of arms) {
    patterns.forEach((p, j) => {
      if (p.kind === "tag") mask |= 1 << j;
    });
  }
  return mask;
}

/** Position of every port, register, stack and temporary of `kernel`, by name. */
export function indexKernel(kernel) {
  const indexNames = (items) => new Map(items.map(({ name }, i) => [name, i]));
  const tempToIdx = new Map();
  for (const { stmts } of kernel.blocks || []) {
    for (const s of stmts) {
      if ((s.op === "peek_bits" || s.op === "stack_pop") && !tempToIdx.has(s.dst)) tempToIdx.set(s.dst, tempToIdx.size);
    }
  }
  return {
    inToIdx: indexNames(kernel.inputs),
    outToIdx: indexNames(kernel.outputs),
    regToIdx: indexNames(kernel.regs || []),
    stackToIdx: indexNames(kernel.stacks || []),
    tempToIdx
  };
}

/** The blocks of `kernel` with `entry` first. */
export function entryFirst({ blocks = [] }) {
  return [...blocks.filter((b) => b.label === "entry"), ...blocks.filter((b) => b.label !== "entry")];
}

const SUSPEND_OPS = new Set([
  "peek_bits", "shift_bits", "shift_tag", "drain_guard", "dpda_copy", "dpda_coerce", "yield"
]);
const SPLIT_AFTER_OPS = new Set(["drain_guard", "dpda_copy", "dpda_coerce", "yield"]);

/**
 * Split the blocks of `kernel` around every suspend point, so that a resumed kernel never
 * repeats side effects: `{ states: [{ id, stmts, term, nextId }], labelToId }`. State 0 is
 * `entry`; a state that is not the last one of its block has no `term` but a `nextId`.
 */
export function splitKernelStates(kernel) {
  const labelToId = new Map();
  const states = [];
  for (const { label, stmts, term } of entryFirst(kernel)) {
    labelToId.set(label, states.length);
    const chunks = [[]];
    for (const s of stmts) {
      const chunk = chunks[chunks.length - 1];
      if (SUSPEND_OPS.has(s.op) && chunk.length > 0) {
        chunks.push([s]);
        continue;
      }
      chunk.push(s);
      if (SPLIT_AFTER_OPS.has(s.op)) chunks.push([]);
    }
    if (chunks.length > 1 && chunks[chunks.length - 1].length === 0) chunks.pop();
    chunks.forEach((chunk, i) => {
      const id = states.length;
      const isLast = i === chunks.length - 1;
      states.push({ id, stmts: chunk, term: isLast ? term : null, nextId: isLast ? null : id + 1 });
    });
  }
  return { states, labelToId };
}
