/**
 * UVM C11 / WebAssembly Code Generator (`uvm/codegen-c.mjs`).
 *
 * Lowers a planned UVM module (`analyzeSchemas` + `planProcs` + `mod.kernels` + `mod.tables`)
 * into a standalone C11 translation unit embedding `uvm_runtime.h`.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { unpackInt32Base64, cloneAst } from "../ktvm/ast.mjs";
import { compareLabels } from "../ktvm/schema.mjs";
import { validateModule } from "../ktvm/validator.mjs";
import { analyzeSchemas, encodePatternHeaderBits, encodeTagWireBits } from "./schema-analyze.mjs";
import { planProcs, getStmtInputUses, getStmtOutputs } from "./plan-procs.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let _runtimeHeaderCache = null;

export function getRuntimeHeader() {
  if (_runtimeHeaderCache === null) {
    _runtimeHeaderCache = fs.readFileSync(path.join(__dirname, "runtime", "uvm_runtime.h"), "utf8");
  }
  return _runtimeHeaderCache;
}

function sanitizeIdent(raw) {
  const s = String(raw || "").replace(/^[@$%&]/, "").replace(/[^A-Za-z0-9_]/g, "_");
  return /^[A-Za-z_]/.test(s) ? s : `u_${s}`;
}

export function formatByteArrayWithGuard(bytes, guardZeros = 16) {
  const total = (bytes ? bytes.length : 0) + guardZeros;
  const padded = new Uint8Array(Math.max(1, total));
  if (bytes && bytes.length > 0) padded.set(bytes, 0);
  const rows = [];
  for (let i = 0; i < padded.length; i += 24) {
    const slice = [];
    for (let j = i; j < Math.min(padded.length, i + 24); j++) {
      slice.push(`0x${padded[j].toString(16).padStart(2, "0")}`);
    }
    rows.push("  " + slice.join(", "));
  }
  return "{\n" + rows.join(",\n") + "\n}";
}

function packTableKind(k) {
  const s = typeof k === "string" ? k : (k?.ident ?? "NEED_MORE");
  if (s === "CONT") return 0;
  if (s === "EXIT") return 1;
  if (s === "NEED_MORE") return 2;
  return 3;
}

function reprEnumC(reprClass) {
  if (reprClass === "IMM") return "UREPR_IMM";
  if (reprClass === "PACKED") return "UREPR_PACKED";
  return "UREPR_STRUCT";
}

/**
 * Alpha-rename channels inside every `spec` branch so each speculative branch `b`
 * owns a disjoint contiguous range of frame slots `[slotLo .. slotHi)`.
 */
function alphaRenameProcSpecs(proc) {
  let seq = 0;
  const cs = proc.chanSchemas;

  function renameInStmtList(stmts, map) {
    const ren = (ch) => (map.has(ch) ? map.get(ch) : ch);
    return stmts.map((raw) => {
      const s = { ...raw };
      if (s._unusedOuts) s._unusedOuts = s._unusedOuts.map(ren);
      if (s._tmcSiblingInputs) s._tmcSiblingInputs = s._tmcSiblingInputs.map(ren);

      switch (s.op) {
        case "const_unit":
          s.dst = ren(s.dst);
          break;
        case "drain":
          s.src = ren(s.src);
          break;
        case "splice":
        case "coerce":
        case "wrap":
        case "match":
          s.src = ren(s.src);
          s.dst = ren(s.dst);
          break;
        case "wrap_mux":
        case "mux":
          s.fields = s.fields.map((f) => ({ ...f, name: ren(f.name) }));
          s.dst = ren(s.dst);
          break;
        case "match_demux":
        case "demux":
          s.src = ren(s.src);
          s.fields = s.fields.map((f) => ({ ...f, name: ren(f.name) }));
          break;
        case "tee":
          s.src = ren(s.src);
          s.dsts = s.dsts.map(ren);
          break;
        case "spawn":
        case "exec":
          s.inputs = s.inputs.map(ren);
          s.outputs = s.outputs.map(ren);
          if (s._tmcCons) {
            s._tmcCons = renameInStmtList([s._tmcCons], map)[0];
          }
          break;
        case "switch":
          s.inputs = s.inputs.map(ren);
          s._postPeekDrops = (s._postPeekDrops || []).map(ren);
          s._producedChans = (s._producedChans || []).map(ren);
          s.arms = s.arms.map((a) => ({
            ...a,
            _entryDrops: (a._entryDrops || []).map(ren),
            body: renameInStmtList(a.body, map)
          }));
          if (s.defaultBody) {
            s._defaultEntryDrops = (s._defaultEntryDrops || []).map(ren);
            s.defaultBody = renameInStmtList(s.defaultBody, map);
          }
          break;
        case "spec": {
          s.inputs = s.inputs.map(ren);
          s.outputs = s.outputs.map(ren);
          const spId = seq++;
          const saveVars = s.inputs.map((inp, j) => {
            const sv = `%sp_${spId}_save_${j}`;
            cs.set(sv, cs.get(inp));
            return sv;
          });
          s._saveVars = saveVars;
          s._specId = spId;
          s.branches = s.branches.map((br, bIdx) => {
            const brMap = new Map(map);
            const brInVars = s.inputs.map((inp, j) => {
              const iv = `%sp_${spId}_b${bIdx}_in_${j}`;
              cs.set(iv, cs.get(inp));
              brMap.set(raw.inputs[j], iv);
              return iv;
            });
            const brOutVars = s.outputs.map((out, l) => {
              const ov = `%sp_${spId}_b${bIdx}_out_${l}`;
              cs.set(ov, cs.get(out));
              brMap.set(raw.outputs[l], ov);
              return ov;
            });
            // Collect all channels defined inside `br.body`
            const collectDefs = (list) => {
              for (const st of list || []) {
                for (const o of getStmtOutputs(st)) {
                  if (!brMap.has(o)) {
                    const nv = `%sp_${spId}_b${bIdx}_loc_${seq++}`;
                    cs.set(nv, cs.get(o));
                    brMap.set(o, nv);
                  }
                }
                if (st.op === "switch") {
                  for (const a of st.arms) collectDefs(a.body);
                  if (st.defaultBody) collectDefs(st.defaultBody);
                } else if (st.op === "spec") {
                  for (const sub of st.branches) collectDefs(sub.body);
                }
              }
            };
            collectDefs(br.body);

            const renamedEntryDrops = (br._entryDrops || []).map((c) => (brMap.has(c) ? brMap.get(c) : c));
            const renamedBody = renameInStmtList(br.body, brMap);
            return {
              ...br,
              _inVars: brInVars,
              _outVars: brOutVars,
              _entryDrops: renamedEntryDrops,
              body: renamedBody
            };
          });
          break;
        }
      }
      return s;
    });
  }

  proc.body = renameInStmtList(proc.body, new Map());
}

/**
 * Assign contiguous integer slot IDs to all channels in `proc`, ensuring every
 * `spec` branch's private channels (`_inVars`, locals, `_outVars`) form a
 * contiguous range `[br._slotLo .. br._slotHi)`.
 */
