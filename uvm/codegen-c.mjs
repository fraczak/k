/**
 * UVM C11 / WebAssembly Code Generator (`uvm/codegen-c.mjs`).
 *
 * Lowers a planned UVM module (`analyzeSchemas` + `planProcs` + `mod.kernels` + `mod.tables`)
 * into a standalone C11 translation unit embedding `uvm_runtime.h`.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { childBodies, walkStmts } from "../ktvm/ast.mjs";
import { emitCTables, entryFirst, formatCBytes, indexKernel } from "../ktvm/emit-common.mjs";
import { compareLabels } from "../ktvm/schema.mjs";
import { validateModule } from "../ktvm/validator.mjs";
import { analyzeSchemas, encodePatternHeaderBits, encodeTagWireBits } from "./schema-analyze.mjs";
import { planProcs, getStmtInputUses, getStmtOutputs, sanitizeCIdent } from "./plan-procs.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let _runtimeHeaderCache = null;

export function getRuntimeHeader() {
  if (_runtimeHeaderCache === null) {
    _runtimeHeaderCache = fs.readFileSync(path.join(__dirname, "runtime", "uvm_runtime.h"), "utf8");
  }
  return _runtimeHeaderCache;
}

export function formatByteArrayWithGuard(bytes, guardZeros = 16) {
  const padded = new Uint8Array(Math.max(1, (bytes?.length ?? 0) + guardZeros));
  padded.set(bytes ?? [], 0);
  return formatCBytes(padded);
}

const declareBytes = (name, bytes, guardZeros) =>
  `static const uint8_t ${name}[] = ${formatByteArrayWithGuard(bytes, guardZeros)};`;
const formatRows = (rows) => `{\n${rows.join(",\n")}\n}`;
const indentBy = (indent, lines) => lines.map((line) => indent + line);

/** Statement properties that hold lists of channel names. */
const CHAN_LIST_KEYS = [
  "dsts", "inputs", "outputs", "_unusedOuts", "_tmcSiblingInputs", "_postPeekDrops", "_producedChans",
  "_defaultEntryDrops"
];

/**
 * Alpha-rename channels inside every `spec` branch so each speculative branch `b`
 * owns a disjoint contiguous range of frame slots `[slotLo .. slotHi)`.
 */
function alphaRenameProcSpecs(proc) {
  let seq = 0;
  const cs = proc.chanSchemas;
  /** New channels `<prefix>_<j>` with the schemas of `chans`; maps `chans` to them in `map`, if given. */
  const declareCopies = (prefix, chans, keys, map) => chans.map((ch, j) => {
    const copy = `${prefix}_${j}`;
    cs.set(copy, cs.get(ch));
    map?.set(keys[j], copy);
    return copy;
  });

  function renameStmts(stmts, map) {
    const ren = (ch) => map.get(ch) ?? ch;
    return stmts.map((raw) => {
      const s = { ...raw };
      if (s.src) s.src = ren(s.src);
      if (s.dst) s.dst = ren(s.dst);
      if (s.fields) s.fields = s.fields.map((f) => ({ ...f, name: ren(f.name) }));
      for (const key of CHAN_LIST_KEYS) if (s[key]) s[key] = s[key].map(ren);
      if (s._tmcCons) s._tmcCons = renameStmts([s._tmcCons], map)[0];
      if (s.op === "switch") {
        s.arms = s.arms.map((a) => ({ ...a, _entryDrops: a._entryDrops.map(ren), body: renameStmts(a.body, map) }));
        if (s.defaultBody) s.defaultBody = renameStmts(s.defaultBody, map);
      } else if (s.op === "spec") {
        const spId = seq++;
        s._saveVars = declareCopies(`%sp_${spId}_save`, s.inputs);
        s.branches = s.branches.map((br, bIdx) => {
          const brMap = new Map(map);
          const prefix = `%sp_${spId}_b${bIdx}`;
          const inVars = declareCopies(`${prefix}_in`, s.inputs, raw.inputs, brMap);
          const outVars = declareCopies(`${prefix}_out`, s.outputs, raw.outputs, brMap);
          // Rename all channels defined inside `br.body`
          walkStmts(br.body, (st) => {
            for (const ch of getStmtOutputs(st)) {
              if (brMap.has(ch)) continue;
              const local = `${prefix}_loc_${seq++}`;
              cs.set(local, cs.get(ch));
              brMap.set(ch, local);
            }
          });
          return {
            ...br,
            _inVars: inVars,
            _outVars: outVars,
            _entryDrops: br._entryDrops.map((ch) => brMap.get(ch) ?? ch),
            body: renameStmts(br.body, brMap)
          };
        });
      }
      return s;
    });
  }

  proc.body = renameStmts(proc.body, new Map());
}

/**
 * Assign contiguous integer slot IDs to all channels in `proc`, ensuring every
 * `spec` branch's private channels (`_inVars`, locals, `_outVars`) form a
 * contiguous range `[br._slotLo .. br._slotHi)`.
 */
function assignProcSlots(proc) {
  const slotOf = new Map();
  const slots = []; // chanName[]
  const allocSlots = (chans) => {
    for (const ch of chans) {
      if (slotOf.has(ch)) continue;
      slotOf.set(ch, slots.length);
      slots.push(ch);
    }
  };

  function walk(stmts) {
    for (const s of stmts) {
      allocSlots([...getStmtInputUses(s), ...getStmtOutputs(s)]);
      if (s.op === "switch") {
        allocSlots(s.inputs);
        childBodies(s).forEach(walk);
      } else if (s.op === "spec") {
        allocSlots(s._saveVars);
        for (const br of s.branches) {
          br._slotLo = slots.length;
          allocSlots([...br._inVars, ...br._outVars]);
          walk(br.body);
          br._slotHi = slots.length;
        }
      }
    }
  }

  allocSlots([...proc.inputs, ...proc.outputs].map((port) => port.name));
  walk(proc.body);
  proc.slotOf = slotOf;
  proc.slots = slots;
}

