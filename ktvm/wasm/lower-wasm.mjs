/**
 * Concrete `mono` kTVM -> WebAssembly Text (`WAT`) Compiler (Milestone 4).
 *
 * Lowers a validated concrete `mono` kTVM module (including unoptimized procs,
 * fused kernels, virtual stacks, SWAR-compressed `chunk_table`s, `stack_table`s,
 * and `fsm_table`s) into a standalone, zero-JS-callback WAT module backed by
 * `k/ktvm/wasm/runtime.wat`.
 *
 * Key properties:
 *   - Global Moore-minimized schema DFA deduplication (`schemasEquivalent` = `i32.eq`).
 *   - Static linear-memory data segments for schema tables, chunk/stack/FSM tables,
 *     switch/spec descriptors, and pre-encoded output `k-wire` headers.
 *   - Straight-line Wasm instantiation functions for all `proc`s, `switch` arms,
 *     and `spec` branches (no bytecode interpreter).
 *   - Native Wasm `br_table` state machines for all compiled `kernel`s with
 *     suspend-point splitting and zero-overhead hot table bursts.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { collectSwitchOuterIO } from "../ast.mjs";
import {
  HEX_BYTES,
  encodePatternHeaderBits,
  findCallable,
  indexKernel,
  internModuleSchemas,
  packTableRows,
  splitKernelStates,
  tableLayout,
  testedInputMask,
  unshiftFlag
} from "../emit-common.mjs";
import { productFields } from "../schema.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let _runtimeWat = null;
function getRuntimeWat() {
  if (_runtimeWat === null) {
    const localPath = path.join(__dirname, "runtime.wat");
    const local = fs.existsSync(localPath) ? fs.readFileSync(localPath, "utf8") : "";
    // The browser bundle has no module folder: there, localPath names the runtime of the kVM backend
    _runtimeWat = local.includes("ktvm_run_wire") ? local : fs.readFileSync("ktvm/wasm/runtime.wat", "utf8");
  }
  return _runtimeWat;
}

function encodeBytesToWatString(bytes) {
  let out = "";
  for (const b of bytes) out += "\\" + HEX_BYTES[b];
  return out;
}

class DataBuilder {
  constructor(startOffset = 256) {
    this.offset = startOffset;
    this.chunks = []; // { offset, bytes: Uint8Array }
  }

  align(a = 4) {
    this.offset = (this.offset + (a - 1)) & ~(a - 1);
  }

  emitBytes(bytes) {
    this.align(4);
    const addr = this.offset;
    if (bytes.length > 0) {
      this.chunks.push({ offset: addr, bytes });
      this.offset += bytes.length;
    }
    return addr;
  }

  emitI32Array(ints) {
    const bytes = new Uint8Array(ints.length * 4);
    const dv = new DataView(bytes.buffer);
    ints.forEach((value, i) => dv.setInt32(i * 4, value | 0, true));
    return this.emitBytes(bytes);
  }

  toWatDataSegments() {
    if (this.chunks.length === 0) return "";
    // Merge contiguous/nearby chunks into a single compact static image!
    const start = this.chunks[0].offset;
    const merged = new Uint8Array(this.offset - start);
    for (const c of this.chunks) {
      merged.set(c.bytes, c.offset - start);
    }
    // Emit in 4096-byte WAT data segments for fast wabt parsing
    const lines = [];
    const CHUNK = 4096;
    for (let off = 0; off < merged.length; off += CHUNK) {
      lines.push(`  (data (i32.const ${start + off}) "${encodeBytesToWatString(merged.subarray(off, off + CHUNK))}")`);
    }
    return lines.join("\n");
  }
}

export function encodeHeaderBitsForPlist(plist) {
  const { bytes, bitLen } = encodePatternHeaderBits(plist);
  return { bytes: new Uint8Array(bytes), bitLen };
}

/** Rows of a chunk table given only as `packed_base64`; the rows it leaves out ask for more input. */
function unpackChunkRows(t) {
  if (!t.packedBase64 || t.entries?.length > 0) return null;
  const raw = Buffer.from(t.packedBase64, "base64");
  const indexBits = (t.props.inputs || []).reduce((sum, inp) => sum + (inp.eff_bits ?? inp.raw_bits), 0);
  return Array.from({ length: (t.props.states || 1) * (1 << indexBits) }, (_, i) =>
    i * 8 + 8 <= raw.length ? [raw.readUInt32LE(i * 8), raw.readUInt32LE(i * 8 + 4)] : [2, 0]
  );
}

