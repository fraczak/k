/**
 * `mono` kTVM -> Standalone Native C99 / LLVM Codegen (`k/ktvm/llvm/lower-c.mjs`).
 *
 * Compiles any validated concrete `mono` kTVM module into a single self-contained
 * C99 source file embedding `runtime.h`, ready for `clang -O3`:
 *   - Global Moore-minimized schema DFA (`KTVM_SCHEMA_NODES`, `KTVM_SCHEMA_EDGES`)
 *   - Canonical `k-wire` bit encodings for all interned tags (for general native
 *     k-wire header verification across all Unicode planes)
 *   - Pre-encoded input/output `k-wire` header prefixes (O(headerBytes) memcmp!)
 *   - Packed `static const` 16-byte tables (`chunk_table`, `stack_table`, `fsm_table`)
 *   - Straight-line C instantiation functions for `proc`, `switch` arms, `spec` branches
 *   - Direct `goto` / `switch (ks->pc)` state machines for every `kernel`
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { collectSwitchOuterIO, forEachRef, forEachWrite, walkStmts } from "../ast.mjs";
import {
  emitCTables,
  encodePatternHeaderBits,
  encodeTagWireBits,
  fieldNamesInOrder,
  findCallable,
  formatCBytes,
  indexKernel,
  internModuleSchemas,
  splitKernelStates,
  testedInputMask
} from "../emit-common.mjs";
import { validateModule } from "../validator.mjs";
import { fixedSchemaBitWidth } from "../schema.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let _runtimeHSource = null;
function getRuntimeHSource() {
  if (_runtimeHSource === null) {
    _runtimeHSource = fs.readFileSync(path.join(__dirname, "runtime.h"), "utf8");
  }
  return _runtimeHSource;
}

const FAIL = "return ktvm_k_fail(rt, n);";
const formatByteArray = (bytes) => (bytes.length === 0 ? "{ 0 }" : formatCBytes(bytes));
const formatRows = (rows) => `{\n${rows.join(",\n")}\n}`;
const sameBits = (a, b) => a.bitLen === b.bitLen && Buffer.compare(a.bytes, b.bytes) === 0;

/** Kinds of names that a statement block captures, and the C type and descriptor code of each. */
const SLOT_KINDS = {
  chan: { type: "KtvmChan", code: 0 },
  barrier: { type: "KtvmBarrier", code: 1 },
  token: { type: "KtvmToken", code: 2 }
};
const chanSlots = (names) => names.map((name) => ({ kind: "chan", name }));

/**
 * Compile a concrete `mono` kTVM module into standalone C99 source code.
 */