export function compileMonoModuleToUVMC(
  mod,
  {
    entry = null,
    validate = true,
    verifyTables = true,
    runtimeHeader,
    providerSlots = null
  } = {}
) {
  if (mod.layer !== "mono") {
    throw new Error(`UVM: expected a 'mono' module, got '${mod.layer}'`);
  }
  if (validate) {
    validateModule(mod, { verifyTables });
  }

  const schemaInfo = analyzeSchemas(mod, { entry });
  const { schemaNodes, tagStrings, internTag, internSchemaExpr } = schemaInfo;
  const hosted = Boolean(providerSlots?.byProc.size);
  const procPlan = planProcs(mod, schemaInfo, { providerProcs: providerSlots?.byProc.keys() });
  const { procs, procByName } = procPlan;

  for (const p of procs) {
    alphaRenameProcSpecs(p);
    assignProcSlots(p);
  }

  const isImm = (sid) => schemaNodes[sid].reprClass === "IMM";
  /** C statement that releases the value in the variable `lvalue` of schema `sid`. */
  const dropVar = (lvalue, sid) => (isImm(sid) ? `${lvalue} = 0ULL;` : `uvm_drop_slot(rt, &${lvalue});`);

  // Helper: look up ordinal and target schema of `tag` on union schema `unionSid`
  const unionTagLookup = (unionSid, tagStr) => {
    const sn = schemaNodes[unionSid];
    if (!sn || sn.kind !== "union") {
      throw new Error(`UVM codegen: expected union schema at sid=${unionSid}`);
    }
    return sn.edges.find((e) => e.tagId === internTag(tagStr));
  };

  const dataDecls = [];
  const forwardDecls = [];
  const funcDefs = [];

  // --- 1. Emit Static Schema Graph, Tag Blobs, and Wire Headers ---
  const flatEdges = [];
  const schemaRows = [];
  for (const sn of schemaNodes) {
    schemaRows.push(
      `  { ${sn.kind === "union" ? 1 : 0}, UREPR_${sn.reprClass}, ${sn.width}, ` +
      `${sn.needsSplit ? 1 : 0}, ${sn.isSelfBitChain ? 1 : 0}, ` +
      `0x${(sn.selfLoopMask & 0xff).toString(16)}u, 0x${(sn.unitExitMask & 0xff).toString(16)}u, 0, ` +
      `${sn.edges.length}, ${flatEdges.length}, ${sn.fixedBits} }`
    );
    for (const e of sn.edges) flatEdges.push(`  { ${e.tagId}, ${e.target} }`);
  }
  if (flatEdges.length === 0) flatEdges.push("  { 0, 0 }");

  dataDecls.push(`const USchemaEdge UVM_SCHEMA_EDGES[] = ${formatRows(flatEdges)};`);
  dataDecls.push(`const USchema UVM_SCHEMAS[] = ${formatRows(schemaRows)};`);
  dataDecls.push(`const int32_t UVM_NUM_SCHEMAS = ${schemaNodes.length};`);
  dataDecls.push(`const int32_t UVM_IN_SCHEMA_ID = ${schemaInfo.inSchemaId};`);
  dataDecls.push(`const int32_t UVM_OUT_SCHEMA_ID = ${schemaInfo.outSchemaId};`);

  const tagWires = tagStrings.length > 0 ? tagStrings.map(encodeTagWireBits) : [{ bytes: null, bitLen: 0 }];
  dataDecls.push(...tagWires.map(({ bytes }, i) => declareBytes(`UVM_TAG_BYTES_${i}`, bytes)));
  const tagRows = tagWires.map(({ bitLen }, i) => `  { UVM_TAG_BYTES_${i}, ${bitLen} }`);
  dataDecls.push(`const UWireBlob UVM_TAG_WIRES[] = ${formatRows(tagRows)};`);
  dataDecls.push(`const int32_t UVM_NUM_TAGS = ${tagStrings.length};`);

  dataDecls.push(`const int32_t UVM_IN_HDR_BITS = ${schemaInfo.inHeader.bitLen};`);
  dataDecls.push(`const uint8_t UVM_IN_HDR_BYTES[] = ${formatByteArrayWithGuard(schemaInfo.inHeader.bytes)};`);
  dataDecls.push(`const uint8_t UVM_OUT_HDR_BYTES[] = ${formatByteArrayWithGuard(schemaInfo.outHeader.bytes)};`);
  dataDecls.push(`const int32_t UVM_OUT_HDR_BITS = ${schemaInfo.outHeader.bitLen};`);

  const providerHeaders = new Map();
  if (hosted) {
    for (const slot of providerSlots.manifest.slots) {
      const input = encodePatternHeaderBits(slot.input);
      const output = encodePatternHeaderBits(slot.output);
      const inputName = `UVM_PROVIDER_IN_${slot.index}`;
      const outputName = `UVM_PROVIDER_OUT_${slot.index}`;
      dataDecls.push(declareBytes(inputName, input.bytes), declareBytes(outputName, output.bytes));
      providerHeaders.set(slot.index, { inputName, outputName, inBits: input.bitLen, outBits: output.bitLen });
    }
    const encoder = new TextEncoder();
    const slotKeys = providerSlots.manifest.slots.map(({ index, hash, inputKey, outputKey }) => {
      const inputName = `UVM_PROVIDER_INPUT_KEY_${index}`;
      const outputName = `UVM_PROVIDER_OUTPUT_KEY_${index}`;
      return {
        arrays: [
          declareBytes(inputName, encoder.encode(inputKey), 1),
          declareBytes(outputName, encoder.encode(outputKey), 1)
        ],
        entry: `  { "${hash}", (const char *)${inputName}, (const char *)${outputName} }`
      };
    });
    dataDecls.push([
      "#ifndef __wasm__",
      declareBytes("UVM_PROVIDER_MANIFEST", encoder.encode(JSON.stringify(providerSlots.manifest)), 1),
      "const char *uvm_provider_manifest(void) { return (const char *)UVM_PROVIDER_MANIFEST; }",
      ...slotKeys.flatMap(slot => slot.arrays),
      `static const UVMWireSlot UVM_PROVIDER_SLOTS[] = ${formatRows(slotKeys.map(slot => slot.entry))};`,
      "const UVMWireSlot *uvm_wire_slots(uint32_t *count) {",
      "  if (count) *count = (uint32_t)(sizeof(UVM_PROVIDER_SLOTS) / sizeof(UVM_PROVIDER_SLOTS[0]));",
      "  return UVM_PROVIDER_SLOTS;",
      "}",
      "#endif"
    ].join("\n"));
  }

  function providerDispatch(proc, slot, returnLabel, failLabel) {
    const binding = providerSlots?.byProc.get(proc.name);
    if (!binding) return [];
    const header = providerHeaders.get(binding.index);
    const input = proc.inputs[0].name;
    const output = proc.outputs[0].name;
    return [
      `{`,
      `  int32_t provider_status = uvm_try_wire_provider(rt, ${binding.index}u, ${slot(input)}, ` +
      `${header.inputName}, ${header.inBits}u, ${proc.chanSchemas.get(input)}, ` +
      `${header.outputName}, ${header.outBits}u, ${proc.chanSchemas.get(output)}, &${slot(output)});`,
      `  if (provider_status == UVM_PROVIDER_OK) goto ${returnLabel};`,
      `  if (provider_status != UVM_PROVIDER_DECLINED) goto ${failLabel};`,
      `}`
    ];
  }

  // --- 2. Emit Static 16-Byte MWTR Lookup Tables ---
  const tables = emitCTables(mod, "UVM", "UTableMeta");
  dataDecls.push(...tables.decls);

  // --- 3. Forward Declarations for Procs, Kernels, and Trampoline ---
  const kernelMeta = new Map();
  for (const [ki, k] of (mod.kernels || []).entries()) {
    const signature = `static int uvm_kern_${ki}_${sanitizeCIdent(k.name).slice(0, 24)}`;
    kernelMeta.set(k.name, {
      k,
      signature: `${signature}(UVMRuntime *rt, const UVal *ins, UVal *outs)`,
      cName: signature.slice("static int ".length),
      inSids: k.inputs.map((p) => internSchemaExpr(p.schema)),
      outSids: k.outputs.map((p) => internSchemaExpr(p.schema))
    });
    forwardDecls.push(`${kernelMeta.get(k.name).signature};`);
  }

  const contProcs = procs.filter((p) => p.mode === "CONT_STACK");
  if (contProcs.length > 0) {
    forwardDecls.push(`static UVal uvm_eval_trampoline(UVMRuntime *rt, int32_t entry_pc, uint32_t init_slots, const UVal *init_args, int32_t num_args, int32_t out_slot);`);
  }

  const procSignature = (p) =>
    `static UVal ${p.cName}(${["UVMRuntime *rt", ...p.inputs.map((_, i) => `UVal a_${i}`)].join(", ")})`;
  for (const p of procs) forwardDecls.push(`${procSignature(p)};`);
  const callProc = (p, args) => `${p.cName}(${["rt", ...args].join(", ")})`;

  // --- 4. Emit Synchronous `@kernel` C Functions ---
  for (const { k, signature, inSids, outSids } of kernelMeta.values()) {
    const { inToIdx, outToIdx, regToIdx, stackToIdx, tempToIdx } = indexKernel(k);
    const blocks = entryFirst(k);
    const blkId = new Map(blocks.map((b, i) => [b.label, i]));
    const gotoBlock = (label) => `goto KL_${blkId.get(label)};`;
    const FAIL = "goto KL_fail;";

    // A kernel that only guards and discards an input does not read it
    const activeInputs = new Set();
    for (const { stmts, term } of blocks) {
      for (const s of stmts) if (s.src && s.op !== "drain_guard") activeInputs.add(s.src);
      for (const name of [...(term?.inputs || []), term?.input]) activeInputs.add(name);
    }

    const dropInputs = k.inputs.map((_, i) => `uval_drop(rt, ins[${i}]);`);
    const dropClosedOutputs = k.outputs.map((_, j) => `if (kout[${j}].closed) uval_drop(rt, kout[${j}].final_val);`);
    const finishOutputs = k.outputs.flatMap((_, j) => [
      `if (!kout[${j}].closed) uvm_kout_finalize(rt, &kout[${j}], NULL, ${outSids[j]});`,
      `outs[${j}] = kout[${j}].final_val;`
    ]);

    const lines = [
      `${signature} {`,
      `  rt->stat_kernel_calls++;`,
      `  UScratchMark kmark = uvm_scratch_mark(rt);`,
      `  UKernIn kin[${Math.max(1, k.inputs.length)}];`,
      `  UKernOut kout[${Math.max(1, k.outputs.length)}];`
    ];
    k.inputs.forEach(({ name }, i) => {
      if (activeInputs.has(name)) lines.push(`  uvm_kin_init(rt, &kin[${i}], ins[${i}], ${inSids[i]});`);
    });
    k.outputs.forEach((_, j) => lines.push(`  uvm_kout_init(&kout[${j}]);`));
    (k.regs || []).forEach((reg, r) => lines.push(`  int32_t kreg_${r} = ${reg.init | 0};`));
    (k.stacks || []).forEach((_, i) => lines.push(`  UKernStack kstk_${i}; uvm_kstack_init(&kstk_${i});`));
    for (const t of tempToIdx.values()) lines.push(`  uint32_t ktmp_${t} = 0u;`);
    lines.push(`  int32_t last_exit = 0; (void)last_exit;`);

    const bitsOf = (item) => `${parseInt(item.bits, 2) >>> 0}u`;
    const lowerSwitch = (value, cases, onDefault) => {
      lines.push(
        `  switch (${value}) {`,
        ...cases.map(([constant, target]) => `    case ${constant}: ${gotoBlock(target)}`),
        `    default: ${onDefault}`,
        `  }`
      );
    };
    /** Run a step of table `term.table` with `args`, and leave through the exit it takes. */
    const lowerTableStep = (step, term, args) => {
      const { short, fail, ...exits } = term.exits;
      const allArgs = ["rt", `&${tables.varByName.get(term.table)}`, ...args, "&last_exit"].join(", ");
      lines.push(
        `  { int tres = uvm_exec_${step}(${allArgs});`,
        `  if (tres == 2) ${gotoBlock(short)}`,
        `  if (tres == 4) ${fail !== undefined ? gotoBlock(fail) : FAIL}`
      );
      const cases = Object.entries(exits).map(([exit, target]) => [Number(exit), target]);
      if (cases.length === 1) lines.push(`  ${gotoBlock(cases[0][1])}`);
      else lowerSwitch("last_exit", cases, FAIL);
      lines.push(`  }`);
    };
    const refTo = (variable, index) => (index === undefined ? "NULL" : `&${variable(index)}`);
    const inRef = (name) => refTo((i) => `kin[${i}]`, inToIdx.get(name));
    const outRef = (name) => refTo((i) => `kout[${i}]`, outToIdx.get(name));
    const regRef = (name) => refTo((i) => `kreg_${i}`, regToIdx.get(name));

    function lowerStmt(s) {
      const kin = `kin[${inToIdx.get(s.src)}]`;
      const outIdx = outToIdx.get(s.dst);
      const kout = `kout[${outIdx}]`;
      const stack = `kstk_${stackToIdx.get(s.stack)}`;
      const temp = `ktmp_${tempToIdx.get(s.dst)}`;
      const scanPayload = (sid) => [
        `  { uint32_t ep = uvm_scan_payload(rt, ${kin}.bytes, ${kin}.pos, ${kin}.end, ${sid}, 0);`,
        `    if (ep == UINT32_MAX || ep > ${kin}.end) ${FAIL}`
      ];
      const openPush = `    if (!${kout}.has_push) { uvm_bw_init(rt, &${kout}.push_bw, 128u); ${kout}.has_push = 1; }`;
      switch (s.op) {
        case "peek_bits":
          return [
            `  if (${kin}.end - ${kin}.pos < ${s.offset + s.width}u) ${gotoBlock(s.onEof)}`,
            `  ${temp} = uvm_peek_u32(${kin}.bytes, ${kin}.pos + ${s.offset}u, ${s.width}u);`
          ];
        case "shift_bits":
        case "shift_tag":
          if (!(s.width > 0)) return [];
          return [`  if (${kin}.end - ${kin}.pos < ${s.width}u) ${FAIL}`, `  ${kin}.pos += ${s.width}u;`];
        case "push_bits":
          return [`  uvm_kout_push_bits(rt, &${kout}, ${bitsOf(s)}, ${s.width}u);`];
        case "unshift_bits":
          return [`  uvm_kout_unshift_bits(rt, &${kout}, ${bitsOf(s)}, ${s.width}u);`];
        case "set_reg":
          return [`  kreg_${regToIdx.get(s.reg)} = ${s.value | 0};`];
        case "stack_push":
          return [`  uvm_kstack_push(rt, &${stack}, ${bitsOf(s)}, ${s.width}u);`];
        case "stack_pop":
          return [
            `  if (${stack}.len_bits < ${s.width}u) ${gotoBlock(s.onEmpty)}`,
            `  ${temp} = uvm_kstack_pop(&${stack}, ${s.width}u);`
          ];
        case "stack_clear":
          return [`  ${stack}.len_bits = 0u;`];
        case "drain_guard":
          if (!activeInputs.has(s.src)) return [];
          if (schemaNodes[internSchemaExpr(s.schema)].fixedBits === 0) return [`  if (${kin}.pos != ${kin}.end) ${FAIL}`];
          return [`  ${kin}.pos = ${kin}.end;`];
        case "dpda_copy":
          return [
            ...scanPayload(internSchemaExpr(s.schema)),
            openPush,
            `    uvm_bw_copy_bits(rt, &${kout}.push_bw, ${kin}.bytes, ${kin}.pos, ep);`,
            `    ${kin}.pos = ep; }`
          ];
        case "dpda_coerce": {
          const srcSid = internSchemaExpr(s.srcSchema);
          const dstSid = internSchemaExpr(s.dstSchema);
          return [
            ...scanPayload(srcSid),
            `    UVal sv = uvm_raw_bits_to_val(rt, ${kin}.bytes, ${kin}.pos, ep, ${srcSid});`,
            `    ${kin}.pos = ep;`,
            `    UVal cv = uvm_coerce(rt, sv, ${srcSid}, ${dstSid});`,
            `    if (!cv) ${FAIL}`,
            openPush,
            `    uvm_emit_val_to_bw(rt, &${kout}.push_bw, cv, ${dstSid}, 1); }`
          ];
        }
        case "splice":
          return [`  uvm_kout_finalize(rt, &${kout}, &${kin}, ${outSids[outIdx]});`];
        case "close":
          return [`  uvm_kout_finalize(rt, &${kout}, NULL, ${outSids[outIdx]});`];
        case "yield":
          // Synchronous kernel runs without yielding!
          return [];
        default:
          throw new Error(`UVM kernel codegen: unsupported op '${s.op}'`);
      }
    }

    function lowerHandoff(term) {
      const targetKernel = kernelMeta.get(term.target);
      const targetProc = procByName.get(term.target);
      if (!targetKernel && !targetProc) throw new Error(`UVM handoff: unknown target '${term.target}'`);
      const targetSids = targetKernel ? targetKernel.inSids : targetProc.inputs.map((port) => port._sid);
      const args = term.inputs.map((_, j) => (targetKernel ? `hins[${j}]` : `harg_${j}`));
      const results = term.outputs.map((_, j) => (targetKernel ? `houts[${j}]` : "hres"));
      lines.push(`  {`);
      if (targetKernel) {
        lines.push(`    UVal hins[${Math.max(1, args.length)}];`, `    UVal houts[${Math.max(1, results.length)}];`);
      }
      args.forEach((arg, j) => {
        const rest = `uvm_kslice_remaining(rt, ${inRef(term.inputs[j])}, ${targetSids[j]})`;
        lines.push(`    ${targetKernel ? "" : "UVal "}${arg} = ${rest};`);
      });
      lines.push(...indentBy("    ", dropInputs));
      if (targetKernel) lines.push(`    if (!${targetKernel.cName}(rt, hins, houts)) {`);
      else lines.push(`    UVal hres = ${callProc(targetProc, args)};`, `    if (!hres) {`);
      lines.push(...indentBy("      ", [...dropClosedOutputs, "uvm_scratch_restore(rt, kmark);", "return 0;"]));
      lines.push(`    }`);
      results.forEach((result, j) => {
        const outIdx = outToIdx.get(term.outputs[j]);
        lines.push(`    uvm_kout_handoff_adopt(rt, &kout[${outIdx}], ${result}, ${outSids[outIdx]});`);
      });
      lines.push(...indentBy("    ", [...finishOutputs, "uvm_scratch_restore(rt, kmark);", "return 1;"]));
      lines.push(`  }`);
    }

    function lowerTerminator(term) {
      switch (term.op) {
        case "goto":
          lines.push(`  ${gotoBlock(term.target)}`);
          break;
        case "retire":
          lines.push(`  goto KL_retire;`);
          break;
        case "fail":
          lines.push(`  ${FAIL}`);
          break;
        case "switch_bits":
          lowerSwitch(
            `ktmp_${tempToIdx.get(term.src)}`,
            term.cases.map((c) => [bitsOf(c), c.target]),
            term.defaultTarget ? gotoBlock(term.defaultTarget) : FAIL
          );
          break;
        case "switch_reg":
          lowerSwitch(`kreg_${regToIdx.get(term.reg)}`, term.cases.map((c) => [c.value | 0, c.target]), FAIL);
          break;
        case "table_step":
          lowerTableStep("chunk_table", term, [
            regRef(term.reg),
            inRef(term.inputs[0]),
            inRef(term.inputs[1]),
            outRef(term.outputs[0]),
            outRef(term.outputs[1])
          ]);
          break;
        case "stack_table_step":
          lowerTableStep("stack_table", term, [
            regRef(term.reg),
            inRef(term.input),
            `&kstk_${stackToIdx.get(term.stack)}`,
            outRef(term.output)
          ]);
          break;
        case "fsm_table_step":
          lowerTableStep("fsm_table", term, [inRef(term.input), outRef(term.outputs[0]), outRef(term.outputs[1])]);
          break;
        case "handoff":
          lowerHandoff(term);
          break;
        default:
          throw new Error(`UVM kernel codegen: unsupported terminator '${term.op}'`);
      }
    }

    blocks.forEach(({ stmts, term }, i) => {
      lines.push(`KL_${i}: {`, ...stmts.flatMap(lowerStmt));
      lowerTerminator(term);
      lines.push(`}`);
    });

    const leave = (result) => indentBy("  ", [...dropInputs, "uvm_scratch_restore(rt, kmark);", `return ${result};`]);
    lines.push(`KL_retire:`, ...indentBy("  ", finishOutputs), ...leave(1));
    lines.push(`KL_fail:`, ...indentBy("  ", dropClosedOutputs), ...leave(0));
    lines.push(`}`);
    funcDefs.push(lines.join("\n"));
  }

  // --- 5. Shared Statement Emitter for Both Direct Procs and CONT_STACK Trampoline ---
  let labelSeq = 0;

  /**
   * Emits C lines for a statement list inside `proc`.
   * `ctx` provides:
   *   - `slotAt(i)`: C lvalue expression of slot `i` (`v_3` or `fp[3]`)
   *   - `failTarget`: C label string to `goto` on failure
   *   - `allocResumePc()` -> integer PC ID (only inside `uvm_eval_trampoline`)
   */
  function emitStmtBlock(proc, stmts, ctx, lines, indent = "  ") {
    const cs = proc.chanSchemas;
    const isCont = ctx.allocResumePc !== undefined;
    const slot = (ch) => ctx.slotAt(proc.slotOf.get(ch));
    const goFail = `goto ${ctx.failTarget};`;
    const emit = (...rows) => lines.push(...indentBy(indent, rows));

    const readUse = (ch, mode) => {
      if (mode === "move") return `uvm_move(&${slot(ch)})`;
      return isImm(cs.get(ch)) ? slot(ch) : `uval_dup(${slot(ch)})`;
    };
    const dropChan = (ch) => dropVar(slot(ch), cs.get(ch));
    const dropSlots = ({ _slotLo, _slotHi }) => {
      for (let i = _slotLo; i < _slotHi; i++) emit(dropVar(ctx.slotAt(i), cs.get(proc.slots[i])));
    };

    for (const s of stmts) {
      if (s._elidedByTmc) continue;
      const uses = getStmtInputUses(s).map((ch, i) => readUse(ch, s._useModes[i]));
      const dst = slot(s.dst);
      const failMissingTag = () => emit(...(s._useModes[0] === "move" ? [dropChan(s.src)] : []), goFail);
      /** Build `dst` with `call` from the array `<prefix>_<n>` of `values`. */
      const emitConstructor = (prefix, values, call) => {
        const tmp = `${prefix}_${labelSeq++}`;
        emit(
          `{ UVal ${tmp}[${values.length}];`,
          ...values.map((value, i) => `  ${tmp}[${i}] = ${value};`),
          `  ${dst} = ${call(`${values.length}u, ${tmp}`)}; }`
        );
      };
      /** Take the value apart with `call` into the array `<prefix>_<n>`, and that into `fields`. */
      const emitDestructor = (prefix, fields, call) => {
        const tmp = `${prefix}_${labelSeq++}`;
        emit(
          `{ UVal ${tmp}[${fields.length}];`,
          `  ${call(`${fields.length}u, ${tmp}`)}`,
          ...fields.map((f, i) => `  ${slot(f.name)} = ${tmp}[${i}];`),
          `}`
        );
      };

      switch (s.op) {
        case "const_unit":
          emit(`${dst} = UVAL_UNIT;`);
          break;

        case "drain":
          if (s._useModes[0] === "move") emit(dropChan(s.src));
          break;

        case "splice":
          emit(`${dst} = ${uses[0]};`);
          break;

        case "coerce":
          emit(`${dst} = uvm_coerce(rt, ${uses[0]}, ${s._srcSid}, ${s._dstSid});`, `if (!${dst}) ${goFail}`);
          break;

        case "wrap": {
          const dstSid = cs.get(s.dst);
          const edge = unionTagLookup(dstSid, s.tag);
          if (!edge) {
            failMissingTag();
            continue;
          }
          emit(`${dst} = uvm_wrap(rt, ${uses[0]}, ${dstSid}, ${edge.ordinal}u);`);
          break;
        }

        case "wrap_mux": {
          const { ordinal } = unionTagLookup(s._unionSid, s.tag);
          emitConstructor("wm", uses, (array) => `uvm_wrap_mux(rt, ${ordinal}u, ${array})`);
          break;
        }

        case "match": {
          const srcSid = cs.get(s.src);
          const edge = unionTagLookup(srcSid, s.tag);
          if (!edge) {
            failMissingTag();
            continue;
          }
          emit(
            `${dst} = uvm_match(rt, ${uses[0]}, ${srcSid}, ${edge.ordinal}u, ${cs.get(s.dst)});`,
            `if (!${dst}) ${goFail}`
          );
          break;
        }

        case "match_demux": {
          const edge = unionTagLookup(s._unionSid, s.tag);
          if (!edge) {
            failMissingTag();
            continue;
          }
          emitDestructor("md", s.fields, (array) =>
            `if (!uvm_match_demux(rt, ${uses[0]}, ${s._unionSid}, ${edge.ordinal}u, ${s._prodSid}, ${array})) ${goFail}`
          );
          break;
        }

        case "mux": {
          const sorted = s.fields
            .map(({ label }, i) => ({ label, use: uses[i] }))
            .sort((a, b) => compareLabels(a.label, b.label));
          if (sorted.length === 0) emit(`${dst} = UVAL_UNIT;`);
          else emitConstructor("mx", sorted.map((f) => f.use), (array) => `uvm_mux(rt, ${cs.get(s.dst)}, ${array})`);
          break;
        }

        case "demux": {
          const sorted = [...s.fields].sort((a, b) => compareLabels(a.label, b.label));
          if (sorted.length === 0) emit(`uval_drop(rt, ${uses[0]});`);
          else emitDestructor("dm", sorted, (array) => `uvm_demux(rt, ${uses[0]}, ${cs.get(s.src)}, ${array});`);
          break;
        }

        case "tee": {
          const srcIsImm = isImm(cs.get(s.src));
          const tv = `tv_${labelSeq++}`;
          emit(`{ UVal ${tv} = ${uses[0]};`);
          s.dsts.forEach((copy, j) => {
            const isLast = j === s.dsts.length - 1;
            emit(`  ${slot(copy)} = ${isLast || srcIsImm ? tv : `uval_dup(${tv})`};`);
          });
          if (s.dsts.length === 0 && !srcIsImm) emit(`  uval_drop(rt, ${tv});`);
          emit(`}`);
          break;
        }

        case "exec": {
          const km = kernelMeta.get(s.target);
          if (!km) throw new Error(`UVM codegen: unknown kernel '${s.target}'`);
          const id = labelSeq++;
          emit(
            `{ UVal ki_${id}[${Math.max(1, uses.length)}]; UVal ko_${id}[${Math.max(1, s.outputs.length)}];`,
            ...uses.map((use, i) => `  ki_${id}[${i}] = ${use};`),
            `  if (!${km.cName}(rt, ki_${id}, ko_${id})) ${goFail}`,
            ...s.outputs.map((out, j) => `  ${slot(out)} = ko_${id}[${j}];`),
            `}`
          );
          break;
        }

        case "spawn": {
          const id = labelSeq++;

          // 1. Direct Self-Tail Loop (`SELF_TAIL`) or Tail-Modulo-Constructor Loop (`SELF_TMC`)
          if (!isCont && s._selfMode) {
            emit(`{`);
            const siblings = s._selfMode === "TMC" ? s._tmcSiblingInputs : [];
            siblings.forEach((ch, j) => emit(`  UVal sib_${id}_${j} = ${readUse(ch, s._tmcSiblingModes[j])};`));
            uses.forEach((use, i) => emit(`  UVal nxt_${id}_${i} = ${use};`));

            if (s._selfMode === "TMC") {
              const cons = s._tmcCons;
              const holeIdx = s._tmcHoleIdx;
              let tagExpr = "UOBJ_TUPLE";
              if (cons.op !== "mux") tagExpr = `${unionTagLookup(cs.get(cons.dst), cons.tag).ordinal}u`;
              if (cons.op === "wrap_mux") tagExpr += " | UOBJ_FUSED_FLAG";
              const fields = siblings.map((_, j) => `sib_${id}_${j}`);
              fields.splice(holeIdx, 0, "0ULL");
              emit(
                `  UHeapNode *tn_${id} = (UHeapNode *)uvm_obj_alloc(rt, sizeof(UHeapNode) + ${fields.length}u * sizeof(UVal), (uint16_t)(${tagExpr}));`,
                `  tn_${id}->arity = ${fields.length}u; rt->stat_heap_allocs++;`,
                ...fields.map((value, i) => `  tn_${id}->fields[${i}] = ${value};`),
                `  *tmc_hole = (UVal)(uintptr_t)tn_${id};`,
                `  tmc_hole = &tn_${id}->fields[${holeIdx}];`
              );
            }
            uses.forEach((_, i) => emit(`  ${slot(proc.inputs[i].name)} = nxt_${id}_${i};`));
            emit(`  goto L_tail_loop;`, `}`);
            continue;
          }

          const callee = procByName.get(s.target);
          if (!callee) throw new Error(`UVM codegen: unknown spawn target '${s.target}'`);
          const args = uses.map((_, i) => `ca_${id}_${i}`);
          emit(`{`, ...uses.map((use, i) => `  UVal ${args[i]} = ${use};`));

          // 2. `CONT_STACK -> CONT_STACK` heap continuation frame push!
          if (isCont && callee.mode === "CONT_STACK") {
            const resumePc = ctx.allocResumePc();
            const outSlot = s._unusedOuts.includes(s.outputs[0]) ? -1 : proc.slotOf.get(s.outputs[0]);
            const frameSize = `${callee.slots.length}u`;
            emit(
              `  uvm_push_cont(rt, ${resumePc}, base, ${outSlot});`,
              `  uint32_t nbase_${id} = rt->val_top;`,
              `  uvm_ensure_val_stack(rt, nbase_${id} + ${frameSize});`,
              `  rt->val_top = nbase_${id} + ${frameSize};`,
              `  memset(rt->val_stack + nbase_${id}, 0, ${frameSize} * sizeof(UVal));`,
              ...args.map((arg, i) => `  rt->val_stack[nbase_${id} + ${i}u] = ${arg};`),
              `  base = nbase_${id}; fp = rt->val_stack + base;`,
              `  pc = ${callee._entryPc}; goto L_dispatch;`,
              `}`,
              `L_pc_${resumePc}:;`,
              `fp = rt->val_stack + base;`
            );
            continue;
          }

          // 3. Direct C call to `ACYCLIC`, `SELF_TAIL`, `SELF_TMC`, or external `CONT_STACK` wrapper
          const out = slot(s.outputs[0]);
          if (isCont) {
            emit(
              `  UVal cres_${id} = ${callProc(callee, args)};`,
              `  fp = rt->val_stack + base;`,
              `  if (!cres_${id}) ${goFail}`,
              `  ${out} = cres_${id};`
            );
          } else {
            emit(`  ${out} = ${callProc(callee, args)};`, `  if (!${out}) ${goFail}`);
          }
          emit(`}`);
          break;
        }

        case "switch": {
          const id = labelSeq++;
          const ordVar = (j) => `sw_${id}_${j}`;
          const sidOf = (j) => cs.get(s.inputs[j]);
          const isTested = s.inputs.map((_, j) => s.arms.some((arm) => arm.patterns[j].kind === "tag"));
          s.inputs.forEach((ch, j) => {
            if (isTested[j]) emit(`uint32_t ${ordVar(j)} = uvm_peek_tag_ord(rt, ${slot(ch)}, ${sidOf(j)});`);
          });
          emit(...s._postPeekDrops.map(dropChan));

          const emitArm = (body, entryDrops, armIndent) => {
            lines.push(...indentBy(armIndent, entryDrops.map(dropChan)));
            emitStmtBlock(proc, body, ctx, lines, armIndent);
          };

          if (s.inputs.length === 1 && isTested[0]) {
            const seenOrds = new Set();
            const armIndent = `${indent}    `;
            emit(`switch (${ordVar(0)}) {`);
            for (const { patterns: [pat], body, _entryDrops } of s.arms) {
              const edge = pat.kind === "tag" && unionTagLookup(sidOf(0), pat.tag);
              if (!edge || seenOrds.has(edge.ordinal)) continue;
              seenOrds.add(edge.ordinal);
              emit(`  case ${edge.ordinal}u: {`);
              emitArm(body, _entryDrops, armIndent);
              emit(`    break;`, `  }`);
            }
            emit(`  default: {`);
            if (s.defaultBody) {
              emitArm(s.defaultBody, s._defaultEntryDrops, armIndent);
              emit(`    break;`);
            } else {
              emit(`    ${goFail}`);
            }
            emit(`  }`, `}`);
            break;
          }

          // Multi-column switch -> `if / else if / else`
          let isFirst = true;
          const openBranch = (conds) => {
            const condition = conds.length > 0 ? `if (${conds.join(" && ")}) {` : "{";
            emit(isFirst ? condition : `else ${condition}`);
            isFirst = false;
          };
          let isExhaustive = false;
          for (const arm of s.arms) {
            const tests = arm.patterns
              .map((pat, j) => ({ j, pat }))
              .filter(({ pat }) => pat.kind === "tag")
              .map(({ j, pat }) => ({ j, edge: unionTagLookup(sidOf(j), pat.tag) }));
            if (tests.some(({ edge }) => !edge)) continue;
            openBranch(tests.map(({ j, edge }) => `${ordVar(j)} == ${edge.ordinal}u`));
            emitArm(arm.body, arm._entryDrops, `${indent}  `);
            emit(`}`);
            isExhaustive = tests.length === 0;
            if (isExhaustive) break;
          }
          if (!isExhaustive) {
            openBranch([]);
            if (s.defaultBody) emitArm(s.defaultBody, s._defaultEntryDrops, `${indent}  `);
            else emit(`  ${goFail}`);
            emit(`}`);
          }
          break;
        }

        case "spec": {
          const id = labelSeq++;
          if (s.branches.length === 0) {
            s.inputs.forEach((ch, j) => {
              if (s._useModes[j] === "move") emit(dropChan(ch));
            });
            emit(goFail);
            continue;
          }

          // Save owned inputs into `s._saveVars`
          s._saveVars.forEach((saved, j) => emit(`${slot(saved)} = ${uses[j]};`));

          const doneLbl = `L_spec_done_${id}`;
          for (const [b, br] of s.branches.entries()) {
            const isLast = b === s.branches.length - 1;
            // The trampoline rolls back a failed branch with a `USpecFrame` on `rt->spec_stack`,
            // a direct C function with a label of its own
            const nextPc = isCont && !isLast ? ctx.allocResumePc() : null;
            const failLbl = `L_spec_fail_${id}_${b}`;

            s._saveVars.forEach((saved, j) => {
              emit(`${slot(br._inVars[j])} = ${readUse(saved, isLast ? "move" : "dup")};`);
            });
            if (nextPc !== null) {
              emit(`uvm_push_spec(rt, ${nextPc}, rt->cont_top, rt->val_top, base, ${br._slotLo}, ${br._slotHi});`);
            }
            emit(...br._entryDrops.map(dropChan));
            emitStmtBlock(proc, br.body, isCont ? ctx : { ...ctx, failTarget: failLbl }, lines, indent);
            if (nextPc !== null) emit(`rt->spec_top--;`);
            if (!isLast) emit(...s._saveVars.map(dropChan));
            s.outputs.forEach((out, l) => emit(`${slot(out)} = ${readUse(br._outVars[l], "move")};`));
            // Drop any stray unmoved slots in `[br._slotLo .. br._slotHi)`
            dropSlots(br);
            emit(`goto ${doneLbl};`);

            if (nextPc !== null) {
              emit(`L_pc_${nextPc}:;`, `fp = rt->val_stack + base;`);
            } else if (!isCont) {
              emit(`${failLbl}:;`);
              dropSlots(br);
              if (isLast) emit(goFail);
              else if (hosted) emit(`if (rt->provider_fault) ${goFail}`);
            }
          }
          emit(`${doneLbl}:;`);
          break;
        }

        default:
          throw new Error(`UVM proc codegen: unsupported op '${s.op}'`);
      }
      for (const ch of s._unusedOuts || []) emit(dropChan(ch));
    }
  }

  /** Releases every slot of `p` that still holds a counted value. */
  const dropOwnedSlots = (p, slotAt) => p.slots
    .map((ch, i) => (isImm(p.chanSchemas.get(ch)) ? null : `if (${slotAt(i)}) uval_drop(rt, ${slotAt(i)});`))
    .filter(Boolean);
  const entryDropLines = (p, slotAt) =>
    p.entryDrops.map((ch) => dropVar(slotAt(p.slotOf.get(ch)), p.chanSchemas.get(ch)));
  const outSlotOf = (p) => p.slotOf.get(p.outputs[0].name);

  // --- 6. Emit `CONT_STACK` Trampoline (if any CONT_STACK procs exist) ---
  if (contProcs.length > 0) {
    let pcCounter = 0;
    for (const p of contProcs) {
      p._entryPc = pcCounter++;
    }

    const bodyLines = [];
    const slotAt = (i) => `fp[${i}]`;
    for (const p of contProcs) {
      const returnLabel = `L_provider_ret_${p.id}`;
      const slot = (ch) => slotAt(p.slotOf.get(ch));
      bodyLines.push(`  L_pc_${p._entryPc}: {`, ...indentBy("    ", [
        `fp = rt->val_stack + base;`,
        ...providerDispatch(p, slot, returnLabel, "L_tramp_fail"),
        ...entryDropLines(p, slotAt)
      ]));
      emitStmtBlock(
        p, p.body, { slotAt, failTarget: "L_tramp_fail", allocResumePc: () => pcCounter++ }, bodyLines, "    "
      );
      if (providerSlots?.byProc.has(p.name)) bodyLines.push(`    ${returnLabel}:;`);
      bodyLines.push(...indentBy("    ", [
        `UVal pres = uvm_move(&${slotAt(outSlotOf(p))});`,
        ...dropOwnedSlots(p, slotAt),
        `rt->val_top = base;`,
        `if (rt->cont_top == entry_cont_depth) return pres;`,
        `UContFrame cf = rt->cont_stack[--rt->cont_top];`,
        `base = (uint32_t)cf.caller_base;`,
        `fp = rt->val_stack + base;`,
        `if (cf.out_slot >= 0) fp[cf.out_slot] = pres; else uval_drop(rt, pres);`,
        `pc = cf.resume_pc;`,
        `goto L_dispatch;`
      ]), `  }`);
    }

    const canResumeSpec = hosted ? "!rt->provider_fault && " : "";
    funcDefs.push([
      `static UVal uvm_eval_trampoline(UVMRuntime *rt, int32_t entry_pc, uint32_t init_slots, const UVal *init_args, int32_t num_args, int32_t init_out_slot) {`,
      `  (void)init_out_slot;`,
      `  uint32_t entry_val_top = rt->val_top;`,
      `  uint32_t entry_cont_depth = rt->cont_top;`,
      `  uint32_t entry_spec_depth = rt->spec_top;`,
      `  uint32_t base = entry_val_top;`,
      `  uvm_ensure_val_stack(rt, base + init_slots);`,
      `  rt->val_top = base + init_slots;`,
      `  memset(rt->val_stack + base, 0, init_slots * sizeof(UVal));`,
      `  for (int32_t i = 0; i < num_args; i++) rt->val_stack[base + (uint32_t)i] = init_args[i];`,
      `  UVal *fp = rt->val_stack + base;`,
      `  int32_t pc = entry_pc;`,
      `L_dispatch:`,
      `  switch (pc) {`,
      ...Array.from({ length: pcCounter }, (_, pc) => `    case ${pc}: goto L_pc_${pc};`),
      `    default: goto L_tramp_fail;`,
      `  }`,
      ...bodyLines,
      `L_tramp_fail:`,
      `  if (${canResumeSpec}rt->spec_top > entry_spec_depth) {`,
      `    USpecFrame sf = rt->spec_stack[--rt->spec_top];`,
      `    for (uint32_t k = sf.val_top; k < rt->val_top; k++) uvm_drop_slot(rt, &rt->val_stack[k]);`,
      `    for (int32_t s = sf.slot_lo; s < sf.slot_hi; s++) uvm_drop_slot(rt, &rt->val_stack[sf.frame_base + (uint32_t)s]);`,
      `    rt->cont_top = sf.cont_depth;`,
      `    rt->val_top = sf.val_top;`,
      `    base = sf.frame_base;`,
      `    fp = rt->val_stack + base;`,
      `    pc = sf.fail_pc;`,
      `    goto L_dispatch;`,
      `  }`,
      `  for (uint32_t k = entry_val_top; k < rt->val_top; k++) uvm_drop_slot(rt, &rt->val_stack[k]);`,
      `  rt->val_top = entry_val_top;`,
      `  rt->cont_top = entry_cont_depth;`,
      ...(hosted ? [`  rt->spec_top = entry_spec_depth;`] : []),
      `  return UVAL_FAIL;`,
      `}`
    ].join("\n"));
  }

  // --- 7. Emit C Functions for All Procs (`ACYCLIC`, `SELF_TAIL`, `SELF_TMC`, and `CONT_STACK` wrappers) ---
  for (const p of procs) {
    const pLines = [`${procSignature(p)} {`];

    if (p.mode === "CONT_STACK") {
      const args = p.inputs.map((_, i) => `a_${i}`);
      if (args.length > 0) pLines.push(`  UVal init_args[${args.length}] = { ${args.join(", ")} };`);
      const initArgs = args.length > 0 ? "init_args" : "NULL";
      pLines.push(
        `  return uvm_eval_trampoline(rt, ${p._entryPc}, ${p.slots.length}u, ${initArgs}, ${args.length}, ${outSlotOf(p)});`,
        `}`
      );
      funcDefs.push(pLines.join("\n"));
      continue;
    }

    // Declare local `UVal v_0 = 0ULL, ...`
    const slotAt = (i) => `v_${i}`;
    p.slots.forEach((_, i) => pLines.push(`  UVal ${slotAt(i)} = ${i < p.inputs.length ? `a_${i}` : "0ULL"};`));

    const isTmc = p.mode === "SELF_TMC";
    if (isTmc) pLines.push(`  UVal tmc_root = 0ULL;`, `  UVal *tmc_hole = &tmc_root;`);
    if (isTmc || p.mode === "SELF_TAIL") pLines.push(`L_tail_loop:;`);

    const slot = (ch) => slotAt(p.slotOf.get(ch));
    pLines.push(...indentBy("  ", [
      ...providerDispatch(p, slot, "L_provider_return", "L_proc_fail"),
      ...entryDropLines(p, slotAt)
    ]));
    emitStmtBlock(p, p.body, { slotAt, failTarget: "L_proc_fail" }, pLines, "  ");

    const dropOwned = indentBy("  ", dropOwnedSlots(p, slotAt));
    if (providerSlots?.byProc.has(p.name)) pLines.push("L_provider_return:;");
    pLines.push(`  UVal ret_val = uvm_move(&${slotAt(outSlotOf(p))});`, ...dropOwned);
    if (isTmc) pLines.push(`  *tmc_hole = ret_val;`);
    pLines.push(`  return ${isTmc ? "tmc_root" : "ret_val"};`, `L_proc_fail:;`, ...dropOwned);
    if (isTmc) pLines.push(`  if (tmc_root) uval_drop(rt, tmc_root);`);
    pLines.push(`  return UVAL_FAIL;`, `}`);
    funcDefs.push(pLines.join("\n"));
  }

  // --- 8. Emit `uvm_eval_entry` ---
  const entryProc = procByName.get(procPlan.entryName);
  const entryLines = entryProc
    ? [`  return ${callProc(entryProc, ["root_in"])};`]
    : [
        `  UVal ins[1] = { root_in };`,
        `  UVal outs[1] = { UVAL_FAIL };`,
        `  if (!${kernelMeta.get(schemaInfo.entryName).cName}(rt, ins, outs)) return UVAL_FAIL;`,
        `  return outs[0];`
      ];
  const entryBody = [`static UVal uvm_eval_entry(UVMRuntime *rt, UVal root_in) {`, ...entryLines, `}`].join("\n");

  const cSource = [
    "/* Generated by @fraczak/k UVM C11/Wasm Compiler */",
    ...(hosted ? [
      "#define UVM_WIRE_PROVIDERS 1",
      fs.readFileSync(path.join(__dirname, "runtime", "wire-provider.h"), "utf8")
    ] : []),
    runtimeHeader ?? getRuntimeHeader(),
    "/* === Forward Declarations === */",
    ...forwardDecls,
    "/* === Static Schema, Header & Lookup Table Data === */",
    ...dataDecls,
    "/* === Compiled Kernels & Procedures === */",
    ...funcDefs,
    "/* === Entry Bootstrap === */",
    entryBody
  ].join("\n\n") + "\n";

  const modes = {};
  for (const p of procs) modes[p.mode] = (modes[p.mode] || 0) + 1;
  return {
    cSource,
    ...(hosted ? { providerManifest: providerSlots.manifest } : {}),
    entry: schemaInfo.entryName,
    inPlist: schemaInfo.inPlist,
    outPlist: schemaInfo.outPlist,
    inHeader: schemaInfo.inHeader,
    outHeader: schemaInfo.outHeader,
    stats: {
      schemas: schemaNodes.length,
      needsSplit: schemaNodes.filter((s) => s.needsSplit).length,
      procs: procs.length,
      kernels: (mod.kernels || []).length,
      tables: (mod.tables || []).length,
      totalTableBytes: tables.totalBytes,
      modes
    }
  };
}