// --- WAT Expressions ---

const i32 = (value) => `(i32.const ${value})`;
const get = (local) => `(local.get ${local})`;
const set = (local, value) => `(local.set ${local} ${value})`;
const call = (fn, ...args) => `(call ${[fn, ...args].join(" ")})`;
const at = (address, offset) => `(i32.add ${address} ${i32(offset)})`;
const load = (address) => `(i32.load ${address})`;
const store = (address, value) => `(i32.store ${address} ${value})`;
const isEqual = (a, b) => `(i32.eq ${a} ${b})`;
const isLess = (a, b) => `(i32.lt_s ${a} ${b})`;
const isNonZero = (value) => `(i32.ne ${value} ${i32(0)})`;
const when = (condition, ...body) => `(if ${condition} (then ${body.join(" ")}))`;
const doReturn = (value) => `(return ${value})`;

const NODE_KIND = { demux: 6, mux: 7, tee: 8, switch: 11, spec: 12, spawn: 14 };
const allocNode = (scope, op, numIns, numOuts) =>
  call("$node_alloc", scope, i32(NODE_KIND[op]), i32(numIns), i32(numOuts));

const chanSlots = (names) => names.map((name) => ({ kind: "chan", name }));

/**
 * Compile a validated concrete `mono` kTVM module into standalone WAT source +
 * metadata (`inPlist`, `outPlist`, `inHeader`, `outHeader`, `tableBytes`).
 */