export function compileKTVMToC(
  mod,
  {
    entry = null,
    validate = true,
    verifyTables = true,
    acceptedInputPlists = []
  } = {}
) {
  if (mod.layer !== "mono") {
    throw new Error(`compileKTVMToC requires a 'mono' kTVM module (got '${mod.layer}')`);
  }
  if (validate) {
    validateModule(mod, { verifyTables });
  }

  const entryName = entry || mod.entry;
  const entryTarget = findCallable(mod, entryName);
  if (!entryTarget) throw new Error(`Unknown entry '${entryName}'`);
  if (entryTarget.inputs.length !== 1 || entryTarget.outputs.length !== 1) {
    throw new Error(`compileKTVMToC requires single-input, single-output entry '${entryName}'`);
  }

  // --- 1. Global Moore-Minimized Schema Table & Tag Interning ---
  const {
    schemaNodes, tagStrings, internTag, internSchemaExpr, inPlist, outPlist, inSchemaId, outSchemaId
  } = internModuleSchemas(mod, entryTarget);

  // --- 2. Build Static C Data Declarations ---
  const dataDecls = [];
  const forwardDecls = [];
  const funcDefs = [];

  // Schema edges & nodes
  const flatEdges = [];
  const nodeRows = [];
  for (const { kind, width, edges } of schemaNodes) {
    nodeRows.push(`  { ${kind === "union" ? 1 : 0}, ${width}, ${edges.length}, ${flatEdges.length} }`);
    for (const { tagId, target } of edges) flatEdges.push(`  { ${tagId}, ${target} }`);
  }
  if (flatEdges.length === 0) flatEdges.push("  { 0, 0 }");

  dataDecls.push(`const KtvmSchemaEdge KTVM_SCHEMA_EDGES[] = ${formatRows(flatEdges)};`);
  dataDecls.push(`const KtvmSchemaNode KTVM_SCHEMA_NODES[] = ${formatRows(nodeRows)};`);
  dataDecls.push(`const int32_t KTVM_NUM_SCHEMA_NODES = ${schemaNodes.length};`);
  dataDecls.push(`const int32_t KTVM_IN_SCHEMA_ID = ${inSchemaId};`);
  dataDecls.push(`const int32_t KTVM_IN_FIXED_BITS = ${fixedSchemaBitWidth(inPlist, 0)};`);
  dataDecls.push(`const int32_t KTVM_OUT_SCHEMA_ID = ${outSchemaId};`);

  // Interned tag k-wire bit arrays
  const tagWireRows = tagStrings.map((tag, i) => {
    const { bytes, bitLen } = encodeTagWireBits(tag);
    dataDecls.push(`static const uint8_t KTVM_TAG_BYTES_${i}[] = ${formatByteArray(bytes)};`);
    return `  { KTVM_TAG_BYTES_${i}, ${bitLen} }`;
  });
  if (tagWireRows.length === 0) {
    dataDecls.push("static const uint8_t KTVM_TAG_BYTES_0[] = { 0 };");
    tagWireRows.push("  { KTVM_TAG_BYTES_0, 0 }");
  }
  dataDecls.push(`const KtvmTagWire KTVM_TAG_WIRES[] = ${formatRows(tagWireRows)};`);
  dataDecls.push(`const int32_t KTVM_NUM_TAGS = ${tagStrings.length};`);

  // Pre-encoded input/output headers (canonical Moore-minimized + any extra accepted input headers)
  const inHeader = encodePatternHeaderBits(inPlist);
  const outHeader = encodePatternHeaderBits(outPlist);
  const headerPresets = [inHeader];
  for (const extraPl of acceptedInputPlists || []) {
    if (!extraPl) continue;
    try {
      const header = encodePatternHeaderBits(extraPl);
      if (!headerPresets.some((preset) => sameBits(preset, header))) headerPresets.push(header);
    } catch { /* ignore invalid extra hint */ }
  }
  const hdrPresetRows = headerPresets.map(({ bytes, bitLen }, i) => {
    dataDecls.push(`static const uint8_t KTVM_IN_HDR_${i}[] = ${formatByteArray(bytes)};`);
    return `  { KTVM_IN_HDR_${i}, ${bitLen} }`;
  });
  dataDecls.push(`const KtvmHeaderPreset KTVM_ACCEPTED_IN_HEADERS[] = ${formatRows(hdrPresetRows)};`);
  dataDecls.push(`const int32_t KTVM_NUM_ACCEPTED_IN_HEADERS = ${headerPresets.length};`);
  dataDecls.push(`const uint8_t KTVM_OUT_HDR_BYTES[] = ${formatByteArray(outHeader.bytes)};`);
  dataDecls.push(`const int32_t KTVM_OUT_HDR_BITS = ${outHeader.bitLen};`);

  // --- 3. Emit Packed Tables (`chunk_table`, `stack_table`, `fsm_table`) ---
  const tables = emitCTables(mod, "KTVM", "KtvmTableMeta");
  dataDecls.push(...tables.decls);

  // --- 4. Pre-register Proc & Kernel Function Names ---
  let fnSeq = 0;
  let descSeq = 0;
  const procFnName = new Map();
  const kernelMeta = new Map();

  /** Name of a new instantiation function, which `compileBlockFn` defines. */
  const declareBlockFn = (prefix) => {
    const fn = `ktvm_${prefix}_${fnSeq++}`;
    forwardDecls.push(`static void ${fn}(KtvmRuntime *rt, KtvmScope *sc, void **env);`);
    return fn;
  };

  for (const p of mod.procs || []) procFnName.set(p.name, declareBlockFn("proc"));

  for (const k of mod.kernels || []) {
    const fn = `ktvm_kern_${fnSeq++}`;
    forwardDecls.push(`static int ${fn}(KtvmRuntime *rt, KtvmNode *n);`);
    const regs = k.regs || [];
    let regInitVar = "NULL";
    if (regs.length > 0) {
      regInitVar = `KTVM_REG_INIT_${fn}`;
      dataDecls.push(`static const int32_t ${regInitVar}[] = { ${regs.map((r) => r.init | 0).join(", ")} };`);
    }
    const index = indexKernel(k);
    const sizes = [k.inputs, k.outputs, regs, k.stacks || []].map((items) => items.length);
    kernelMeta.set(k.name, {
      fn,
      index,
      emitCall: (scope) =>
        `ktvm_emit_kernel(rt, ${scope}, ${[fn, ...sizes, index.tempToIdx.size, regInitVar].join(", ")})`
    });
  }

  // --- 5. Compile Proc / Switch-Arm / Spec-Branch Instantiation Functions ---
  function compileBlockFn(fnName, stmts, envSlots) {
    const locals = { chan: new Map(), barrier: new Map(), token: new Map() }; // name -> C variable
    const chanVar = (name) => locals.chan.get(name);
    const decls = [];
    const body = [];
    let lvSeq = 0;

    const declareLocal = (kind, name, init) => {
      const lv = `v_${lvSeq++}`;
      decls.push(`  ${SLOT_KINDS[kind].type} *${lv} = ${init};`);
      locals[kind].set(name, lv);
      return lv;
    };
    envSlots.forEach(({ kind, name }, i) => declareLocal(kind, name, `(${SLOT_KINDS[kind].type} *)env[${i}]`));

    /** Allocate a node with `alloc` and connect it; `$N` stands for the node in `extraLines`. */
    const emitNodeFrom = (alloc, ins, outs, extraLines) => {
      const nv = `n_${lvSeq++}`;
      body.push(
        `  {`,
        `    KtvmNode *${nv} = ${alloc};`,
        `    if (${nv}) {`,
        ...ins.map((name, i) => `      ktvm_node_set_in(${nv}, ${i}, ${chanVar(name)});`),
        ...outs.map((name, i) => `      ktvm_node_set_out(${nv}, ${i}, ${chanVar(name)});`),
        ...extraLines.map((line) => `      ${line.replaceAll("$N", nv)}`),
        `    }`,
        `  }`
      );
    };
    const emitNode = (kind, ins, outs, extraLines = []) =>
      emitNodeFrom(`ktvm_node_alloc(rt, sc, ${kind}, ${ins.length}, ${outs.length})`, ins, outs, extraLines);

    const stmtList = stmts || [];
    const localChans = new Set(stmtList.filter((s) => s.op === "chan").map((s) => s.name));

    // Identify local `chan %u; const_unit -> %u; wrap |T %u -> %w` pairs where `%u`
    // has no other reference in this block -> elide `%u` and emit `ktvm_eager_const_wrap`!
    const refCounts = new Map();
    walkStmts(stmtList, (s) => forEachRef(s, (c) => refCounts.set(c, (refCounts.get(c) || 0) + 1)));
    const wrapped = new Set(stmtList.filter((s) => s.op === "wrap").map((s) => s.src));
    const elidedConstChans = new Set(
      stmtList
        .filter((s) => s.op === "const_unit" && localChans.has(s.dst) && refCounts.get(s.dst) === 2)
        .map((s) => s.dst)
        .filter((c) => wrapped.has(c))
    );

    // An eager splice/wrap never releases a channel before a later `switch` captures it.
    const lastSwitchIdx = stmtList.findLastIndex((s) => s.op === "switch");

    // Channels already produced before the current statement (outer inputs + prior outputs)
    const producedSet = new Set(
      envSlots.filter((slot) => slot.kind === "chan" && !localChans.has(slot.name)).map((slot) => slot.name)
    );

    for (const [si, s] of stmtList.entries()) {
      const canRunNow = producedSet.has(s.src) && si >= lastSwitchIdx;
      switch (s.op) {
        case "chan":
          if (elidedConstChans.has(s.name)) break;
          declareLocal("chan", s.name, `ktvm_chan_alloc(rt, sc, ${internSchemaExpr(s.schema)})`);
          break;
        case "barrier":
          declareLocal("barrier", s.name, "ktvm_barrier_alloc(rt)");
          break;
        case "const_unit":
          if (elidedConstChans.has(s.dst)) break;
          body.push(`  ktvm_bd_close(${chanVar(s.dst)});`);
          break;
        case "splice":
          if (canRunNow) body.push(`  ktvm_splice(rt, ${chanVar(s.src)}, ${chanVar(s.dst)});`);
          else emitNode("NK_SPLICE", [s.src], [s.dst]);
          break;
        case "coerce": {
          const srcSid = internSchemaExpr(s.srcSchema);
          const dstSid = internSchemaExpr(s.dstSchema);
          emitNode("NK_COERCE", [s.src], [s.dst], [`$N->a0 = ${srcSid}; $N->a1 = ${dstSid};`]);
          break;
        }
        case "wrap": {
          const tagId = internTag(s.tag);
          if (elidedConstChans.has(s.src)) {
            body.push(`  ktvm_eager_const_wrap(rt, ${chanVar(s.dst)}, ${tagId});`);
          } else if (canRunNow) {
            body.push(`  ktvm_eager_wrap(rt, ${chanVar(s.src)}, ${chanVar(s.dst)}, ${tagId});`);
          } else {
            emitNode("NK_WRAP", [s.src], [s.dst], [`$N->a0 = ${tagId};`]);
          }
          break;
        }
        case "match":
          emitNode("NK_MATCH", [s.src], [s.dst], [`$N->a0 = ${internTag(s.tag)};`]);
          break;
        case "demux":
        case "mux": {
          const sorted = fieldNamesInOrder(s.fields);
          const [kind, ins, outs] = s.op === "mux" ? ["NK_MUX", sorted, [s.dst]] : ["NK_DEMUX", [s.src], sorted];
          emitNode(kind, ins, outs, [`$N->a0 = ${internSchemaExpr(s.schema)};`]);
          break;
        }
        case "tee":
          emitNode("NK_TEE", [s.src], s.dsts);
          break;
        case "drain":
          emitNode("NK_DRAIN", [s.src], [], [
            `$N->a0 = ${internSchemaExpr(s.schema)};`,
            `ktvm_barrier_add_drain(${s.barrier ? locals.barrier.get(s.barrier) : "NULL"}, $N);`
          ]);
          break;
        case "gate":
          emitNode("NK_GATE", [s.src], [s.dst], [
            `ktvm_barrier_add_gate(${locals.barrier.get(s.barrier)}, $N);`
          ]);
          break;
        case "spawn": {
          const targetFn = procFnName.get(s.target);
          if (!targetFn) throw new Error(`Unknown spawn target '${s.target}'`);
          const extra = [`$N->p0 = (void *)${targetFn};`];
          if (s.after) extra.push(`ktvm_spawn_set_after($N, ${locals.token.get(s.after)});`);
          if (s.token) {
            const tokenVar = declareLocal("token", s.token, "NULL");
            extra.push(`${tokenVar} = ktvm_token_alloc(rt, $N->outs, ${s.outputs.length});`);
            extra.push(`$N->p2 = ${tokenVar};`);
          }
          emitNode("NK_SPAWN", s.inputs, s.outputs, extra);
          break;
        }
        case "exec": {
          const km = kernelMeta.get(s.target);
          if (!km) throw new Error(`Unknown exec target '${s.target}'`);
          emitNodeFrom(km.emitCall("sc"), s.inputs, s.outputs, []);
          break;
        }
        case "switch": {
          const bodies = s.arms.map((arm) => arm.body);
          if (s.defaultBody) bodies.push(s.defaultBody);
          const { cons, prod } = collectSwitchOuterIO(bodies[0], locals.chan);
          for (const name of prod) producedSet.add(name);

          // Capture ONLY channels, barriers, and tokens actually referenced in switch arms/defaultBody
          const used = { chan: new Set(), barrier: new Set(), token: new Set() };
          for (const armBody of bodies) {
            walkStmts(armBody, (st) => {
              forEachRef(st, (name) => used.chan.add(name));
              used.barrier.add(st.barrier);
              used.token.add(st.after);
            });
          }
          const capSlots = Object.keys(SLOT_KINDS).flatMap((kind) =>
            [...locals[kind].keys()].filter((name) => used[kind].has(name)).map((name) => ({ kind, name }))
          );

          const did = descSeq++;
          const armRows = s.arms.map((arm, a) => {
            const armFn = declareBlockFn("sw");
            compileBlockFn(armFn, arm.body, capSlots);
            const patVar = `KTVM_SW_PAT_${did}_${a}`;
            const pats = arm.patterns.map((p) => (p.kind === "tag" ? internTag(p.tag) : -1));
            dataDecls.push(`static const int32_t ${patVar}[] = { ${pats.join(", ")} };`);
            return `  { ${armFn}, ${patVar} }`;
          });
          if (armRows.length === 0) armRows.push("  { NULL, NULL }");
          let defFn = "NULL";
          if (s.defaultBody) {
            defFn = declareBlockFn("swd");
            compileBlockFn(defFn, s.defaultBody, capSlots);
          }
          const armsVar = `KTVM_SW_ARMS_${did}`;
          const capKindsVar = `KTVM_SW_CK_${did}`;
          const descVar = `KTVM_SW_DESC_${did}`;
          const capKinds = capSlots.map((slot) => SLOT_KINDS[slot.kind].code).join(", ") || "0";
          const testedMask = testedInputMask(s.arms) >>> 0;
          dataDecls.push(`static const KtvmSwitchArm ${armsVar}[] = ${formatRows(armRows)};`);
          dataDecls.push(`static const uint8_t ${capKindsVar}[] = { ${capKinds} };`);
          dataDecls.push(`static const KtvmSwitchDesc ${descVar} = { ${s.inputs.length}, ${s.arms.length}, ${testedMask}u, ${armsVar}, ${defFn}, ${capKindsVar} };`);

          emitNode("NK_SWITCH", [...cons], [...prod], [
            `$N->a0 = ${capSlots.length};`,
            `$N->p0 = (void *)&${descVar};`,
            `KtvmChan **insp = (KtvmChan **)ktvm_alloc_raw(rt, ${Math.max(1, s.inputs.length)} * sizeof(KtvmChan *));`,
            ...s.inputs.map((inp, j) => `insp[${j}] = ${chanVar(inp)};`),
            `$N->p1 = insp;`,
            `void **cap = (void **)ktvm_alloc_raw(rt, ${Math.max(1, capSlots.length)} * sizeof(void *));`,
            ...capSlots.map(({ kind, name }, j) => `cap[${j}] = (void *)${locals[kind].get(name)};`),
            `$N->p2 = cap;`,
            `ktvm_switch_pin_caps($N);`
          ]);
          break;
        }
        case "spec": {
          const did = descSeq++;
          const brFns = s.branches.map((br) => {
            const brFn = declareBlockFn("sp");
            compileBlockFn(brFn, br.body, chanSlots([...s.inputs, ...s.outputs]));
            return brFn;
          });
          const brArrVar = `KTVM_SP_BRS_${did}`;
          const descVar = `KTVM_SP_DESC_${did}`;
          dataDecls.push(`static const KtvmBlockFn ${brArrVar}[] = { ${brFns.join(", ") || "NULL"} };`);
          dataDecls.push(`static const KtvmSpecDesc ${descVar} = { ${s.inputs.length}, ${s.outputs.length}, ${brFns.length}, ${brArrVar} };`);

          emitNode("NK_SPEC", s.inputs, s.outputs, [
            `$N->p0 = (void *)&${descVar};`,
            `ktvm_spec_init_reps(rt, $N, ${s.inputs.length});`
          ]);
          break;
        }
        default:
          throw new Error(`Unsupported proc statement '${s.op}' in C backend`);
      }
      forEachWrite(s, (name) => producedSet.add(name));
    }

    funcDefs.push([
      `static void ${fnName}(KtvmRuntime *rt, KtvmScope *sc, void **env) {`,
      `  (void)rt; (void)sc; (void)env;`,
      ...decls,
      ...body,
      `}`
    ].join("\n"));
  }

  for (const p of mod.procs || []) {
    compileBlockFn(procFnName.get(p.name), p.body, chanSlots([...p.inputs, ...p.outputs].map((port) => port.name)));
  }

  // --- 6. Compile Kernel Direct-Goto State Machines ---
  for (const k of mod.kernels || []) {
    const { fn, index } = kernelMeta.get(k.name);
    const { inToIdx, outToIdx, regToIdx, stackToIdx, tempToIdx } = index;
    const { states, labelToId } = splitKernelStates(k);
    const gotoLabel = (label) => `goto L_${labelToId.get(label)};`;
    const bitsOf = (item) => `${parseInt(item.bits, 2) >>> 0}u`;

    const lines = [
      `static int ${fn}(KtvmRuntime *rt, KtvmNode *n) {`,
      `  KtvmKernelState *ks = (KtvmKernelState *)n->p1;`,
      `  switch (ks->pc) {`,
      ...states.map(({ id }) => `    case ${id}: goto L_${id};`),
      `    default: ${FAIL}`,
      `  }`
    ];

    function lowerSwitch(value, cases, onDefault) {
      lines.push(
        `  switch (${value}) {`,
        ...cases.map(([constant, target]) => `    case ${constant}: ${gotoLabel(target)}`),
        `    default: ${onDefault}`,
        `  }`
      );
    }

    /** Run a step of table `t.table` with `args`, and leave through the exit it takes. */
    function lowerTableStep(step, t, args, curStateId) {
      const { short, fail, ...exits } = t.exits;
      lines.push(
        `  int tres = ktvm_exec_${step}(rt, n, &${tables.varByName.get(t.table)}, ${args.join(", ")});`,
        `  if (tres == 1) { ks->pc = ${curStateId}; return STEP_NEED_PULL; }`,
        `  if (tres == 0) { ks->pc = ${curStateId}; return STEP_YIELDED; }`,
        `  if (tres == 2) ${gotoLabel(short)}`,
        `  if (tres == 4) ${fail ? gotoLabel(fail) : FAIL}`
      );
      // tres == 3 -> exit switch
      const cases = Object.entries(exits).map(([exit, target]) => [Number(exit), target]);
      if (cases.length === 1) lines.push(`  ${gotoLabel(cases[0][1])}`);
      else lowerSwitch("ks->last_exit", cases, FAIL);
    }

    function lowerTerminator({ id, term: t }) {
      const secondIdx = (indexes, names) => (names.length > 1 ? indexes.get(names[1]) : 0);
      switch (t.op) {
        case "goto":
          lines.push(`  ${gotoLabel(t.target)}`);
          break;
        case "retire":
          lines.push(`  return ktvm_k_retire(rt, n);`);
          break;
        case "fail":
          lines.push(`  ${FAIL}`);
          break;
        case "handoff": {
          const oldIns = t.inputs.map((v) => `n->ins[${inToIdx.get(v)}]`);
          const oldOuts = t.outputs.map((v) => `n->outs[${outToIdx.get(v)}]`);
          lines.push(
            `  { KtvmScope *sc = n->scope;`,
            `    KtvmChan *old_in[${Math.max(1, oldIns.length)}] = { ${oldIns.join(", ") || "NULL"} };`,
            `    KtvmChan *old_out[${Math.max(1, oldOuts.length)}] = { ${oldOuts.join(", ") || "NULL"} };`,
            `    ktvm_retire_node(rt, n);`
          );
          if (kernelMeta.has(t.target)) {
            lines.push(`    KtvmNode *nn = ${kernelMeta.get(t.target).emitCall("sc")};`);
          } else {
            const pFn = procFnName.get(t.target);
            if (!pFn) throw new Error(`Unknown handoff target '${t.target}'`);
            lines.push(`    KtvmNode *nn = ktvm_node_alloc(rt, sc, NK_SPAWN, ${oldIns.length}, ${oldOuts.length});`);
            lines.push(`    if (nn) nn->p0 = (void *)${pFn};`);
          }
          lines.push(
            `    if (nn) {`,
            ...oldIns.map((_, j) => `      ktvm_node_set_in(nn, ${j}, old_in[${j}]);`),
            ...oldOuts.map((_, j) => `      ktvm_node_set_out(nn, ${j}, old_out[${j}]);`),
            `    }`,
            `    return STEP_OK; }`
          );
          break;
        }
        case "switch_bits":
          lowerSwitch(
            `ks->temps[${tempToIdx.get(t.src)}]`,
            t.cases.map((c) => [bitsOf(c), c.target]),
            t.defaultTarget ? gotoLabel(t.defaultTarget) : FAIL
          );
          break;
        case "switch_reg":
          lowerSwitch(`ks->regs[${regToIdx.get(t.reg)}]`, t.cases.map((c) => [c.value | 0, c.target]), FAIL);
          break;
        case "table_step":
          lowerTableStep("chunk_table_step", t, [
            regToIdx.get(t.reg),
            inToIdx.get(t.inputs[0]),
            secondIdx(inToIdx, t.inputs),
            outToIdx.get(t.outputs[0]),
            secondIdx(outToIdx, t.outputs)
          ], id);
          break;
        case "stack_table_step":
          lowerTableStep("stack_table_step", t, [
            regToIdx.get(t.reg),
            inToIdx.get(t.input),
            stackToIdx.get(t.stack),
            outToIdx.get(t.output)
          ], id);
          break;
        case "fsm_table_step":
          lowerTableStep("fsm_table_step", t, [
            inToIdx.get(t.input),
            outToIdx.get(t.outputs[0]),
            secondIdx(outToIdx, t.outputs)
          ], id);
          break;
        default:
          throw new Error(`Unsupported kernel terminator '${t.op}' in C backend`);
      }
    }

    for (const st of states) {
      lines.push(`L_${st.id}: {`);

      /** Wait for `width` bits of `ch` in this state; at its end without them, run `onEnd`. */
      const waitForBits = (width, onEnd) => [
        `    if (ch->len < ${width}) {`,
        `      if (ch->status == CHAN_OPEN) { rt->need_pull = ch; ks->pc = ${st.id}; return STEP_NEED_PULL; }`,
        `      ${onEnd}`,
        `    }`
      ];
      const shiftBits = (s) => {
        lines.push(`  { KtvmChan *ch = n->ins[${inToIdx.get(s.src)}];`);
        if (s.width > 0) lines.push(...waitForBits(s.width, FAIL), `    ktvm_bd_shift_bits(ch, ${s.width});`);
      };
      const callResumable = (call) => {
        lines.push(
          `  { int dr = ${call};`,
          `    if (dr == 1) { ks->pc = ${st.id}; return STEP_NEED_PULL; }`,
          `    if (dr == 2) ${FAIL} }`
        );
      };
      const callChecked = (call) => lines.push(`  ${call};`, `  if (rt->error_code) return STEP_OK;`);

      for (const s of st.stmts) {
        const inIdx = inToIdx.get(s.src);
        const outIdx = outToIdx.get(s.dst);
        const stackRef = `ks->stacks[${stackToIdx.get(s.stack)}]`;
        switch (s.op) {
          case "peek_bits":
            lines.push(
              `  { KtvmChan *ch = n->ins[${inIdx}];`,
              `    if (ch->status == CHAN_FAILED) ${FAIL}`,
              ...waitForBits(s.offset + s.width, gotoLabel(s.onEof)),
              `    ks->temps[${tempToIdx.get(s.dst)}] = ktvm_bd_peek_bits_at(ch, ${s.offset}, ${s.width});`,
              `  }`
            );
            break;
          case "shift_bits":
            shiftBits(s);
            lines.push(`    ch->aligned = 0; }`);
            break;
          case "shift_tag":
            shiftBits(s);
            lines.push(`    ch->cons_schema = ${internSchemaExpr(s.nextSchema)}; ch->aligned = 1; }`);
            break;
          case "push_bits":
            callChecked(`ktvm_bd_push_bits(rt, n->outs[${outIdx}], ${bitsOf(s)}, ${s.width})`);
            break;
          case "unshift_bits":
            callChecked(`ktvm_kernel_unshift_bits(rt, n, ${outIdx}, ${bitsOf(s)}, ${s.width})`);
            break;
          case "set_reg":
            lines.push(`  ks->regs[${regToIdx.get(s.reg)}] = ${s.value | 0};`);
            break;
          case "stack_push":
            callChecked(`ktvm_bs_push(rt, ${stackRef}, ${bitsOf(s)}, ${s.width})`);
            break;
          case "stack_pop":
            lines.push(`  if (${stackRef}->len_bits < ${s.width}) ${gotoLabel(s.onEmpty)}`);
            lines.push(`  ks->temps[${tempToIdx.get(s.dst)}] = ktvm_bs_pop(${stackRef}, ${s.width});`);
            break;
          case "stack_clear":
            lines.push(`  ktvm_bs_clear(${stackRef});`);
            break;
          case "drain_guard":
            callResumable(`ktvm_k_drain_guard(rt, n, ${inIdx}, ${internSchemaExpr(s.schema)})`);
            break;
          case "dpda_copy":
            callResumable(`ktvm_k_dpda_copy(rt, n, ${inIdx}, ${outIdx}, ${internSchemaExpr(s.schema)})`);
            break;
          case "dpda_coerce": {
            const srcSid = internSchemaExpr(s.srcSchema);
            const dstSid = internSchemaExpr(s.dstSchema);
            callResumable(`ktvm_k_dpda_coerce(rt, n, ${inIdx}, ${outIdx}, ${srcSid}, ${dstSid})`);
            break;
          }
          case "splice":
            lines.push(`  ktvm_k_splice(rt, n, ${inIdx}, ${outIdx});`);
            break;
          case "close":
            lines.push(`  ktvm_k_close(rt, n, ${outIdx});`);
            break;
          case "yield":
            lines.push(
              `  if (n->outs[${outIdx}]->consumer && n->outs[${outIdx}]->len >= ${s.threshold | 0}) {`,
              `    ks->pc = ${st.nextId ?? st.id}; return STEP_YIELDED;`,
              `  }`
            );
            break;
          default:
            throw new Error(`Unsupported kernel stmt '${s.op}' in C backend`);
        }
      }

      if (st.nextId === null) lowerTerminator(st);
      else lines.push(`  goto L_${st.nextId};`);
      lines.push(`}`);
    }
    lines.push(`}`);
    funcDefs.push(lines.join("\n"));
  }

  // --- 7. Entry Bootstrap ---
  const bootstrapLines = procFnName.has(entryName)
    ? [
        `  void *env[2] = { root_in, root_out };`,
        `  ${procFnName.get(entryName)}(rt, root_sc, env);`
      ]
    : [
        `  KtvmNode *n = ${kernelMeta.get(entryName).emitCall("root_sc")};`,
        `  if (n) { ktvm_node_set_in(n, 0, root_in); ktvm_node_set_out(n, 0, root_out); }`
      ];
  const entryBody = [
    `void ktvm_start_entry(KtvmRuntime *rt, KtvmScope *root_sc, KtvmChan *root_in, KtvmChan *root_out) {`,
    ...bootstrapLines,
    `}`
  ].join("\n");

  const cSource = [
    "/* Generated by @fraczak/k kTVM C/LLVM backend */",
    getRuntimeHSource(),
    "/* === Forward Declarations === */",
    ...forwardDecls,
    "/* === Static Schema, Header, Table & Descriptor Data === */",
    ...dataDecls,
    "/* === Compiled Procs & Kernels === */",
    ...funcDefs,
    "/* === Entry Bootstrap === */",
    entryBody
  ].join("\n\n") + "\n";

  return {
    cSource,
    entry: entryName,
    inPlist,
    outPlist,
    inHeader,
    outHeader,
    stats: {
      schemaNodes: schemaNodes.length,
      tags: tagStrings.length,
      procs: (mod.procs || []).length,
      kernels: (mod.kernels || []).length,
      tables: (mod.tables || []).length,
      totalTableBytes: tables.totalBytes
    }
  };
}