function assignProcSlots(proc) {
  const slotOf = new Map();
  const slots = []; // chanName[]

  const allocSlot = (ch) => {
    if (ch && !slotOf.has(ch)) {
      slotOf.set(ch, slots.length);
      slots.push(ch);
    }
  };

  for (const inp of proc.inputs) allocSlot(inp.name);
  for (const out of proc.outputs) allocSlot(out.name);

  function walk(stmts) {
    for (const s of stmts || []) {
      if (s.op === "spec") {
        for (const u of s.inputs) allocSlot(u);
        for (const o of s.outputs) allocSlot(o);
        for (const sv of s._saveVars || []) allocSlot(sv);
        for (const br of s.branches) {
          const lo = slots.length;
          for (const iv of br._inVars) allocSlot(iv);
          for (const ov of br._outVars) allocSlot(ov);
          walk(br.body);
          br._slotLo = lo;
          br._slotHi = slots.length;
        }
        continue;
      }
      for (const u of getStmtInputUses(s)) allocSlot(u);
      for (const o of getStmtOutputs(s)) allocSlot(o);
      if (s.op === "switch") {
        for (const insp of s.inputs) allocSlot(insp);
        for (const a of s.arms) walk(a.body);
        if (s.defaultBody) walk(s.defaultBody);
      }
    }
  }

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
    optimize = true,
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
  const procPlan = planProcs(mod, schemaInfo, { providerProcs: providerSlots?.byProc.keys(), optimize });
  const { procs, procByName } = procPlan;

  for (const p of procs) {
    alphaRenameSpecBranchesSafe(p);
    assignProcSlots(p);
  }

  function alphaRenameSpecBranchesSafe(p) {
    alphaRenameProcSpecs(p);
  }

  // Helper: look up ordinal and target schema of `tag` on union schema `unionSid`
  const unionTagLookup = (unionSid, tagStr) => {
    const sn = schemaNodes[unionSid];
    if (!sn || sn.kind !== "union") {
      throw new Error(`UVM codegen: expected union schema at sid=${unionSid}`);
    }
    const tid = internTag(tagStr);
    for (const e of sn.edges) {
      if (e.tagId === tid) return e;
    }
    return null;
  };

  const dataDecls = [];
  const forwardDecls = [];
  const funcDefs = [];

  // --- 1. Emit Static Schema Graph, Tag Blobs, and Wire Headers ---
  const flatEdges = [];
  const schemaRows = [];
  for (const sn of schemaNodes) {
    const off = flatEdges.length;
    for (const e of sn.edges) {
      flatEdges.push(`  { ${e.tagId}, ${e.target} }`);
    }
    schemaRows.push(
      `  { ${sn.kind === "union" ? 1 : 0}, ${reprEnumC(sn.reprClass)}, ${sn.width}, ` +
      `${sn.needsSplit ? 1 : 0}, ${sn.isSelfBitChain ? 1 : 0}, ` +
      `0x${(sn.selfLoopMask & 0xff).toString(16)}u, 0x${(sn.unitExitMask & 0xff).toString(16)}u, 0, ` +
      `${sn.edges.length}, ${off}, ${sn.fixedBits} }`
    );
  }
  if (flatEdges.length === 0) flatEdges.push("  { 0, 0 }");

  dataDecls.push(`const USchemaEdge UVM_SCHEMA_EDGES[] = {\n${flatEdges.join(",\n")}\n};`);
  dataDecls.push(`const USchema UVM_SCHEMAS[] = {\n${schemaRows.join(",\n")}\n};`);
  dataDecls.push(`const int32_t UVM_NUM_SCHEMAS = ${schemaNodes.length};`);
  dataDecls.push(`const int32_t UVM_IN_SCHEMA_ID = ${schemaInfo.inSchemaId};`);
  dataDecls.push(`const int32_t UVM_OUT_SCHEMA_ID = ${schemaInfo.outSchemaId};`);

  const tagRows = [];
  for (let i = 0; i < tagStrings.length; i++) {
    const tw = encodeTagWireBits(tagStrings[i]);
    dataDecls.push(`static const uint8_t UVM_TAG_BYTES_${i}[] = ${formatByteArrayWithGuard(tw.bytes)};`);
    tagRows.push(`  { UVM_TAG_BYTES_${i}, ${tw.bitLen} }`);
  }
  if (tagRows.length === 0) {
    dataDecls.push(`static const uint8_t UVM_TAG_BYTES_0[] = ${formatByteArrayWithGuard(null)};`);
    tagRows.push("  { UVM_TAG_BYTES_0, 0 }");
  }
  dataDecls.push(`const UWireBlob UVM_TAG_WIRES[] = {\n${tagRows.join(",\n")}\n};`);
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
      dataDecls.push(`static const uint8_t ${inputName}[] = ${formatByteArrayWithGuard(input.bytes)};`);
      dataDecls.push(`static const uint8_t ${outputName}[] = ${formatByteArrayWithGuard(output.bytes)};`);
      providerHeaders.set(slot.index, { inputName, outputName, inBits: input.bitLen, outBits: output.bitLen });
    }
    const encoder = new TextEncoder();
    const manifestBytes = encoder.encode(JSON.stringify(providerSlots.manifest));
    const cSlots = providerSlots.manifest.slots.map(slot => {
      const inputKey = `UVM_PROVIDER_INPUT_KEY_${slot.index}`;
      const outputKey = `UVM_PROVIDER_OUTPUT_KEY_${slot.index}`;
      return {
        arrays: [
          `static const uint8_t ${inputKey}[] = ${formatByteArrayWithGuard(encoder.encode(slot.inputKey), 1)};`,
          `static const uint8_t ${outputKey}[] = ${formatByteArrayWithGuard(encoder.encode(slot.outputKey), 1)};`
        ],
        entry: `  { "${slot.hash}", (const char *)${inputKey}, (const char *)${outputKey} }`
      };
    });
    dataDecls.push([
      "#ifndef __wasm__",
      `static const uint8_t UVM_PROVIDER_MANIFEST[] = ${formatByteArrayWithGuard(manifestBytes, 1)};`,
      "const char *uvm_provider_manifest(void) { return (const char *)UVM_PROVIDER_MANIFEST; }",
      ...cSlots.flatMap(slot => slot.arrays),
      `static const UVMWireSlot UVM_PROVIDER_SLOTS[] = {\n${cSlots.map(slot => slot.entry).join(",\n")}\n};`,
      "const UVMWireSlot *uvm_wire_slots(uint32_t *count) {",
      "  if (count) *count = (uint32_t)(sizeof(UVM_PROVIDER_SLOTS) / sizeof(UVM_PROVIDER_SLOTS[0]));",
      "  return UVM_PROVIDER_SLOTS;",
      "}",
      "#endif"
    ].join("\n"));
  }

  function emitProviderDispatch(proc, slot, returnLabel, failLabel, lines, indent) {
    const binding = providerSlots?.byProc.get(proc.name);
    if (!binding) return;
    const header = providerHeaders.get(binding.index);
    const input = proc.inputs[0].name;
    const output = proc.outputs[0].name;
    lines.push(`${indent}{`);
    lines.push(
      `${indent}  int32_t provider_status = uvm_try_wire_provider(rt, ${binding.index}u, ${slot(input)}, ` +
      `${header.inputName}, ${header.inBits}u, ${proc.chanSchemas.get(input)}, ` +
      `${header.outputName}, ${header.outBits}u, ${proc.chanSchemas.get(output)}, &${slot(output)});`
    );
    lines.push(`${indent}  if (provider_status == UVM_PROVIDER_OK) goto ${returnLabel};`);
    lines.push(`${indent}  if (provider_status != UVM_PROVIDER_DECLINED) goto ${failLabel};`);
    lines.push(`${indent}}`);
  }

  // --- 2. Emit Static 16-Byte MWTR Lookup Tables ---
  const tableVarByName = new Map();
  let totalTableBytes = 0;
  for (let ti = 0; ti < (mod.tables || []).length; ti++) {
    const t = mod.tables[ti];
    const entries = t.entries || [];
    let numEntries = 0;
    if (t.packedBase64) {
      const words = unpackInt32Base64(t.packedBase64);
      const stride = t.props?.stride || 2;
      numEntries = Math.floor(words.length / stride);
    } else {
      for (const row of entries) if (row.index + 1 > numEntries) numEntries = row.index + 1;
    }

    const entryBuf = new Uint8Array(Math.max(1, numEntries) * 16);
    const dv = new DataView(entryBuf.buffer);
    if (t.packedBase64) {
      const words = unpackInt32Base64(t.packedBase64);
      const stride = t.props?.stride || 2;
      for (let i = 0; i < numEntries; i++) {
        const w0 = words[i * stride] | 0;
        const w1 = stride >= 2 ? (words[i * stride + 1] | 0) : 0;
        if (t.kind === "chunk_table") {
          dv.setUint8(i * 16 + 0, w0 & 3);
          dv.setUint8(i * 16 + 1, (w0 >>> 2) & 0x3f);
          dv.setUint8(i * 16 + 2, (w0 >>> 8) & 0xff);
          dv.setUint8(i * 16 + 3, (w0 >>> 16) & 0xff);
          dv.setUint8(i * 16 + 4, (w0 >>> 24) & 0xff);
          dv.setUint32(i * 16 + 8, w1 >>> 0, true);
        } else {
          dv.setUint8(i * 16 + 0, 2);
        }
      }
    } else {
      for (let i = 0; i < numEntries; i++) dv.setUint8(i * 16 + 0, 2);
      for (const row of entries) {
        const off = row.index * 16;
        const v = row.value;
        const kind = packTableKind(v.kind);
        dv.setUint8(off + 0, kind);
        if (t.kind === "chunk_table") {
          dv.setUint8(off + 1, (kind === 1 ? (v.exit ?? 0) : (v.next_q ?? 0)) & 0xff);
          const sh = v.shift || [];
          const el = v.emit_len || [];
          const ew = v.emit_word || [];
          dv.setUint8(off + 2, (sh[0] ?? 0) & 0xff);
          dv.setUint8(off + 3, (sh[1] ?? 0) & 0xff);
          dv.setUint8(off + 4, (el[0] ?? 0) & 0xff);
          dv.setUint8(off + 5, (el[1] ?? 0) & 0xff);
          dv.setUint32(off + 8, (ew[0] ?? 0) >>> 0, true);
          dv.setUint32(off + 12, (ew[1] ?? 0) >>> 0, true);
        } else if (t.kind === "stack_table") {
          dv.setUint8(off + 1, (kind === 1 ? (v.exit ?? 0) : (v.next_q ?? 0)) & 0xff);
          dv.setUint8(off + 2, (v.shift_stream ?? 0) & 0xff);
          dv.setUint8(off + 3, (v.pop_stack ?? 0) & 0xff);
          dv.setUint8(off + 4, (v.push_stack_len ?? 0) & 0xff);
          dv.setUint8(off + 5, (v.emit_len ?? 0) & 0xff);
          dv.setUint32(off + 8, (v.push_stack_word ?? 0) >>> 0, true);
          dv.setUint32(off + 12, (v.emit_word ?? 0) >>> 0, true);
        } else if (t.kind === "fsm_table") {
          dv.setUint8(off + 1, (v.exit ?? 0) & 0xff);
          const sh = v.shift || [];
          const el = v.emit_len || [];
          const ew = v.emit_word || [];
          dv.setUint8(off + 2, (sh[0] ?? 0) & 0xff);
          dv.setUint8(off + 4, (el[0] ?? 0) & 0xff);
          dv.setUint8(off + 5, (el[1] ?? 0) & 0xff);
          dv.setUint32(off + 8, (ew[0] ?? 0) >>> 0, true);
          dv.setUint32(off + 12, (ew[1] ?? 0) >>> 0, true);
        }
      }
    }

    const eVar = `UVM_TBL_DATA_${ti}`;
    const mVar = `UVM_TBL_META_${ti}`;
    tableVarByName.set(t.name, mVar);
    totalTableBytes += entryBuf.length;
    dataDecls.push(`static const uint8_t ${eVar}[] = ${formatByteArrayWithGuard(entryBuf, 0)};`);

    if (t.kind === "chunk_table") {
      const ins = t.props.inputs || [];
      const outs = t.props.outputs || [];
      const maskOf = (inp) => (inp && inp.compress && typeof inp.compress.mask === "number" ? (inp.compress.mask | 0) : -1);
      const modeOf = (o) => ((o?.mode?.ident ?? o?.mode ?? "push") === "unshift" ? 1 : 0);
      dataDecls.push(
        `static const UTableMeta ${mVar} = { 0, ${t.props.states ?? 1}, ${ins.length}, ${outs.length}, ` +
        `${ins[0]?.raw_bits ?? 0}, ${ins[0]?.eff_bits ?? ins[0]?.raw_bits ?? 0}, ${maskOf(ins[0])}, ` +
        `${ins[1]?.raw_bits ?? 0}, ${ins[1]?.eff_bits ?? ins[1]?.raw_bits ?? 0}, ${maskOf(ins[1])}, ` +
        `${modeOf(outs[0])}, ${modeOf(outs[1])}, 0, 0, ${numEntries}, ${eVar} };`
      );
    } else if (t.kind === "stack_table") {
      const wStream = t.props.stream_bits ?? 0;
      const wStack = t.props.stack_bits ?? 0;
      const encStr = t.props.stack_encoding?.ident ?? t.props.stack_encoding ?? "bits";
      const stEnc = encStr === "depth_only" ? 1 : 0;
      const stStride = stEnc === 1 ? (wStack + 1) : ((1 << (wStack + 1)) - 1);
      const outMode = (t.props.output_mode?.ident ?? t.props.output_mode ?? "push") === "unshift" ? 1 : 0;
      dataDecls.push(
        `static const UTableMeta ${mVar} = { 1, ${t.props.states ?? 1}, 1, 1, ` +
        `${wStream}, ${wStream}, ${stEnc}, 0, 0, -1, ${outMode}, 0, ${wStack}, ${stStride}, ${numEntries}, ${eVar} };`
      );
    } else if (t.kind === "fsm_table") {
      const wRaw = t.props.input_bits ?? 0;
      const nOut = (t.props.outputs || []).length || 1;
      dataDecls.push(
        `static const UTableMeta ${mVar} = { 2, 1, 1, ${nOut}, ` +
        `${wRaw}, ${wRaw}, -1, 0, 0, -1, 0, 0, 0, 0, ${numEntries}, ${eVar} };`
      );
    }
  }

  // --- 3. Forward Declarations for Procs, Kernels, and Trampoline ---
  const kernelMeta = new Map();
  for (let ki = 0; ki < (mod.kernels || []).length; ki++) {
    const k = mod.kernels[ki];
    const cName = `uvm_kern_${ki}_${sanitizeIdent(k.name).slice(0, 24)}`;
    const inSids = k.inputs.map((p) => internSchemaExpr(p.schema));
    const outSids = k.outputs.map((p) => internSchemaExpr(p.schema));
    kernelMeta.set(k.name, { k, cName, inSids, outSids });
    forwardDecls.push(`static int ${cName}(UVMRuntime *rt, const UVal *ins, UVal *outs);`);
  }

  const contProcs = procs.filter((p) => p.mode === "CONT_STACK");
  if (contProcs.length > 0) {
    forwardDecls.push(`static UVal uvm_eval_trampoline(UVMRuntime *rt, int32_t entry_pc, uint32_t init_slots, const UVal *init_args, int32_t num_args, int32_t out_slot);`);
  }

  for (const p of procs) {
    const paramList = ["UVMRuntime *rt", ...p.inputs.map((_, i) => `UVal a_${i}`)].join(", ");
    forwardDecls.push(`static UVal ${p.cName}(${paramList});`);
  }

  // --- 4. Emit Synchronous `@kernel` C Functions ---
  for (const [, km] of kernelMeta.entries()) {
    const { k, cName, inSids, outSids } = km;
    const inToIdx = new Map(k.inputs.map((p, i) => [p.name, i]));
    const outToIdx = new Map(k.outputs.map((p, i) => [p.name, i]));
    const regs = k.regs || [];
    const stacks = k.stacks || [];
    const regToIdx = new Map(regs.map((r, i) => [r.name, i]));
    const stackToIdx = new Map(stacks.map((s, i) => [s.name, i]));
    const tempToIdx = new Map();
    const activeInputs = new Set();
    for (const blk of k.blocks || []) {
      for (const s of blk.stmts) {
        if ((s.op === "peek_bits" || s.op === "stack_pop") && !tempToIdx.has(s.dst)) {
          tempToIdx.set(s.dst, tempToIdx.size);
        }
        if (
          s.op === "peek_bits" ||
          s.op === "shift_bits" ||
          s.op === "shift_tag" ||
          s.op === "dpda_copy" ||
          s.op === "dpda_coerce" ||
          s.op === "splice"
        ) {
          activeInputs.add(s.src);
        }
      }
      const term = blk.term;
      if (term) {
        if (term.op === "table_step" || term.op === "handoff") {
          for (const inp of term.inputs || []) activeInputs.add(inp);
        } else if (term.op === "stack_table_step" || term.op === "fsm_table_step") {
          if (term.input) activeInputs.add(term.input);
        }
      }
    }

    const orderedBlocks = [
      ...(k.blocks || []).filter((b) => b.label === "entry"),
      ...(k.blocks || []).filter((b) => b.label !== "entry")
    ];
    const blkId = new Map(orderedBlocks.map((b, idx) => [b.label, idx]));

    const lines = [];
    lines.push(`static int ${cName}(UVMRuntime *rt, const UVal *ins, UVal *outs) {`);
    lines.push(`  rt->stat_kernel_calls++;`);
    lines.push(`  UScratchMark kmark = uvm_scratch_mark(rt);`);
    lines.push(`  UKernIn kin[${Math.max(1, k.inputs.length)}];`);
    lines.push(`  UKernOut kout[${Math.max(1, k.outputs.length)}];`);
    for (let i = 0; i < k.inputs.length; i++) {
      if (activeInputs.has(k.inputs[i].name)) {
        lines.push(`  uvm_kin_init(rt, &kin[${i}], ins[${i}], ${inSids[i]});`);
      }
    }
    for (let j = 0; j < k.outputs.length; j++) {
      lines.push(`  uvm_kout_init(&kout[${j}]);`);
    }
    for (let r = 0; r < regs.length; r++) {
      lines.push(`  int32_t kreg_${r} = ${regs[r].init | 0};`);
    }
    for (let s = 0; s < stacks.length; s++) {
      lines.push(`  UKernStack kstk_${s}; uvm_kstack_init(&kstk_${s});`);
    }
    for (let t = 0; t < tempToIdx.size; t++) {
      lines.push(`  uint32_t ktmp_${t} = 0u;`);
    }
    lines.push(`  int32_t last_exit = 0; (void)last_exit;`);

    const emitTableDispatch = (exits) => {
      const shortId = blkId.get(exits.short);
      const failLbl = exits.fail !== undefined ? `KL_${blkId.get(exits.fail)}` : "KL_fail";
      lines.push(`  if (tres == 2) goto KL_${shortId};`);
      lines.push(`  if (tres == 4) goto ${failLbl};`);
      const exitKeys = Object.keys(exits).filter((ek) => ek !== "short" && ek !== "fail");
      if (exitKeys.length === 1) {
        lines.push(`  goto KL_${blkId.get(exits[exitKeys[0]])};`);
      } else {
        lines.push(`  switch (last_exit) {`);
        for (const ek of exitKeys) {
          lines.push(`    case ${Number(ek)}: goto KL_${blkId.get(exits[ek])};`);
        }
        lines.push(`    default: goto KL_fail;`);
        lines.push(`  }`);
      }
    };

    for (let bi = 0; bi < orderedBlocks.length; bi++) {
      const blk = orderedBlocks[bi];
      lines.push(`KL_${bi}: {`);
      for (const s of blk.stmts) {
        switch (s.op) {
          case "peek_bits": {
            const ii = inToIdx.get(s.src);
            const ti = tempToIdx.get(s.dst);
            const need = s.offset + s.width;
            const eofId = blkId.get(s.onEof);
            lines.push(`  if (kin[${ii}].end - kin[${ii}].pos < ${need}u) goto KL_${eofId};`);
            lines.push(`  ktmp_${ti} = uvm_peek_u32(kin[${ii}].bytes, kin[${ii}].pos + ${s.offset}u, ${s.width}u);`);
            break;
          }
          case "shift_bits":
          case "shift_tag": {
            const ii = inToIdx.get(s.src);
            if (s.width > 0) {
              lines.push(`  if (kin[${ii}].end - kin[${ii}].pos < ${s.width}u) goto KL_fail;`);
              lines.push(`  kin[${ii}].pos += ${s.width}u;`);
            }
            break;
          }
          case "push_bits": {
            const oi = outToIdx.get(s.dst);
            const val = parseInt(s.bits, 2) >>> 0;
            lines.push(`  uvm_kout_push_bits(rt, &kout[${oi}], ${val}u, ${s.width}u);`);
            break;
          }
          case "unshift_bits": {
            const oi = outToIdx.get(s.dst);
            const val = parseInt(s.bits, 2) >>> 0;
            lines.push(`  uvm_kout_unshift_bits(rt, &kout[${oi}], ${val}u, ${s.width}u);`);
            break;
          }
          case "set_reg": {
            const ri = regToIdx.get(s.reg);
            lines.push(`  kreg_${ri} = ${s.value | 0};`);
            break;
          }
          case "stack_push": {
            const si = stackToIdx.get(s.stack);
            const val = parseInt(s.bits, 2) >>> 0;
            lines.push(`  uvm_kstack_push(rt, &kstk_${si}, ${val}u, ${s.width}u);`);
            break;
          }
          case "stack_pop": {
            const si = stackToIdx.get(s.stack);
            const ti = tempToIdx.get(s.dst);
            const empId = blkId.get(s.onEmpty);
            lines.push(`  if (kstk_${si}.len_bits < ${s.width}u) goto KL_${empId};`);
            lines.push(`  ktmp_${ti} = uvm_kstack_pop(&kstk_${si}, ${s.width}u);`);
            break;
          }
          case "stack_clear": {
            const si = stackToIdx.get(s.stack);
            lines.push(`  kstk_${si}.len_bits = 0u;`);
            break;
          }
          case "drain_guard": {
            if (!activeInputs.has(s.src)) break;
            const ii = inToIdx.get(s.src);
            const sid = internSchemaExpr(s.schema);
            const fb = schemaNodes[sid].fixedBits;
            if (fb === 0) {
              lines.push(`  if (kin[${ii}].pos != kin[${ii}].end) goto KL_fail;`);
            } else {
              lines.push(`  kin[${ii}].pos = kin[${ii}].end;`);
            }
            break;
          }
          case "dpda_copy": {
            const ii = inToIdx.get(s.src);
            const oi = outToIdx.get(s.dst);
            const sid = internSchemaExpr(s.schema);
            lines.push(`  { uint32_t ep = uvm_scan_payload(rt, kin[${ii}].bytes, kin[${ii}].pos, kin[${ii}].end, ${sid}, 0);`);
            lines.push(`    if (ep == UINT32_MAX || ep > kin[${ii}].end) goto KL_fail;`);
            lines.push(`    if (!kout[${oi}].has_push) { uvm_bw_init(rt, &kout[${oi}].push_bw, 128u); kout[${oi}].has_push = 1; }`);
            lines.push(`    uvm_bw_copy_bits(rt, &kout[${oi}].push_bw, kin[${ii}].bytes, kin[${ii}].pos, ep);`);
            lines.push(`    kin[${ii}].pos = ep; }`);
            break;
          }
          case "dpda_coerce": {
            const ii = inToIdx.get(s.src);
            const oi = outToIdx.get(s.dst);
            const sSid = internSchemaExpr(s.srcSchema);
            const dSid = internSchemaExpr(s.dstSchema);
            lines.push(`  { uint32_t ep = uvm_scan_payload(rt, kin[${ii}].bytes, kin[${ii}].pos, kin[${ii}].end, ${sSid}, 0);`);
            lines.push(`    if (ep == UINT32_MAX || ep > kin[${ii}].end) goto KL_fail;`);
            lines.push(`    UVal sv = uvm_raw_bits_to_val(rt, kin[${ii}].bytes, kin[${ii}].pos, ep, ${sSid});`);
            lines.push(`    kin[${ii}].pos = ep;`);
            lines.push(`    UVal cv = uvm_coerce(rt, sv, ${sSid}, ${dSid});`);
            lines.push(`    if (!cv) goto KL_fail;`);
            lines.push(`    if (!kout[${oi}].has_push) { uvm_bw_init(rt, &kout[${oi}].push_bw, 128u); kout[${oi}].has_push = 1; }`);
            lines.push(`    uvm_emit_val_to_bw(rt, &kout[${oi}].push_bw, cv, ${dSid}, 1); }`);
            break;
          }
          case "splice": {
            const ii = inToIdx.get(s.src);
            const oi = outToIdx.get(s.dst);
            lines.push(`  uvm_kout_finalize(rt, &kout[${oi}], &kin[${ii}], ${outSids[oi]});`);
            break;
          }
          case "close": {
            const oi = outToIdx.get(s.dst);
            lines.push(`  uvm_kout_finalize(rt, &kout[${oi}], NULL, ${outSids[oi]});`);
            break;
          }
          case "yield":
            // Synchronous kernel runs without yielding!
            break;
          default:
            throw new Error(`UVM kernel codegen: unsupported op '${s.op}'`);
        }
      }

      const term = blk.term;
      switch (term.op) {
        case "goto":
          lines.push(`  goto KL_${blkId.get(term.target)};`);
          break;
        case "retire":
          lines.push(`  goto KL_retire;`);
          break;
        case "fail":
          lines.push(`  goto KL_fail;`);
          break;
        case "switch_bits": {
          const ti = tempToIdx.get(term.src);
          lines.push(`  switch (ktmp_${ti}) {`);
          for (const c of term.cases) {
            lines.push(`    case ${parseInt(c.bits, 2) >>> 0}u: goto KL_${blkId.get(c.target)};`);
          }
          if (term.defaultTarget) lines.push(`    default: goto KL_${blkId.get(term.defaultTarget)};`);
          else lines.push(`    default: goto KL_fail;`);
          lines.push(`  }`);
          break;
        }
        case "switch_reg": {
          const ri = regToIdx.get(term.reg);
          lines.push(`  switch (kreg_${ri}) {`);
          for (const c of term.cases) {
            lines.push(`    case ${c.value | 0}: goto KL_${blkId.get(c.target)};`);
          }
          lines.push(`    default: goto KL_fail;`);
          lines.push(`  }`);
          break;
        }
        case "table_step": {
          const mVar = tableVarByName.get(term.table);
          const ri = regToIdx.get(term.reg);
          const in0 = inToIdx.get(term.inputs[0]);
          const in1 = term.inputs.length > 1 ? `&kin[${inToIdx.get(term.inputs[1])}]` : "NULL";
          const out0 = term.outputs.length > 0 ? `&kout[${outToIdx.get(term.outputs[0])}]` : "NULL";
          const out1 = term.outputs.length > 1 ? `&kout[${outToIdx.get(term.outputs[1])}]` : "NULL";
          const qPtr = ri !== undefined ? `&kreg_${ri}` : "NULL";
          lines.push(`  { int tres = uvm_exec_chunk_table(rt, &${mVar}, ${qPtr}, &kin[${in0}], ${in1}, ${out0}, ${out1}, &last_exit);`);
          emitTableDispatch(term.exits);
          lines.push(`  }`);
          break;
        }
        case "stack_table_step": {
          const mVar = tableVarByName.get(term.table);
          const ri = regToIdx.get(term.reg);
          const in0 = inToIdx.get(term.input);
          const si = stackToIdx.get(term.stack);
          const out0 = outToIdx.get(term.output);
          const qPtr = ri !== undefined ? `&kreg_${ri}` : "NULL";
          lines.push(`  { int tres = uvm_exec_stack_table(rt, &${mVar}, ${qPtr}, &kin[${in0}], &kstk_${si}, &kout[${out0}], &last_exit);`);
          emitTableDispatch(term.exits);
          lines.push(`  }`);
          break;
        }
        case "fsm_table_step": {
          const mVar = tableVarByName.get(term.table);
          const in0 = inToIdx.get(term.input);
          const out0 = term.outputs.length > 0 ? `&kout[${outToIdx.get(term.outputs[0])}]` : "NULL";
          const out1 = term.outputs.length > 1 ? `&kout[${outToIdx.get(term.outputs[1])}]` : "NULL";
          lines.push(`  { int tres = uvm_exec_fsm_table(rt, &${mVar}, &kin[${in0}], ${out0}, ${out1}, &last_exit);`);
          emitTableDispatch(term.exits);
          lines.push(`  }`);
          break;
        }
        case "handoff": {
          const inIdxList = term.inputs.map((v) => inToIdx.get(v));
          const outIdxList = term.outputs.map((v) => outToIdx.get(v));
          lines.push(`  {`);
          if (kernelMeta.has(term.target)) {
            const tkm = kernelMeta.get(term.target);
            lines.push(`    UVal hins[${Math.max(1, inIdxList.length)}];`);
            lines.push(`    UVal houts[${Math.max(1, outIdxList.length)}];`);
            for (let j = 0; j < inIdxList.length; j++) {
              lines.push(`    hins[${j}] = uvm_kslice_remaining(rt, &kin[${inIdxList[j]}], ${tkm.inSids[j]});`);
            }
            for (let i = 0; i < k.inputs.length; i++) lines.push(`    uval_drop(rt, ins[${i}]);`);
            lines.push(`    if (!${tkm.cName}(rt, hins, houts)) {`);
            for (let j = 0; j < k.outputs.length; j++) lines.push(`      if (kout[${j}].closed) uval_drop(rt, kout[${j}].final_val);`);
            lines.push(`      uvm_scratch_restore(rt, kmark);`);
            lines.push(`      return 0;`);
            lines.push(`    }`);
            for (let j = 0; j < outIdxList.length; j++) {
              const oi = outIdxList[j];
              lines.push(`    uvm_kout_handoff_adopt(rt, &kout[${oi}], houts[${j}], ${outSids[oi]});`);
            }
          } else {
            const tp = procByName.get(term.target);
            if (!tp) throw new Error(`UVM handoff: unknown target '${term.target}'`);
            const hArgs = [];
            for (let j = 0; j < inIdxList.length; j++) {
              const hv = `harg_${j}`;
              lines.push(`    UVal ${hv} = uvm_kslice_remaining(rt, &kin[${inIdxList[j]}], ${tp.inputs[j]._sid});`);
              hArgs.push(hv);
            }
            for (let i = 0; i < k.inputs.length; i++) lines.push(`    uval_drop(rt, ins[${i}]);`);
            lines.push(`    UVal hres = ${tp.cName}(rt${hArgs.length ? ", " + hArgs.join(", ") : ""});`);
            lines.push(`    if (!hres) {`);
            for (let j = 0; j < k.outputs.length; j++) lines.push(`      if (kout[${j}].closed) uval_drop(rt, kout[${j}].final_val);`);
            lines.push(`      uvm_scratch_restore(rt, kmark);`);
            lines.push(`      return 0;`);
            lines.push(`    }`);
            const oi0 = outIdxList[0];
            lines.push(`    uvm_kout_handoff_adopt(rt, &kout[${oi0}], hres, ${outSids[oi0]});`);
          }
          for (let j = 0; j < k.outputs.length; j++) {
            lines.push(`    if (!kout[${j}].closed) uvm_kout_finalize(rt, &kout[${j}], NULL, ${outSids[j]});`);
            lines.push(`    outs[${j}] = kout[${j}].final_val;`);
          }
          lines.push(`    uvm_scratch_restore(rt, kmark);`);
          lines.push(`    return 1;`);
          lines.push(`  }`);
          break;
        }
        default:
          throw new Error(`UVM kernel codegen: unsupported terminator '${term.op}'`);
      }
      lines.push(`}`);
    }

    lines.push(`KL_retire:`);
    for (let j = 0; j < k.outputs.length; j++) {
      lines.push(`  if (!kout[${j}].closed) uvm_kout_finalize(rt, &kout[${j}], NULL, ${outSids[j]});`);
      lines.push(`  outs[${j}] = kout[${j}].final_val;`);
    }
    for (let i = 0; i < k.inputs.length; i++) {
      lines.push(`  uval_drop(rt, ins[${i}]);`);
    }
    lines.push(`  uvm_scratch_restore(rt, kmark);`);
    lines.push(`  return 1;`);

    lines.push(`KL_fail:`);
    for (let j = 0; j < k.outputs.length; j++) {
      lines.push(`  if (kout[${j}].closed) uval_drop(rt, kout[${j}].final_val);`);
    }
    for (let i = 0; i < k.inputs.length; i++) {
      lines.push(`  uval_drop(rt, ins[${i}]);`);
    }
    lines.push(`  uvm_scratch_restore(rt, kmark);`);
    lines.push(`  return 0;`);
    lines.push(`}`);
    funcDefs.push(lines.join("\n"));
  }

  // --- 5. Shared Statement Emitter for Both Direct Procs and CONT_STACK Trampoline ---
  let labelSeq = 0;

  /**
   * Emits C lines for a statement list inside `proc`.
   * `ctx` provides:
   *   - `isCont`: boolean (`true` inside `uvm_eval_trampoline`)
   *   - `slot(ch)`: C lvalue expression (`v_3` or `fp[3]`)
   *   - `failTarget`: C label string to `goto` on failure
   *   - `allocResumePc()` -> integer PC ID (only when `isCont === true`)
   */
  function emitStmtBlock(proc, stmts, ctx, lines, indent = "  ") {
    const cs = proc.chanSchemas;
    const slot = ctx.slot;

    const readUse = (ch, mode) => {
      const sid = cs.get(ch);
      const isImm = schemaNodes[sid].reprClass === "IMM";
      if (mode === "move") {
        return `uvm_move(&${slot(ch)})`;
      }
      return isImm ? slot(ch) : `uval_dup(${slot(ch)})`;
    };

    const emitDropCh = (ch) => {
      const sid = cs.get(ch);
      if (schemaNodes[sid].reprClass === "IMM") {
        lines.push(`${indent}${slot(ch)} = 0ULL;`);
      } else {
        lines.push(`${indent}uvm_drop_slot(rt, &${slot(ch)});`);
      }
    };

    const emitUnusedDrops = (s) => {
      for (const uo of s._unusedOuts || []) emitDropCh(uo);
    };

    for (const s of stmts) {
      if (!ctx.isCont && s._elidedByTmc) continue;

      switch (s.op) {
        case "const_unit":
          lines.push(`${indent}${slot(s.dst)} = UVAL_UNIT;`);
          emitUnusedDrops(s);
          break;

        case "drain": {
          if (s._useModes[0] === "move") {
            emitDropCh(s.src);
          }
          break;
        }

        case "splice": {
          const valExpr = readUse(s.src, s._useModes[0]);
          lines.push(`${indent}${slot(s.dst)} = ${valExpr};`);
          emitUnusedDrops(s);
          break;
        }

        case "coerce": {
          const valExpr = readUse(s.src, s._useModes[0]);
          lines.push(`${indent}${slot(s.dst)} = uvm_coerce(rt, ${valExpr}, ${s._srcSid}, ${s._dstSid});`);
          lines.push(`${indent}if (!${slot(s.dst)}) goto ${ctx.failTarget};`);
          emitUnusedDrops(s);
          break;
        }

        case "wrap": {
          const dstSid = cs.get(s.dst);
          const edge = unionTagLookup(dstSid, s.tag);
          if (!edge) {
            if (s._useModes[0] === "move") emitDropCh(s.src);
            lines.push(`${indent}goto ${ctx.failTarget};`);
            break;
          }
          const valExpr = readUse(s.src, s._useModes[0]);
          lines.push(`${indent}${slot(s.dst)} = uvm_wrap(rt, ${valExpr}, ${dstSid}, ${edge.ordinal}u);`);
          emitUnusedDrops(s);
          break;
        }

        case "wrap_mux": {
          const uSid = s._unionSid;
          const edge = unionTagLookup(uSid, s.tag);
          const n = s.fields.length;
          const tmp = `wm_${labelSeq++}`;
          lines.push(`${indent}{ UVal ${tmp}[${n}];`);
          for (let i = 0; i < n; i++) {
            lines.push(`${indent}  ${tmp}[${i}] = ${readUse(s.fields[i].name, s._useModes[i])};`);
          }
          lines.push(`${indent}  ${slot(s.dst)} = uvm_wrap_mux(rt, ${edge.ordinal}u, ${n}u, ${tmp}); }`);
          emitUnusedDrops(s);
          break;
        }

        case "match": {
          const srcSid = cs.get(s.src);
          const dstSid = cs.get(s.dst);
          const edge = unionTagLookup(srcSid, s.tag);
          if (!edge) {
            if (s._useModes[0] === "move") emitDropCh(s.src);
            lines.push(`${indent}goto ${ctx.failTarget};`);
            break;
          }
          const valExpr = readUse(s.src, s._useModes[0]);
          lines.push(`${indent}${slot(s.dst)} = uvm_match(rt, ${valExpr}, ${srcSid}, ${edge.ordinal}u, ${dstSid});`);
          lines.push(`${indent}if (!${slot(s.dst)}) goto ${ctx.failTarget};`);
          emitUnusedDrops(s);
          break;
        }

        case "match_demux": {
          const edge = unionTagLookup(s._unionSid, s.tag);
          if (!edge) {
            if (s._useModes[0] === "move") emitDropCh(s.src);
            lines.push(`${indent}goto ${ctx.failTarget};`);
            break;
          }
          const n = s.fields.length;
          const tmp = `md_${labelSeq++}`;
          const valExpr = readUse(s.src, s._useModes[0]);
          lines.push(`${indent}{ UVal ${tmp}[${n}];`);
          lines.push(`${indent}  if (!uvm_match_demux(rt, ${valExpr}, ${s._unionSid}, ${edge.ordinal}u, ${s._prodSid}, ${n}u, ${tmp})) goto ${ctx.failTarget};`);
          for (let i = 0; i < n; i++) {
            lines.push(`${indent}  ${slot(s.fields[i].name)} = ${tmp}[${i}];`);
          }
          lines.push(`${indent}}`);
          emitUnusedDrops(s);
          break;
        }

        case "mux": {
          const pSid = cs.get(s.dst);
          const sorted = [...s.fields].map((f, idx) => ({ f, mode: s._useModes[idx] }))
            .sort((a, b) => compareLabels(a.f.label, b.f.label));
          const n = sorted.length;
          if (n === 0) {
            lines.push(`${indent}${slot(s.dst)} = UVAL_UNIT;`);
          } else {
            const tmp = `mx_${labelSeq++}`;
            lines.push(`${indent}{ UVal ${tmp}[${n}];`);
            for (let i = 0; i < n; i++) {
              lines.push(`${indent}  ${tmp}[${i}] = ${readUse(sorted[i].f.name, sorted[i].mode)};`);
            }
            lines.push(`${indent}  ${slot(s.dst)} = uvm_mux(rt, ${pSid}, ${n}u, ${tmp}); }`);
          }
          emitUnusedDrops(s);
          break;
        }

        case "demux": {
          const pSid = cs.get(s.src);
          const sorted = [...s.fields].sort((a, b) => compareLabels(a.label, b.label));
          const n = sorted.length;
          const valExpr = readUse(s.src, s._useModes[0]);
          if (n === 0) {
            lines.push(`${indent}uval_drop(rt, ${valExpr});`);
          } else {
            const tmp = `dm_${labelSeq++}`;
            lines.push(`${indent}{ UVal ${tmp}[${n}];`);
            lines.push(`${indent}  uvm_demux(rt, ${valExpr}, ${pSid}, ${n}u, ${tmp});`);
            for (let i = 0; i < n; i++) {
              lines.push(`${indent}  ${slot(sorted[i].name)} = ${tmp}[${i}];`);
            }
            lines.push(`${indent}}`);
          }
          emitUnusedDrops(s);
          break;
        }

        case "tee": {
          const k = s.dsts.length;
          const srcSid = cs.get(s.src);
          const isImm = schemaNodes[srcSid].reprClass === "IMM";
          const tv = `tv_${labelSeq++}`;
          lines.push(`${indent}{ UVal ${tv} = ${readUse(s.src, s._useModes[0])};`);
          if (k === 0) {
            if (!isImm) lines.push(`${indent}  uval_drop(rt, ${tv});`);
          } else {
            for (let j = 0; j < k - 1; j++) {
              lines.push(`${indent}  ${slot(s.dsts[j])} = ${isImm ? tv : `uval_dup(${tv})`};`);
            }
            lines.push(`${indent}  ${slot(s.dsts[k - 1])} = ${tv};`);
          }
          lines.push(`${indent}}`);
          emitUnusedDrops(s);
          break;
        }

        case "exec": {
          const km = kernelMeta.get(s.target);
          if (!km) throw new Error(`UVM codegen: unknown kernel '${s.target}'`);
          const ni = s.inputs.length;
          const no = s.outputs.length;
          const id = labelSeq++;
          lines.push(`${indent}{ UVal ki_${id}[${Math.max(1, ni)}]; UVal ko_${id}[${Math.max(1, no)}];`);
          for (let i = 0; i < ni; i++) {
            lines.push(`${indent}  ki_${id}[${i}] = ${readUse(s.inputs[i], s._useModes[i])};`);
          }
          lines.push(`${indent}  if (!${km.cName}(rt, ki_${id}, ko_${id})) goto ${ctx.failTarget};`);
          for (let j = 0; j < no; j++) {
            lines.push(`${indent}  ${slot(s.outputs[j])} = ko_${id}[${j}];`);
          }
          lines.push(`${indent}}`);
          emitUnusedDrops(s);
          break;
        }

        case "spawn": {
          // 1. Direct Self-Tail Loop (`SELF_TAIL`)
          if (!ctx.isCont && s._selfMode === "TAIL") {
            const ni = s.inputs.length;
            const id = labelSeq++;
            lines.push(`${indent}{`);
            for (let i = 0; i < ni; i++) {
              lines.push(`${indent}  UVal nxt_${id}_${i} = ${readUse(s.inputs[i], s._useModes[i])};`);
            }
            for (let i = 0; i < ni; i++) {
              lines.push(`${indent}  ${slot(proc.inputs[i].name)} = nxt_${id}_${i};`);
            }
            lines.push(`${indent}  goto L_tail_loop;`);
            lines.push(`${indent}}`);
            break;
          }

          // 2. Tail-Modulo-Constructor Loop (`SELF_TMC`)
          if (!ctx.isCont && s._selfMode === "TMC") {
            const cons = s._tmcCons;
            const holeIdx = s._tmcHoleIdx;
            const sibIns = s._tmcSiblingInputs || [];
            const sibModes = s._tmcSiblingModes || [];
            const ni = s.inputs.length;
            const id = labelSeq++;

            lines.push(`${indent}{`);
            for (let j = 0; j < sibIns.length; j++) {
              lines.push(`${indent}  UVal sib_${id}_${j} = ${readUse(sibIns[j], sibModes[j])};`);
            }
            for (let i = 0; i < ni; i++) {
              lines.push(`${indent}  UVal nxt_${id}_${i} = ${readUse(s.inputs[i], s._useModes[i])};`);
            }

            let arity = 1;
            let tagExpr = "UOBJ_TUPLE";
            if (cons.op === "wrap_mux") {
              arity = cons.fields.length;
              const edge = unionTagLookup(cons._unionSid, cons.tag);
              tagExpr = `${edge.ordinal}u | UOBJ_FUSED_FLAG`;
            } else if (cons.op === "mux") {
              arity = cons.fields.length;
              tagExpr = "UOBJ_TUPLE";
            } else if (cons.op === "wrap") {
              arity = 1;
              const edge = unionTagLookup(cs.get(cons.dst), cons.tag);
              tagExpr = `${edge.ordinal}u`;
            }

            lines.push(`${indent}  UHeapNode *tn_${id} = (UHeapNode *)uvm_obj_alloc(rt, sizeof(UHeapNode) + ${arity}u * sizeof(UVal), (uint16_t)(${tagExpr}));`);
            lines.push(`${indent}  tn_${id}->arity = ${arity}u; rt->stat_heap_allocs++;`);
            let sibCursor = 0;
            for (let fi = 0; fi < arity; fi++) {
              if (fi === holeIdx) {
                lines.push(`${indent}  tn_${id}->fields[${fi}] = 0ULL;`);
              } else {
                lines.push(`${indent}  tn_${id}->fields[${fi}] = sib_${id}_${sibCursor++};`);
              }
            }
            lines.push(`${indent}  *tmc_hole = (UVal)(uintptr_t)tn_${id};`);
            lines.push(`${indent}  tmc_hole = &tn_${id}->fields[${holeIdx}];`);
            for (let i = 0; i < ni; i++) {
              lines.push(`${indent}  ${slot(proc.inputs[i].name)} = nxt_${id}_${i};`);
            }
            lines.push(`${indent}  goto L_tail_loop;`);
            lines.push(`${indent}}`);
            break;
          }

          const callee = procByName.get(s.target);
          if (!callee) throw new Error(`UVM codegen: unknown spawn target '${s.target}'`);

          // 3. `CONT_STACK -> CONT_STACK` heap continuation frame push!
          if (ctx.isCont && callee.mode === "CONT_STACK") {
            const ni = s.inputs.length;
            const id = labelSeq++;
            const resumePc = ctx.allocResumePc();
            const outSlot = (s._unusedOuts || []).includes(s.outputs[0]) ? -1 : proc.slotOf.get(s.outputs[0]);
            lines.push(`${indent}{`);
            for (let i = 0; i < ni; i++) {
              lines.push(`${indent}  UVal ca_${id}_${i} = ${readUse(s.inputs[i], s._useModes[i])};`);
            }
            lines.push(`${indent}  uvm_push_cont(rt, ${resumePc}, base, ${outSlot});`);
            lines.push(`${indent}  uint32_t nbase_${id} = rt->val_top;`);
            lines.push(`${indent}  uvm_ensure_val_stack(rt, nbase_${id} + ${callee.slots.length}u);`);
            lines.push(`${indent}  rt->val_top = nbase_${id} + ${callee.slots.length}u;`);
            lines.push(`${indent}  memset(rt->val_stack + nbase_${id}, 0, ${callee.slots.length}u * sizeof(UVal));`);
            for (let i = 0; i < ni; i++) {
              lines.push(`${indent}  rt->val_stack[nbase_${id} + ${i}u] = ca_${id}_${i};`);
            }
            lines.push(`${indent}  base = nbase_${id}; fp = rt->val_stack + base;`);
            lines.push(`${indent}  pc = ${callee._entryPc}; goto L_dispatch;`);
            lines.push(`${indent}}`);
            lines.push(`${indent}L_pc_${resumePc}:;`);
            lines.push(`${indent}fp = rt->val_stack + base;`);
            break;
          }

          // 4. Direct C call to `ACYCLIC`, `SELF_TAIL`, `SELF_TMC`, or external `CONT_STACK` wrapper
          const ni = s.inputs.length;
          const id = labelSeq++;
          lines.push(`${indent}{`);
          const argNames = [];
          for (let i = 0; i < ni; i++) {
            const an = `ca_${id}_${i}`;
            lines.push(`${indent}  UVal ${an} = ${readUse(s.inputs[i], s._useModes[i])};`);
            argNames.push(an);
          }
          const callExpr = `${callee.cName}(rt${argNames.length ? ", " + argNames.join(", ") : ""})`;
          if (ctx.isCont) {
            lines.push(`${indent}  UVal cres_${id} = ${callExpr};`);
            lines.push(`${indent}  fp = rt->val_stack + base;`);
            lines.push(`${indent}  if (!cres_${id}) goto ${ctx.failTarget};`);
            lines.push(`${indent}  ${slot(s.outputs[0])} = cres_${id};`);
          } else {
            lines.push(`${indent}  ${slot(s.outputs[0])} = ${callExpr};`);
            lines.push(`${indent}  if (!${slot(s.outputs[0])}) goto ${ctx.failTarget};`);
          }
          lines.push(`${indent}}`);
          emitUnusedDrops(s);
          break;
        }

        case "switch": {
          const K = s.inputs.length;
          const id = labelSeq++;
          const tested = new Array(K).fill(false);
          for (const arm of s.arms) {
            for (let j = 0; j < arm.patterns.length; j++) {
              if (arm.patterns[j].kind === "tag") tested[j] = true;
            }
          }
          for (let j = 0; j < K; j++) {
            if (tested[j]) {
              const sid = cs.get(s.inputs[j]);
              lines.push(`${indent}uint32_t sw_${id}_${j} = uvm_peek_tag_ord(rt, ${slot(s.inputs[j])}, ${sid});`);
            }
          }
          for (const dc of s._postPeekDrops || []) emitDropCh(dc);

          if (K === 1 && tested[0]) {
            const uSid = cs.get(s.inputs[0]);
            const seenOrds = new Set();
            lines.push(`${indent}switch (sw_${id}_0) {`);
            for (const arm of s.arms) {
              const pat = arm.patterns[0];
              if (pat.kind !== "tag") continue;
              const edge = unionTagLookup(uSid, pat.tag);
              if (!edge || seenOrds.has(edge.ordinal)) continue;
              seenOrds.add(edge.ordinal);
              lines.push(`${indent}  case ${edge.ordinal}u: {`);
              for (const dc of arm._entryDrops || []) {
                const dsid = cs.get(dc);
                if (schemaNodes[dsid].reprClass === "IMM") lines.push(`${indent}    ${slot(dc)} = 0ULL;`);
                else lines.push(`${indent}    uvm_drop_slot(rt, &${slot(dc)});`);
              }
              emitStmtBlock(proc, arm.body, ctx, lines, indent + "    ");
              lines.push(`${indent}    break;`);
              lines.push(`${indent}  }`);
            }
            lines.push(`${indent}  default: {`);
            if (s.defaultBody) {
              for (const dc of s._defaultEntryDrops || []) {
                const dsid = cs.get(dc);
                if (schemaNodes[dsid].reprClass === "IMM") lines.push(`${indent}    ${slot(dc)} = 0ULL;`);
                else lines.push(`${indent}    uvm_drop_slot(rt, &${slot(dc)});`);
              }
              emitStmtBlock(proc, s.defaultBody, ctx, lines, indent + "    ");
              lines.push(`${indent}    break;`);
            } else {
              lines.push(`${indent}    goto ${ctx.failTarget};`);
            }
            lines.push(`${indent}  }`);
            lines.push(`${indent}}`);
          } else {
            // Multi-column switch -> `if / else if / else`
            let firstCond = true;
            let unconditionalMatched = false;
            for (const arm of s.arms) {
              if (unconditionalMatched) break;
              const conds = [];
              let impossible = false;
              for (let j = 0; j < K; j++) {
                const pat = arm.patterns[j];
                if (pat.kind === "tag") {
                  const edge = unionTagLookup(cs.get(s.inputs[j]), pat.tag);
                  if (!edge) { impossible = true; break; }
                  conds.push(`sw_${id}_${j} == ${edge.ordinal}u`);
                }
              }
              if (impossible) continue;
              if (conds.length === 0) {
                lines.push(`${indent}${firstCond ? "{" : "else {"}`);
                unconditionalMatched = true;
              } else {
                lines.push(`${indent}${firstCond ? "if" : "else if"} (${conds.join(" && ")}) {`);
              }
              firstCond = false;
              for (const dc of arm._entryDrops || []) {
                const dsid = cs.get(dc);
                if (schemaNodes[dsid].reprClass === "IMM") lines.push(`${indent}  ${slot(dc)} = 0ULL;`);
                else lines.push(`${indent}  uvm_drop_slot(rt, &${slot(dc)});`);
              }
              emitStmtBlock(proc, arm.body, ctx, lines, indent + "  ");
              lines.push(`${indent}}`);
            }
            if (!unconditionalMatched) {
              lines.push(`${indent}${firstCond ? "{" : "else {"}`);
              if (s.defaultBody) {
                for (const dc of s._defaultEntryDrops || []) {
                  const dsid = cs.get(dc);
                  if (schemaNodes[dsid].reprClass === "IMM") lines.push(`${indent}  ${slot(dc)} = 0ULL;`);
                  else lines.push(`${indent}  uvm_drop_slot(rt, &${slot(dc)});`);
                }
                emitStmtBlock(proc, s.defaultBody, ctx, lines, indent + "  ");
              } else {
                lines.push(`${indent}  goto ${ctx.failTarget};`);
              }
              lines.push(`${indent}}`);
            }
          }
          emitUnusedDrops(s);
          break;
        }

        case "spec": {
          const B = s.branches.length;
          const id = labelSeq++;
          if (B === 0) {
            for (let j = 0; j < s.inputs.length; j++) {
              if (s._useModes[j] === "move") emitDropCh(s.inputs[j]);
            }
            lines.push(`${indent}goto ${ctx.failTarget};`);
            break;
          }

          // Save owned inputs into `s._saveVars`
          for (let j = 0; j < s.inputs.length; j++) {
            lines.push(`${indent}${slot(s._saveVars[j])} = ${readUse(s.inputs[j], s._useModes[j])};`);
          }

          const doneLbl = `L_spec_done_${id}`;

          if (ctx.isCont) {
            // Trampoline-managed speculative rollback (`USpecFrame` on `rt->spec_stack`)
            for (let b = 0; b < B; b++) {
              const br = s.branches[b];
              const isLast = b === B - 1;
              const nextPc = isLast ? -1 : ctx.allocResumePc();

              for (let j = 0; j < s.inputs.length; j++) {
                const sv = s._saveVars[j];
                const iv = br._inVars[j];
                const isImm = schemaNodes[cs.get(sv)].reprClass === "IMM";
                if (isLast) {
                  lines.push(`${indent}${slot(iv)} = uvm_move(&${slot(sv)});`);
                } else {
                  lines.push(`${indent}${slot(iv)} = ${isImm ? slot(sv) : `uval_dup(${slot(sv)})`};`);
                }
              }
              if (!isLast) {
                lines.push(`${indent}uvm_push_spec(rt, ${nextPc}, rt->cont_top, rt->val_top, base, ${br._slotLo}, ${br._slotHi});`);
              }
              for (const dc of br._entryDrops || []) emitDropCh(dc);
              emitStmtBlock(proc, br.body, ctx, lines, indent);
              if (!isLast) {
                lines.push(`${indent}rt->spec_top--;`);
                for (let j = 0; j < s.inputs.length; j++) emitDropCh(s._saveVars[j]);
              }
              for (let l = 0; l < s.outputs.length; l++) {
                lines.push(`${indent}${slot(s.outputs[l])} = uvm_move(&${slot(br._outVars[l])});`);
              }
              // Drop any stray unmoved slots in `[br._slotLo .. br._slotHi)`
              for (let sl = br._slotLo; sl < br._slotHi; sl++) {
                const chName = proc.slots[sl];
                if (schemaNodes[cs.get(chName)].reprClass !== "IMM") {
                  lines.push(`${indent}uvm_drop_slot(rt, &fp[${sl}]);`);
                } else {
                  lines.push(`${indent}fp[${sl}] = 0ULL;`);
                }
              }
              lines.push(`${indent}goto ${doneLbl};`);

              if (!isLast) {
                lines.push(`${indent}L_pc_${nextPc}:;`);
                lines.push(`${indent}fp = rt->val_stack + base;`);
              }
            }
            lines.push(`${indent}${doneLbl}:;`);
          } else {
            // Direct C function speculative rollback
            for (let b = 0; b < B; b++) {
              const br = s.branches[b];
              const isLast = b === B - 1;
              const brFailLbl = `L_spec_fail_${id}_${b}`;

              for (let j = 0; j < s.inputs.length; j++) {
                const sv = s._saveVars[j];
                const iv = br._inVars[j];
                const isImm = schemaNodes[cs.get(sv)].reprClass === "IMM";
                if (isLast) {
                  lines.push(`${indent}${slot(iv)} = uvm_move(&${slot(sv)});`);
                } else {
                  lines.push(`${indent}${slot(iv)} = ${isImm ? slot(sv) : `uval_dup(${slot(sv)})`};`);
                }
              }
              for (const dc of br._entryDrops || []) emitDropCh(dc);
              emitStmtBlock(proc, br.body, { ...ctx, failTarget: brFailLbl }, lines, indent);
              if (!isLast) {
                for (let j = 0; j < s.inputs.length; j++) emitDropCh(s._saveVars[j]);
              }
              for (let l = 0; l < s.outputs.length; l++) {
                lines.push(`${indent}${slot(s.outputs[l])} = uvm_move(&${slot(br._outVars[l])});`);
              }
              for (let sl = br._slotLo; sl < br._slotHi; sl++) {
                const chName = proc.slots[sl];
                if (schemaNodes[cs.get(chName)].reprClass !== "IMM") {
                  lines.push(`${indent}uvm_drop_slot(rt, &v_${sl});`);
                } else {
                  lines.push(`${indent}v_${sl} = 0ULL;`);
                }
              }
              lines.push(`${indent}goto ${doneLbl};`);

              lines.push(`${indent}${brFailLbl}:;`);
              for (let sl = br._slotLo; sl < br._slotHi; sl++) {
                const chName = proc.slots[sl];
                if (schemaNodes[cs.get(chName)].reprClass !== "IMM") {
                  lines.push(`${indent}uvm_drop_slot(rt, &v_${sl});`);
                } else {
                  lines.push(`${indent}v_${sl} = 0ULL;`);
                }
              }
              if (isLast) {
                lines.push(`${indent}goto ${ctx.failTarget};`);
              } else if (hosted) {
                lines.push(`${indent}if (rt->provider_fault) goto ${ctx.failTarget};`);
              }
            }
            lines.push(`${indent}${doneLbl}:;`);
          }
          emitUnusedDrops(s);
          break;
        }

        default:
          throw new Error(`UVM proc codegen: unsupported op '${s.op}'`);
      }
    }
  }

  // --- 6. Emit `CONT_STACK` Trampoline (if any CONT_STACK procs exist) ---
  if (contProcs.length > 0) {
    let pcCounter = 0;
    for (const p of contProcs) {
      p._entryPc = pcCounter++;
    }

    const tLines = [];
    tLines.push(`static UVal uvm_eval_trampoline(UVMRuntime *rt, int32_t entry_pc, uint32_t init_slots, const UVal *init_args, int32_t num_args, int32_t init_out_slot) {`);
    tLines.push(`  (void)init_out_slot;`);
    tLines.push(`  uint32_t entry_val_top = rt->val_top;`);
    tLines.push(`  uint32_t entry_cont_depth = rt->cont_top;`);
    tLines.push(`  uint32_t entry_spec_depth = rt->spec_top;`);
    tLines.push(`  uint32_t base = entry_val_top;`);
    tLines.push(`  uvm_ensure_val_stack(rt, base + init_slots);`);
    tLines.push(`  rt->val_top = base + init_slots;`);
    tLines.push(`  memset(rt->val_stack + base, 0, init_slots * sizeof(UVal));`);
    tLines.push(`  for (int32_t i = 0; i < num_args; i++) rt->val_stack[base + (uint32_t)i] = init_args[i];`);
    tLines.push(`  UVal *fp = rt->val_stack + base;`);
    tLines.push(`  int32_t pc = entry_pc;`);
    tLines.push(`L_dispatch:`);
    tLines.push(`  switch (pc) {`);

    const bodyLines = [];
    for (const p of contProcs) {
      const outSlot = p.slotOf.get(p.outputs[0].name);
      bodyLines.push(`  L_pc_${p._entryPc}: {`);
      bodyLines.push(`    fp = rt->val_stack + base;`);
      const returnLabel = `L_provider_ret_${p.id}`;
      emitProviderDispatch(p, ch => `fp[${p.slotOf.get(ch)}]`, returnLabel, "L_tramp_fail", bodyLines, "    ");
      for (const dc of p.entryDrops) {
        const sl = p.slotOf.get(dc);
        if (schemaNodes[p.chanSchemas.get(dc)].reprClass === "IMM") bodyLines.push(`    fp[${sl}] = 0ULL;`);
        else bodyLines.push(`    uvm_drop_slot(rt, &fp[${sl}]);`);
      }

      emitStmtBlock(p, p.body, {
        isCont: true,
        slot: (ch) => `fp[${p.slotOf.get(ch)}]`,
        failTarget: "L_tramp_fail",
        allocResumePc: () => pcCounter++
      }, bodyLines, "    ");

      if (providerSlots?.byProc.has(p.name)) bodyLines.push(`    ${returnLabel}:;`);
      bodyLines.push(`    UVal pres = uvm_move(&fp[${outSlot}]);`);
      for (let sl = 0; sl < p.slots.length; sl++) {
        const chName = p.slots[sl];
        if (schemaNodes[p.chanSchemas.get(chName)].reprClass !== "IMM") {
          bodyLines.push(`    if (fp[${sl}]) uval_drop(rt, fp[${sl}]);`);
        }
      }
      bodyLines.push(`    rt->val_top = base;`);
      bodyLines.push(`    if (rt->cont_top == entry_cont_depth) return pres;`);
      bodyLines.push(`    UContFrame cf = rt->cont_stack[--rt->cont_top];`);
      bodyLines.push(`    base = (uint32_t)cf.caller_base;`);
      bodyLines.push(`    fp = rt->val_stack + base;`);
      bodyLines.push(`    if (cf.out_slot >= 0) fp[cf.out_slot] = pres; else uval_drop(rt, pres);`);
      bodyLines.push(`    pc = cf.resume_pc;`);
      bodyLines.push(`    goto L_dispatch;`);
      bodyLines.push(`  }`);
    }

    for (let k = 0; k < pcCounter; k++) {
      tLines.push(`    case ${k}: goto L_pc_${k};`);
    }
    tLines.push(`    default: goto L_tramp_fail;`);
    tLines.push(`  }`);
    tLines.push(...bodyLines);

    tLines.push(`L_tramp_fail:`);
    const canResumeSpec = hosted ? "!rt->provider_fault && " : "";
    tLines.push(`  if (${canResumeSpec}rt->spec_top > entry_spec_depth) {`);
    tLines.push(`    USpecFrame sf = rt->spec_stack[--rt->spec_top];`);
    tLines.push(`    for (uint32_t k = sf.val_top; k < rt->val_top; k++) uvm_drop_slot(rt, &rt->val_stack[k]);`);
    tLines.push(`    for (int32_t s = sf.slot_lo; s < sf.slot_hi; s++) uvm_drop_slot(rt, &rt->val_stack[sf.frame_base + (uint32_t)s]);`);
    tLines.push(`    rt->cont_top = sf.cont_depth;`);
    tLines.push(`    rt->val_top = sf.val_top;`);
    tLines.push(`    base = sf.frame_base;`);
    tLines.push(`    fp = rt->val_stack + base;`);
    tLines.push(`    pc = sf.fail_pc;`);
    tLines.push(`    goto L_dispatch;`);
    tLines.push(`  }`);
    tLines.push(`  for (uint32_t k = entry_val_top; k < rt->val_top; k++) uvm_drop_slot(rt, &rt->val_stack[k]);`);
    tLines.push(`  rt->val_top = entry_val_top;`);
    tLines.push(`  rt->cont_top = entry_cont_depth;`);
    if (hosted) tLines.push(`  rt->spec_top = entry_spec_depth;`);
    tLines.push(`  return UVAL_FAIL;`);
    tLines.push(`}`);

    funcDefs.push(tLines.join("\n"));
  }

  // --- 7. Emit C Functions for All Procs (`ACYCLIC`, `SELF_TAIL`, `SELF_TMC`, and `CONT_STACK` wrappers) ---
  for (const p of procs) {
    const paramList = ["UVMRuntime *rt", ...p.inputs.map((_, i) => `UVal a_${i}`)].join(", ");
    const pLines = [];
    pLines.push(`static UVal ${p.cName}(${paramList}) {`);

    if (p.mode === "CONT_STACK") {
      const ni = p.inputs.length;
      if (ni > 0) {
        pLines.push(`  UVal init_args[${ni}] = { ${p.inputs.map((_, i) => `a_${i}`).join(", ")} };`);
        pLines.push(`  return uvm_eval_trampoline(rt, ${p._entryPc}, ${p.slots.length}u, init_args, ${ni}, ${p.slotOf.get(p.outputs[0].name)});`);
      } else {
        pLines.push(`  return uvm_eval_trampoline(rt, ${p._entryPc}, ${p.slots.length}u, NULL, 0, ${p.slotOf.get(p.outputs[0].name)});`);
      }
      pLines.push(`}`);
      funcDefs.push(pLines.join("\n"));
      continue;
    }

    // Declare local `UVal v_0 = 0ULL, ...`
    for (let sl = 0; sl < p.slots.length; sl++) {
      if (sl < p.inputs.length) {
        pLines.push(`  UVal v_${sl} = a_${sl};`);
      } else {
        pLines.push(`  UVal v_${sl} = 0ULL;`);
      }
    }

    const isLoop = p.mode === "SELF_TAIL" || p.mode === "SELF_TMC";
    const isTmc = p.mode === "SELF_TMC";
    if (isTmc) {
      pLines.push(`  UVal tmc_root = 0ULL;`);
      pLines.push(`  UVal *tmc_hole = &tmc_root;`);
    }
    if (isLoop) {
      pLines.push(`L_tail_loop:;`);
    }

    emitProviderDispatch(p, ch => `v_${p.slotOf.get(ch)}`, "L_provider_return", "L_proc_fail", pLines, "  ");
    for (const dc of p.entryDrops) {
      const sl = p.slotOf.get(dc);
      if (schemaNodes[p.chanSchemas.get(dc)].reprClass === "IMM") {
        pLines.push(`  v_${sl} = 0ULL;`);
      } else {
        pLines.push(`  uvm_drop_slot(rt, &v_${sl});`);
      }
    }

    emitStmtBlock(p, p.body, {
      isCont: false,
      slot: (ch) => `v_${p.slotOf.get(ch)}`,
      failTarget: "L_proc_fail"
    }, pLines, "  ");

    const outSlot = p.slotOf.get(p.outputs[0].name);
    if (providerSlots?.byProc.has(p.name)) pLines.push("L_provider_return:;");
    pLines.push(`  UVal ret_val = uvm_move(&v_${outSlot});`);
    for (let sl = 0; sl < p.slots.length; sl++) {
      const chName = p.slots[sl];
      if (schemaNodes[p.chanSchemas.get(chName)].reprClass !== "IMM") {
        pLines.push(`  if (v_${sl}) uval_drop(rt, v_${sl});`);
      }
    }
    if (isTmc) {
      pLines.push(`  *tmc_hole = ret_val;`);
      pLines.push(`  return tmc_root;`);
    } else {
      pLines.push(`  return ret_val;`);
    }

    pLines.push(`L_proc_fail:;`);
    for (let sl = 0; sl < p.slots.length; sl++) {
      const chName = p.slots[sl];
      if (schemaNodes[p.chanSchemas.get(chName)].reprClass !== "IMM") {
        pLines.push(`  if (v_${sl}) uval_drop(rt, v_${sl});`);
      }
    }
    if (isTmc) {
      pLines.push(`  if (tmc_root) uval_drop(rt, tmc_root);`);
    }
    pLines.push(`  return UVAL_FAIL;`);
    pLines.push(`}`);

    funcDefs.push(pLines.join("\n"));
  }

  // --- 8. Emit `uvm_eval_entry` ---
  let entryBody;
  if (procByName.has(procPlan.entryName)) {
    const ep = procByName.get(procPlan.entryName);
    entryBody =
      `static UVal uvm_eval_entry(UVMRuntime *rt, UVal root_in) {\n` +
      `  return ${ep.cName}(rt, root_in);\n` +
      `}`;
  } else {
    const km = kernelMeta.get(schemaInfo.entryName);
    entryBody =
      `static UVal uvm_eval_entry(UVMRuntime *rt, UVal root_in) {\n` +
      `  UVal ins[1] = { root_in };\n` +
      `  UVal outs[1] = { UVAL_FAIL };\n` +
      `  if (!${km.cName}(rt, ins, outs)) return UVAL_FAIL;\n` +
      `  return outs[0];\n` +
      `}`;
  }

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
      totalTableBytes,
      modes: procs.reduce((acc, p) => {
        acc[p.mode] = (acc[p.mode] || 0) + 1;
        return acc;
      }, {})
    }
  };
}