export function compileKTVMToWat(mod, { entry = null } = {}) {
  if (mod.layer !== "mono") {
    throw new Error("compileKTVMToWat requires a concrete 'mono' kTVM module");
  }
  const entryName = entry || mod.entry;
  const entryTarget = findCallable(mod, entryName);
  if (!entryTarget) throw new Error(`Unknown entry '${entryName}'`);
  if (entryTarget.inputs.length !== 1 || entryTarget.outputs.length !== 1) {
    throw new Error(`kTVM Wasm entry '${entryName}' must have 1 input and 1 output (got ${entryTarget.inputs.length} -> ${entryTarget.outputs.length})`);
  }

  // --- 1. Global Moore-Minimized Schema DFA Registry & Tag Interner ---
  const {
    schemaNodes, internTag, internSchemaExpr, resolvePlist, inPlist, outPlist, inSchemaId, outSchemaId
  } = internModuleSchemas(mod, entryTarget);

  const data = new DataBuilder(256);

  // --- 2. Pack Static Data Segments: Schemas, Tables, Headers ---

  // 2a. Schema Edges & Schema Nodes
  const edgePtrs = schemaNodes.map(({ edges }) =>
    edges.length > 0 ? data.emitI32Array(edges.flatMap((e) => [e.tagId, e.target])) : 0
  );
  const DATA_SCHEMA_NODES = data.emitI32Array(schemaNodes.flatMap(({ kind, width, edges }, i) =>
    [kind === "union" ? 1 : 0, width, edges.length, edgePtrs[i]]
  ));

  // 2b. Output & Input k-wire headers
  const inHeader = encodeHeaderBitsForPlist(inPlist);
  const outHeader = encodeHeaderBitsForPlist(outPlist);
  const DATA_OUT_HDR_PTR = outHeader.bytes.length > 0 ? data.emitBytes(outHeader.bytes) : 0;

  // 2c. Static Chunk / Stack / FSM Tables
  const tableMetaPtrs = new Map();
  let totalTableBytes = 0;
  for (const t of mod.tables || []) {
    const { bytes, numEntries } = packTableRows(t, { packedRows: unpackChunkRows(t), missingKind: "FAIL" });
    const entriesPtr = bytes.length > 0 ? data.emitBytes(bytes) : 0;
    totalTableBytes += bytes.length;

    const { numInputs, numOutputs, inputs, modes, stackBits, stackStride } = tableLayout(t);
    const [inputBits, , stackEncoding] = inputs;
    const fields = [entriesPtr, numEntries];
    if (t.kind === "chunk_table") {
      fields.push(numInputs, numOutputs, ...inputs, ...modes);
    } else if (t.kind === "stack_table") {
      fields.push(inputBits, stackBits, stackEncoding, stackStride, modes[0], 0);
    } else {
      const outputModes = t.props.output_modes || [];
      fields.push(inputBits, outputModes.length || 1, unshiftFlag(outputModes[0]), unshiftFlag(outputModes[1]), 0);
    }
    tableMetaPtrs.set(t.name, data.emitI32Array(fields));
  }

  // --- 3. Assign Function Table Indices for Procs, Kernels, Switch Arms, Spec Branches ---
  const fnTableNames = [];
  /** Name and table index of a new function. */
  const registerFn = (prefix) => {
    const idx = fnTableNames.length;
    const name = `$${prefix}_${idx}`;
    fnTableNames.push(name);
    return { name, idx };
  };

  const procFns = new Map((mod.procs || []).map((p) => [p.name, registerFn("p")]));

  const kernelMeta = new Map();
  for (const k of mod.kernels || []) {
    const fn = registerFn("k");
    const regs = k.regs || [];
    const regInitPtr = regs.length > 0 ? data.emitI32Array(regs.map((r) => r.init ?? 0)) : 0;
    const index = indexKernel(k);
    const sizes = [k.inputs, k.outputs, regs, k.stacks || []].map((items) => items.length);
    kernelMeta.set(k.name, {
      fn,
      index,
      emitCall: (scope) =>
        call("$emit_kernel", scope, ...[fn.idx, ...sizes, index.tempToIdx.size, regInitPtr].map(i32))
    });
  }

  const emittedFuncs = [];

  // --- 4. Compile `proc` / `switch` arm / `spec` branch blocks to straight-line Wasm ---

  function compileBlockFn(watFnName, stmts, envSlots) {
    // envSlots: array of `{ kind: "chan"|"barrier"|"token", name }`
    const locals = { chan: new Map(), barrier: new Map(), token: new Map() }; // name -> Wasm local
    const localNames = [];
    const freshLocal = (prefix) => {
      const name = `$${prefix}_${localNames.length}`;
      localNames.push(name);
      return name;
    };
    const bindLocal = (kind, name, prefix) => {
      const local = freshLocal(prefix);
      locals[kind].set(name, local);
      return local;
    };
    const chan = (name) => get(locals.chan.get(name));
    const scope = get("$sc");

    const lines = [];
    const tmpNode = freshLocal("n");
    const tmpArr = freshLocal("arr");
    const nodeField = (offset) => at(get(tmpNode), offset);

    /** Allocate a node with `alloc`, connect it, and run `extraLines` unless that failed. */
    const emitNodeFrom = (alloc, ins, outs, extraLines) => {
      lines.push(
        `    ${set(tmpNode, alloc)}`,
        `    (if ${isNonZero(get(tmpNode))} (then`,
        ...ins.map((name, i) => `      ${call("$node_set_in", get(tmpNode), i32(i), chan(name))}`),
        ...outs.map((name, i) => `      ${call("$node_set_out", get(tmpNode), i32(i), chan(name))}`),
        ...extraLines.map((line) => `      ${line}`),
        `    ))`
      );
    };
    const emitNode = (op, ins, outs, extraLines = []) =>
      emitNodeFrom(allocNode(scope, op, ins.length, outs.length), ins, outs, extraLines);
    const storeArray = (values, ptrOffset, lengthOffset) => {
      if (values.length === 0) return [];
      return [
        set(tmpArr, call("$alloc", i32(values.length * 4))),
        ...values.map((value, i) => store(at(get(tmpArr), i * 4), value)),
        store(nodeField(ptrOffset), get(tmpArr)),
        store(nodeField(lengthOffset), i32(values.length))
      ];
    };

    envSlots.forEach(({ kind, name }, i) => {
      lines.push(`    ${set(bindLocal(kind, name, "e"), load(at(get("$env"), i * 4)))}`);
    });

    for (const s of stmts || []) {
      switch (s.op) {
        case "chan": {
          const sid = internSchemaExpr(s.schema);
          lines.push(`    ${set(bindLocal("chan", s.name, "c"), call("$chan_alloc", scope, i32(sid)))}`);
          break;
        }
        case "barrier":
          lines.push(`    ${set(bindLocal("barrier", s.name, "b"), call("$barrier_alloc"))}`);
          break;
        case "const_unit":
          lines.push(`    ${call("$emit_const_unit", scope, chan(s.dst))}`);
          break;
        case "splice":
          lines.push(`    ${call("$emit_splice", scope, chan(s.src), chan(s.dst))}`);
          break;
        case "coerce": {
          const schemas = [s.srcSchema, s.dstSchema].map((expr) => i32(internSchemaExpr(expr)));
          lines.push(`    ${call("$emit_coerce", scope, chan(s.src), chan(s.dst), ...schemas)}`);
          break;
        }
        case "wrap":
        case "match":
          lines.push(`    ${call(`$emit_${s.op}`, scope, chan(s.src), chan(s.dst), i32(internTag(s.tag)))}`);
          break;
        case "drain": {
          const barrier = s.barrier ? get(locals.barrier.get(s.barrier)) : i32(0);
          lines.push(`    ${call("$emit_drain", scope, chan(s.src), i32(internSchemaExpr(s.schema)), barrier)}`);
          break;
        }
        case "gate":
          lines.push(`    ${call("$emit_gate", scope, get(locals.barrier.get(s.barrier)), chan(s.src), chan(s.dst))}`);
          break;
        case "demux":
        case "mux": {
          const nameByLabel = new Map(s.fields.map((f) => [f.label, f.name]));
          const fields = productFields(resolvePlist(s.schema)).map((f) => nameByLabel.get(f.label));
          const [ins, outs] = s.op === "mux" ? [fields, [s.dst]] : [[s.src], fields];
          emitNode(s.op, ins, outs, [store(nodeField(32), i32(internSchemaExpr(s.schema)))]);
          break;
        }
        case "tee":
          emitNode("tee", [s.src], s.dsts);
          break;
        case "spawn": {
          const target = procFns.get(s.target);
          if (!target) throw new Error(`Unknown spawn target proc '${s.target}'`);
          const extra = [store(nodeField(32), i32(target.idx))];
          if (s.after) extra.push(store(nodeField(36), get(locals.token.get(s.after))));
          if (s.token) {
            const token = call("$token_alloc", load(nodeField(24)), i32(s.outputs.length));
            extra.push(set(bindLocal("token", s.token, "tok"), token));
          }
          emitNode("spawn", s.inputs, s.outputs, extra);
          break;
        }
        case "exec": {
          const km = kernelMeta.get(s.target);
          if (!km) throw new Error(`Unknown exec target kernel '${s.target}'`);
          emitNodeFrom(km.emitCall(scope), s.inputs, s.outputs, []);
          break;
        }
        case "switch": {
          const { cons, prod } = collectSwitchOuterIO(s.arms.length > 0 ? s.arms[0].body : s.defaultBody, locals.chan);

          // Capture ALL currently live channels, barriers, and tokens in scope for switch arms
          const capSlots = Object.entries(locals).flatMap(([kind, names]) =>
            [...names.keys()].map((name) => ({ kind, name }))
          );
          const compileArm = (prefix, body) => {
            const fn = registerFn(prefix);
            compileBlockFn(fn.name, body, capSlots);
            return fn.idx;
          };
          const armEntries = s.arms.flatMap((arm) => [
            compileArm("sw", arm.body),
            ...arm.patterns.map((p) => (p.kind === "tag" ? internTag(p.tag) : -1))
          ]);
          const defFnIdx = s.defaultBody ? compileArm("swd", s.defaultBody) : -1;
          const switchDescPtr = data.emitI32Array([
            s.inputs.length,
            s.arms.length,
            defFnIdx,
            testedInputMask(s.arms),
            ...armEntries
          ]);

          emitNode("switch", [...cons], [...prod], [
            store(nodeField(32), i32(switchDescPtr)),
            ...storeArray(capSlots.map(({ kind, name }) => get(locals[kind].get(name))), 36, 40),
            ...storeArray(s.inputs.map(chan), 44, 48)
          ]);
          break;
        }
        case "spec": {
          const brFnIndices = s.branches.map((br) => {
            const fn = registerFn("sp");
            compileBlockFn(fn.name, br.body, chanSlots([...s.inputs, ...s.outputs]));
            return fn.idx;
          });
          const specDescPtr = data.emitI32Array([s.branches.length, ...brFnIndices]);
          emitNode("spec", s.inputs, s.outputs, [store(nodeField(32), i32(specDescPtr))]);
          break;
        }
        default:
          throw new Error(`Unsupported proc instruction '${s.op}' in Wasm compiler`);
      }
    }

    emittedFuncs.push([
      `  (func ${watFnName} (type $block_fn) (param $sc i32) (param $env i32)`,
      ...localNames.map((name) => `    (local ${name} i32)`),
      ...lines,
      `  )`
    ].join("\n"));
  }

  for (const p of mod.procs || []) {
    compileBlockFn(procFns.get(p.name).name, p.body, chanSlots([...p.inputs, ...p.outputs].map((port) => port.name)));
  }

  // --- 5. Compile `kernel`s to Native Wasm `br_table` State Machines ---

  function compileKernelFn(k) {
    const { fn, index } = kernelMeta.get(k.name);
    const { inToIdx, outToIdx, regToIdx, stackToIdx, tempToIdx } = index;
    const { states, labelToId } = splitKernelStates(k);

    const node = get("$n");
    const savedPc = at(node, 36);
    const kFail = doReturn(call("$k_fail", node));
    const inPort = (idx) => call("$node_get_in", node, i32(idx));
    const outPort = (idx) => call("$node_get_out", node, i32(idx));
    const chanLength = load(at(get("$ch"), 44));
    const chanStatus = load(get("$ch"));
    const suspend = (result) => `${store(savedPc, get("$pc"))} ${doReturn(i32(result))}`;
    const jump = (id) => `${set("$pc", i32(id))} (br $dispatch)`;
    const jumpTo = (label) => jump(labelToId.get(label));
    const setPc = (id) => [`      ${set("$pc", i32(id))}`, `      (br $dispatch)`];
    const bitsOf = (item) => i32(parseInt(item.bits, 2) | 0);
    const regSlot = (reg) => at(load(get("$ks")), regToIdx.get(reg) * 4);
    const stackPtr = (stack) => load(at(load(at(get("$ks"), 4)), stackToIdx.get(stack) * 4));
    const tempSlot = (temp) => at(load(at(get("$ks"), 20)), tempToIdx.get(temp) * 4);

    /** Load input `src` into `$ch`; wait for `width` bits of it, and at its end without them run `onEnd`. */
    const loadChan = (src) => `      ${set("$ch", inPort(inToIdx.get(src)))}`;
    const waitForBits = (width, ...onEnd) => [
      `      (if ${isLess(chanLength, i32(width))} (then`,
      `        (if ${isEqual(chanStatus, i32(0))} (then`,
      `          ${store(savedPc, get("$pc"))}`,
      `          (global.set $g_need_pull ${get("$ch")})`,
      `          ${doReturn(i32(1))}))`,
      ...onEnd.map((line) => `        ${line}`)
    ].join("\n") + "))";
    const shiftBits = ({ src, width }) => {
      if (!(width > 0)) return [loadChan(src)];
      return [
        loadChan(src),
        waitForBits(width, kFail),
        `      (drop ${call("$bd_shift_bits", get("$ch"), i32(width))})`
      ];
    };
    const callResumable = (fnName, ...args) => [
      `      ${set("$res", call(fnName, node, ...args))}`,
      `      ${when(isEqual(get("$res"), i32(1)), suspend(1))}`,
      `      ${when(isEqual(get("$res"), i32(2)), kFail)}`
    ];

    function lowerStmt(s, nextId) {
      const inIdx = i32(inToIdx.get(s.src));
      const outIdx = i32(outToIdx.get(s.dst));
      switch (s.op) {
        case "peek_bits":
          return [
            loadChan(s.src),
            waitForBits(
              s.offset + s.width,
              when(isEqual(chanStatus, i32(2)), kFail),
              set("$pc", i32(labelToId.get(s.onEof))),
              "(br $dispatch)"
            ),
            `      ${store(tempSlot(s.dst), call("$bd_peek_bits_at", get("$ch"), i32(s.offset), i32(s.width)))}`
          ];
        case "shift_bits":
          return [...shiftBits(s), `      ${store(at(get("$ch"), 12), i32(0))}`];
        case "shift_tag":
          return [
            ...shiftBits(s),
            `      ${store(at(get("$ch"), 8), i32(internSchemaExpr(s.nextSchema)))}`,
            `      ${store(at(get("$ch"), 12), i32(1))}`
          ];
        case "push_bits":
          return [`      ${call("$bd_push_bits", outPort(outToIdx.get(s.dst)), bitsOf(s), i32(s.width))}`];
        case "unshift_bits":
          return [`      ${call("$bd_unshift_bits", call("$k_get_unshift_buf", node, outIdx), bitsOf(s), i32(s.width))}`];
        case "set_reg":
          return [`      ${store(regSlot(s.reg), i32(s.value | 0))}`];
        case "stack_push":
          return [`      ${call("$bs_push", stackPtr(s.stack), bitsOf(s), i32(s.width))}`];
        case "stack_pop":
          return [
            `      ${set("$st", stackPtr(s.stack))}`,
            `      (if ${isLess(load(at(get("$st"), 8)), i32(s.width))} (then`,
            `        ${set("$pc", i32(labelToId.get(s.onEmpty)))}`,
            `        (br $dispatch)))`,
            `      ${store(tempSlot(s.dst), call("$bs_pop", get("$st"), i32(s.width)))}`
          ];
        case "stack_clear":
          return [`      ${call("$bs_clear", stackPtr(s.stack))}`];
        case "drain_guard":
          return callResumable("$k_drain_guard", inIdx, i32(internSchemaExpr(s.schema)));
        case "dpda_copy":
          return callResumable("$k_dpda_copy", inIdx, outIdx, i32(internSchemaExpr(s.schema)));
        case "dpda_coerce": {
          const schemas = [s.srcSchema, s.dstSchema].map((expr) => i32(internSchemaExpr(expr)));
          return callResumable("$k_dpda_coerce", inIdx, outIdx, ...schemas);
        }
        case "splice":
          return [`      ${call("$k_splice", node, inIdx, outIdx)}`];
        case "close":
          return [`      ${call("$k_close", node, outIdx)}`];
        case "yield": {
          const threshold = i32(s.threshold | 0);
          const lines = [
            `      ${store(at(get("$ks"), 28), threshold)}`,
            `      ${set("$ch", outPort(outToIdx.get(s.dst)))}`
          ];
          if (nextId === null) return lines;
          const hasConsumer = isNonZero(load(at(get("$ch"), 20)));
          return [
            ...lines,
            `      (if (i32.and ${hasConsumer} (i32.ge_s ${chanLength} ${threshold})) (then`,
            `        ${store(savedPc, i32(nextId))}`,
            `        ${doReturn(i32(2))}))`
          ];
        }
        default:
          throw new Error(`Unsupported kernel stmt '${s.op}' in Wasm compiler`);
      }
    }

    /** Jump to the target of the case that `$val` equals. */
    const lowerCases = (value, cases) => [
      `      ${set("$val", value)}`,
      ...cases.map(([constant, target]) => `      ${when(isEqual(get("$val"), constant), jumpTo(target))}`)
    ];

    /** Run a step of table `t.table` with `args`, and leave through the exit it takes. */
    function lowerTableStep(step, t, args) {
      const { short, fail, ...exits } = t.exits;
      const onResult = (result, action) => `      ${when(isEqual(get("$res"), i32(result)), action)}`;
      return [
        `      ${set("$res", call(`$exec_${step}`, node, i32(tableMetaPtrs.get(t.table)), ...args.map(i32)))}`,
        ...[0, 1, 2].map((result) => onResult(result, suspend(result))),
        onResult(3, jumpTo(short || fail)),
        onResult(4, jumpTo(fail)),
        ...Object.entries(exits).map(([exit, target]) => onResult(100 + Number(exit), jumpTo(target))),
        ...setPc(labelToId.get(fail))
      ];
    }

    function lowerTerminator(t) {
      const secondIdx = (indexes, names) => (names.length > 1 ? indexes.get(names[1]) : 0);
      switch (t.op) {
        case "goto": {
          const target = labelToId.get(t.target);
          return [
            `      ${when(call("$quota_tick_step"), store(savedPc, i32(target)), doReturn(i32(0)))}`,
            ...setPc(target)
          ];
        }
        case "retire":
          return [`      ${call("$k_retire", node)}`, `      ${doReturn(i32(0))}`];
        case "fail":
          return [`      ${kFail}`];
        case "handoff": {
          let newNode;
          const setTarget = [];
          if (kernelMeta.has(t.target)) {
            newNode = kernelMeta.get(t.target).emitCall(get("$st"));
          } else {
            const target = procFns.get(t.target);
            if (!target) throw new Error(`Unknown handoff target '${t.target}'`);
            newNode = allocNode(get("$st"), "spawn", t.inputs.length, t.outputs.length);
            setTarget.push(`      ${when(isNonZero(get("$nn")), store(at(get("$nn"), 32), i32(target.idx)))}`);
          }
          return [
            `      ${set("$st", load(at(node, 8)))}`,
            `      ${call("$retire_node", node)}`,
            `      ${set("$nn", newNode)}`,
            ...setTarget,
            `      (if ${isNonZero(get("$nn"))} (then`,
            ...t.inputs.map((v, j) => `        ${call("$node_set_in", get("$nn"), i32(j), inPort(inToIdx.get(v)))}`),
            ...t.outputs.map((v, j) => `        ${call("$node_set_out", get("$nn"), i32(j), outPort(outToIdx.get(v)))}`),
            `      ))`,
            `      ${doReturn(i32(0))}`
          ];
        }
        case "switch_bits":
          return [
            ...lowerCases(load(tempSlot(t.src)), t.cases.map((c) => [bitsOf(c), c.target])),
            ...(t.defaultTarget ? setPc(labelToId.get(t.defaultTarget)) : [`      ${kFail}`])
          ];
        case "switch_reg":
          return [
            ...lowerCases(load(regSlot(t.reg)), t.cases.map((c) => [i32(c.value | 0), c.target])),
            `      ${kFail}`
          ];
        case "table_step":
          return lowerTableStep("chunk_table_step", t, [
            regToIdx.get(t.reg),
            inToIdx.get(t.inputs[0]),
            secondIdx(inToIdx, t.inputs),
            outToIdx.get(t.outputs[0]),
            secondIdx(outToIdx, t.outputs)
          ]);
        case "stack_table_step":
          return lowerTableStep("stack_table_step", t, [
            regToIdx.get(t.reg),
            inToIdx.get(t.input),
            stackToIdx.get(t.stack),
            outToIdx.get(t.output)
          ]);
        case "fsm_table_step":
          return lowerTableStep("fsm_table_step", t, [
            inToIdx.get(t.input),
            outToIdx.get(t.outputs[0]),
            secondIdx(outToIdx, t.outputs)
          ]);
        default:
          throw new Error(`Unsupported kernel terminator '${t.op}' in Wasm compiler`);
      }
    }

    const stateBodies = states.map(({ stmts, term, nextId }) => [
      ...stmts.flatMap((s) => lowerStmt(s, nextId)),
      ...(nextId === null ? lowerTerminator(term) : setPc(nextId))
    ]);

    const lines = [
      `  (func ${fn.name} (type $kernel_fn) (param $n i32) (result i32)`,
      ...["$ks", "$pc", "$ch", "$val", "$st", "$res", "$burst", "$nn"].map((name) => `    (local ${name} i32)`),
      `    ${set("$ks", load(at(node, 40)))}`,
      `    ${set("$pc", load(savedPc))}`,
      `    ${set("$burst", i32(0))}`,
      `    (loop $dispatch`,
      `      (if (i32.ge_s ${get("$burst")} ${i32(64)}) (then`,
      `        ${store(savedPc, get("$pc"))}`,
      `        ${doReturn(i32(0))}))`,
      `      ${set("$burst", at(get("$burst"), 1))}`
    ];

    // Emit balanced binary-split + bounded-depth `br_table` dispatch (max nesting <= 20 even
    // for 1,000+ states, preventing wabt recursive-descent stack overflow!)
    const emitRange = (lo, hi) => {
      if (hi - lo <= 16) {
        const targets = [];
        for (let i = lo; i < hi; i++) targets.push(`$s_${i}`);
        lines.push(...targets.map((target) => `      (block ${target}`).reverse());
        const idxExpr = lo === 0 ? get("$pc") : `(i32.sub ${get("$pc")} ${i32(lo)})`;
        lines.push(`        (br_table ${targets.join(" ")} ${idxExpr})`);
        for (let i = lo; i < hi; i++) {
          lines.push(`      )`, ...stateBodies[i]);
        }
        return;
      }
      const mid = (lo + hi) >> 1;
      lines.push(`      (if ${isLess(get("$pc"), i32(mid))} (then`);
      emitRange(lo, mid);
      lines.push(`      ) (else`);
      emitRange(mid, hi);
      lines.push(`      ))`);
    };

    emitRange(0, states.length);

    lines.push(`    ) ;; end $dispatch`, `    (i32.const 0)`, `  )`);
    emittedFuncs.push(lines.join("\n"));
  }

  for (const k of mod.kernels || []) {
    compileKernelFn(k);
  }

  // --- 6. Emit `$start_entry` & Static Globals / Function Table / Data Segments ---
  const entryProcFn = procFns.get(entryName);
  const entryNode = entryProcFn
    ? allocNode(get("$sc"), "spawn", 1, 1)
    : kernelMeta.get(entryName).emitCall(get("$sc"));
  const startEntryLines = [
    `  (func $start_entry (param $sc i32) (param $rootIn i32) (param $rootOut i32)`,
    `    (local $n i32)`,
    `    ${set("$n", entryNode)}`,
    `    ${when(`(i32.eqz ${get("$n")})`, "(return)")}`,
    `    ${call("$node_set_in", get("$n"), i32(0), get("$rootIn"))}`,
    `    ${call("$node_set_out", get("$n"), i32(0), get("$rootOut"))}`
  ];
  if (entryProcFn) startEntryLines.push(`    ${store(at(get("$n"), 32), i32(entryProcFn.idx))}`);
  startEntryLines.push(`  )`);

  data.align(16);
  const DATA_IO_BASE = data.offset;
  // Default 1 MiB reserved for I/O buffer (expandable dynamically via `ktvm_reserve_io`)
  const DATA_HEAP_BASE = DATA_IO_BASE + 1048576;

  const elemLine = fnTableNames.length > 0
    ? `  (elem (i32.const 0) func ${fnTableNames.join(" ")})`
    : "";

  const wat = [
    `(module`,
    getRuntimeWat(),
    ``,
    `  ;; --- Generated Module Static Constants & Function Table ---`,
    `  (global $DATA_SCHEMA_NODES i32 (i32.const ${DATA_SCHEMA_NODES}))`,
    `  (global $DATA_IN_SCHEMA_ID i32 (i32.const ${inSchemaId}))`,
    `  (global $DATA_OUT_SCHEMA_ID i32 (i32.const ${outSchemaId}))`,
    `  (global $DATA_OUT_HDR_PTR i32 (i32.const ${DATA_OUT_HDR_PTR}))`,
    `  (global $DATA_OUT_HDR_BITS i32 (i32.const ${outHeader.bitLen}))`,
    `  (global $DATA_IO_BASE i32 (i32.const ${DATA_IO_BASE}))`,
    `  (global $DATA_HEAP_BASE i32 (i32.const ${DATA_HEAP_BASE}))`,
    ``,
    `  (table ${Math.max(1, fnTableNames.length)} funcref)`,
    elemLine,
    ``,
    data.toWatDataSegments(),
    ``,
    startEntryLines.join("\n"),
    ``,
    emittedFuncs.join("\n\n"),
    `)`
  ].join("\n");

  return {
    wat,
    entry: entryName,
    inPlist,
    outPlist,
    inHeader,
    outHeader,
    stats: {
      schemaNodes: schemaNodes.length,
      procs: (mod.procs || []).length,
      kernels: (mod.kernels || []).length,
      tables: (mod.tables || []).length,
      totalTableBytes,
      staticDataBytes: DATA_IO_BASE - 256,
      functions: fnTableNames.length
    }
  };
}
