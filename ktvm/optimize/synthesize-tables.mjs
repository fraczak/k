/**
 * Bit-Chunk / Virtual-Stack / FSM Table Synthesizer with SWAR Don't-Care Bit
 * Compression, Howard MWTR L1 Budget Allocation, and Bisimulation Verification.
 *
 * Implements DOCS/KTVM_SPEC.md §6 & §11.1 Milestone 3:
 *   - Synthesizes `chunk_table` (1-2 streaming ports + optional `reg`),
 *     `stack_table` (1 streaming port + 1 local LIFO `BitStack` + optional `reg`),
 *     and `fsm_table` (acyclic multi-step 1-stream kernels) directly by
 *     symbolically simulating each kernel's exact reference CFG (`slow_step`)!
 *   - Automatically discovers per-token don't-care bit masks (SWAR compression)
 *     when subset of bits suffices for all continuing transitions.
 *   - Evaluates worst-case throughput `rho*` via Howard's policy-improvement
 *     MWTR algorithm (`mwtr.mjs`) and selects the highest-throughput table set
 *     fitting inside `budgetBytes` (default 64 KB L1-resident).
 *   - Gracefully skips wide-alphabet kernels (`tagWidth > 4`, e.g. `ascii[]` in
 *     `djson.k`), keeping them as clean un-chunked `kernel` CFGs.
 */

import { cloneAst } from "../ast.mjs";
import {
  TABLE_STEP_OPS,
  compressBitsWithMask,
  decodeStackCode,
  simulateKernelReferenceCFG
} from "../kernel-sim.mjs";
import { choiceWidth } from "../../codecs/runtime/prefix-codec.mjs";
import {
  DEFAULT_L1_BUDGET_BYTES,
  allocateTableBudgets,
  budgetClassForBytes,
  computeMWTR
} from "./mwtr.mjs";

export { compressBitsWithMask, simulateKernelReferenceCFG };

function popcount(x) {
  let c = 0;
  let v = x >>> 0;
  while (v) {
    v &= v - 1;
    c++;
  }
  return c;
}

function sanitize(raw) {
  const s = String(raw || "").replace(/^[@$%&]/, "").replace(/[^A-Za-z0-9_]/g, "_");
  return /^[A-Za-z_]/.test(s) ? s : `t_${s}`;
}

/**
 * Repeat a per-token `unitMask` (width `w`) across `numTokens` tokens to form a
 * full `W_raw = w * numTokens` bitmask.
 */
function repeatUnitMask(unitMask, w, numTokens) {
  let full = 0;
  for (let t = 0; t < numTokens; t++) {
    full = (full << w) | (unitMask & ((1 << w) - 1));
  }
  return full >>> 0;
}

/**
 * Test if a per-token bitmask `unitMask` (strict subset of `(1 << w) - 1`) produces
 * 100% identical CFG behavior across all VALID tag ordinals `0 .. tagCounts[p]-1`
 * on port `portIdx` (invalid out-of-range ordinals like `0b11` on 3-tag `$bits` are
 * handled soundly via conservative `NEED_MORE` fallback during compressed synthesis!).
 */
function findMinimalUnitMask({ cfg, numStates, portWidths, tagCounts, portIdx }) {
  const w = portWidths[portIdx];
  const fullMask = (1 << w) - 1;
  if (w <= 1) return fullMask;

  // Test on a 1-token or 2-token probe so multi-token-per-step kernels (e.g. `half_max_tally`
  // which inspects 2 tokens per step!) also reveal exact don't-care bits!
  const probeTokens = (numStates * portWidths.reduce((a, x) => a * (1 << (2 * x)), 1) <= 512) ? 2 : 1;
  const probeWidths = portWidths.map((pw) => pw * probeTokens);
  const validTokCounts = tagCounts.map((c, i) => Math.min(c, 1 << portWidths[i]));

  // Build list of valid probe values per port (all combinations of valid tag ordinals!)
  const validProbesPerPort = portWidths.map((pw, p) => {
    const vals = [];
    const nTags = validTokCounts[p];
    const leading = probeTokens === 1 ? 1 : nTags;
    for (let t0 = 0; t0 < leading; t0++) {
      for (let t1 = 0; t1 < nTags; t1++) vals.push((t0 << pw) | t1);
    }
    return vals;
  });

  const totalCombos = numStates * validProbesPerPort.reduce((a, vs) => a * vs.length, 1);
  if (totalCombos > 1024) return fullMask;

  const refBehavior = Array.from({ length: numStates }, () => []); // per state: [probe values, signature]
  forEachWindow(numStates, validProbesPerPort, (startQ, inputBits) => {
    const sim = simulateKernelReferenceCFG({ ...cfg, startQ, inputBits, inputWidths: probeWidths });
    const sig = `${sim.kind}|${sim.nextQ}|${sim.exitId ?? ""}|${sim.shifts.join(",")}|${sim.emitWords.join(",")}|${sim.emitLens.join(",")}`;
    refBehavior[startQ].push([inputBits.slice(), sig]);
  });

  let curMask = fullMask;
  for (let b = 0; b < w; b++) {
    const cand = curMask & ~(1 << b);
    if (cand === 0) continue;
    const probeCandMask = repeatUnitMask(cand, w, probeTokens);
    const identical = refBehavior.every((probes) => {
      const groups = new Map();
      return probes.every(([values, sig]) => {
        const toks = values.slice();
        toks[portIdx] = compressBitsWithMask(toks[portIdx], probeWidths[portIdx], probeCandMask);
        const key = toks.join(",");
        if (!groups.has(key)) groups.set(key, sig);
        return groups.get(key) === sig;
      });
    });
    if (identical) curMask = cand;
  }

  return curMask;
}

/**
 * Visit every start state combined with every choice of one value per port. The
 * visited `bits` array is reused between calls.
 */
function forEachWindow(numStates, valuesPerPort, visit) {
  const bits = new Array(valuesPerPort.length);
  const walk = (q, port) => {
    if (port === valuesPerPort.length) {
      visit(q, bits);
      return;
    }
    for (const value of valuesPerPort[port]) {
      bits[port] = value;
      walk(q, port + 1);
    }
  };
  for (let q = 0; q < numStates; q++) walk(q, 0);
}

/**
 * Table entry for one simulated window. `payload` lists the columns of this table
 * kind that `CONT` and `EXIT` rows carry.
 */
function tableEntry(index, sim, payload) {
  const kind = { ident: sim.kind };
  if (sim.kind === "CONT") return { index, value: { kind, next_q: sim.nextQ, ...payload(sim) } };
  if (sim.kind === "EXIT") return { index, value: { kind, exit: sim.exitId, ...payload(sim) } };
  return { index, value: { kind } };
}

const chunkPayload = (sim) => ({ shift: sim.shifts, emit_word: sim.emitWords, emit_len: sim.emitLens });

const stackPayload = (sim) => ({
  shift_stream: sim.shifts[0],
  pop_stack: sim.popStack,
  push_stack_word: sim.pushStackWord,
  push_stack_len: sim.pushStackLen,
  emit_word: sim.emitWords[0],
  emit_len: sim.emitLens[0]
});

const maxEmitLen = (max, sim) =>
  sim.kind === "CONT" || sim.kind === "EXIT" ? Math.max(max, ...sim.emitLens) : max;

/**
 * Synthesize static bit-chunk, virtual-stack, and FSM transition tables for
 * eligible kernels in a `mono` kTVM module under a global Howard MWTR byte budget.
 */
export function synthesizeTables(
  mod,
  {
    budgetBytes = DEFAULT_L1_BUDGET_BYTES,
    maxEntriesPerTable = 4096,
    maxTagWidth = 4
  } = {}
) {
  if (mod.layer !== "mono") {
    throw new Error("synthesizeTables requires a concrete 'mono' kTVM module");
  }

  const outMod = cloneAst(mod);
  const existingTableNames = new Set((outMod.tables || []).map((t) => t.name));

  // Keep `_optMeta` references from the original `mod` (structuredClone preserves plain objects)
  const frontiers = [];
  const kernelReports = [];

  for (const kernel of outMod.kernels || []) {
    const meta = kernel._optMeta;
    if (!meta) continue;
    // Skip if kernel already dispatches a table
    if (kernel.blocks.some((b) => TABLE_STEP_OPS.has(b.term.op))) continue;

    const blockMap = new Map(kernel.blocks.map((b) => [b.label, b]));
    const streamPorts = meta.streamPortIndices;
    const regPorts = meta.regPortIndices;
    const stackPorts = meta.stackPortIndices;

    // Skip kernels with > 1 register (compound state) or 0 / > 2 stream ports
    if (regPorts.length > 1 || streamPorts.length === 0 || streamPorts.length > 2) continue;

    // Check stream tag widths (graceful fallback on wide alphabets like `ascii[]`!)
    const tagCounts = streamPorts.map((p) => {
      const pl = meta.inLeaves[p].plist;
      if (pl[0][0] !== "closed-union") return 999;
      return pl[0][1].length;
    });
    const tagWidths = tagCounts.map((c) => (c > 256 ? 99 : choiceWidth(c)));
    if (tagWidths.some((w) => w < 1 || w > maxTagWidth)) {
      kernelReports.push({ kernel: kernel.name, status: "cfg_only_wide_alphabet", tagWidths });
      continue;
    }

    const exitLabelToId = new Map(meta.exitBlocks.map((lbl, idx) => [lbl, idx]));
    const regDecl = regPorts.length === 1 ? kernel.regs[0] : null;
    const numStates = regDecl ? regDecl.states : 1;
    const inputNames = streamPorts.map((p) => kernel.inputs[p].name);

    // Filter outputs to ONLY those actually emitted (`push_bits`/`unshift_bits`) inside
    // non-exit loop blocks (so extracted loop-state kernels like `@lsb_add_loop_k` with
    // 4 state ports where only `%o0_acc` is written in the loop get full `chunk_table`s!).
    const loopWrittenOuts = new Set();
    for (const blk of kernel.blocks) {
      if (exitLabelToId.has(blk.label) || blk.label === "entry" || blk.label === "err") continue;
      for (const s of blk.stmts) {
        if (s.op === "push_bits" || s.op === "unshift_bits") loopWrittenOuts.add(s.dst);
      }
    }
    const allOutIndices = kernel.outputs.map((_, idx) => idx);
    const activeOutIndices = meta.isLoop && loopWrittenOuts.size > 0
      ? allOutIndices.filter((idx) => loopWrittenOuts.has(kernel.outputs[idx].name))
      : allOutIndices;

    if (activeOutIndices.length === 0 || activeOutIndices.length > 2) continue;

    const outputNames = activeOutIndices.map((idx) => kernel.outputs[idx].name);
    const outputModes = activeOutIndices.map((idx) => (meta.outputModes && meta.outputModes[idx]) || "push");

    const cfg = {
      kernel,
      blockMap,
      loopHeader: meta.loopHeaderLabel,
      slowLabel: meta.slowStepLabel,
      regName: regDecl ? regDecl.name : null,
      inputNames,
      outputNames,
      exitLabelToId
    };
    const built = [];

    if (meta.isLoop && stackPorts.length === 0) {
      // --- Case 1: Streaming Loop Kernel -> `chunk_table` (with SWAR compression!) ---
      // Discover minimal per-token SWAR compression masks!
      const unitMasks = streamPorts.map((_, portIdx) =>
        findMinimalUnitMask({ cfg, numStates, portWidths: tagWidths, tagCounts, portIdx })
      );
      const effPerTok = unitMasks.map(popcount);

      // Candidate token counts: the same number of tokens on every stream port
      const [maxTokens, maxWindowBits] = streamPorts.length === 1 ? [4, 16] : [3, 12];
      for (let k = 1; k <= maxTokens; k++) {
        const effBits = effPerTok.reduce((sum, eff) => sum + k * eff, 0);
        if (numStates * (1 << effBits) > maxEntriesPerTable) continue;
        if (tagWidths.some((w) => k * w > maxWindowBits)) continue;
        built.push(buildChunkTableCandidate({
          cfg, numStates, outputModes, tagWidths, unitMasks, effPerTok, tokenCounts: streamPorts.map(() => k)
        }));
      }
    } else if (meta.isLoop && stackPorts.length === 1 && streamPorts.length === 1) {
      // --- Case 2: Virtual-Stack Kernel -> `stack_table` ---
      for (let kStream = 1; kStream <= 2; kStream++) {
        const wStream = kStream * tagWidths[0];
        if (wStream > 6) continue;
        for (let wStack = 1; wStack <= 3; wStack++) {
          const stackStride = (1 << (wStack + 1)) - 1;
          if (numStates * (1 << wStream) * stackStride > maxEntriesPerTable) continue;
          built.push(buildStackTableCandidate({ cfg, numStates, stackName: kernel.stacks[0].name, wStream, wStack }));
        }
      }
    } else if (!meta.isLoop && streamPorts.length === 1 && stackPorts.length === 0 && !regDecl) {
      // --- Case 3: Acyclic Multi-Step 1-Stream Kernel -> `fsm_table` ---
      const wRaw = tagWidths[0];
      if ((1 << wRaw) <= 64) built.push(buildFsmTableCandidate({ cfg, wRaw }));
    }

    const candidates = built.filter((cand) => cand && cand.rho > 0 && Number.isFinite(cand.rho));
    if (candidates.length > 0) frontiers.push({ kernelName: kernel.name, candidates });
  }

  // Run global Howard MWTR L1 budget allocation across ALL kernels!
  const allocation = allocateTableBudgets(frontiers, { budgetBytes });
  let tablesSynthesized = 0;

  for (const kernel of outMod.kernels || []) {
    const picked = allocation.chosen.get(kernel.name);
    if (!picked) continue;

    let tName = `&tab_${sanitize(kernel.name)}`;
    let tSeq = 0;
    while (existingTableNames.has(tName)) tName = `&tab_${sanitize(kernel.name)}_${tSeq++}`;
    existingTableNames.add(tName);

    const meta = kernel._optMeta;
    const exits = { short: meta.slowStepLabel, fail: "err" };
    meta.exitBlocks.forEach((lbl, idx) => { exits[String(idx)] = lbl; });

    // Ensure kernel has a register if `table_step` needs one (dummy 1-state reg if stateless)
    let regName = picked.regName;
    if ((picked.kind === "chunk_table" || picked.kind === "stack_table") && !regName) {
      regName = "q0";
      kernel.regs = [...(kernel.regs || []), { name: regName, states: 1, init: 0 }];
    }

    // Wire `table_step` / `stack_table_step` / `fsm_table_step` into loop header block!
    const hdrBlk = kernel.blocks.find((b) => b.label === meta.loopHeaderLabel);
    if (!hdrBlk) continue;

    const { inputNames, inputName, outputNames, outputName, stackName } = picked;
    const terms = {
      chunk_table: { op: "table_step", table: tName, reg: regName, inputs: inputNames, outputs: outputNames, exits },
      stack_table: {
        op: "stack_table_step", table: tName, reg: regName, input: inputName, stack: stackName, output: outputName, exits
      },
      fsm_table: { op: "fsm_table_step", table: tName, input: inputName, outputs: outputNames, exits }
    };
    hdrBlk.term = terms[picked.kind];

    const rho = Number(picked.rho.toFixed(4));
    outMod.tables.push({
      name: tName,
      kind: picked.kind,
      props: {
        ...picked.props,
        verified_against: { proc: kernel.name },
        mwtr: {
          rho,
          bytes: picked.bytes,
          budget_class: budgetClassForBytes(picked.bytes)
        }
      },
      entries: picked.entries,
      packedBase64: null
    });

    tablesSynthesized += 1;
    kernelReports.push({
      kernel: kernel.name,
      table: tName,
      kind: picked.kind,
      entries: picked.entries.length,
      bytes: picked.bytes,
      rho,
      compressed: Boolean(picked.compressed)
    });
  }

  // Strip internal `_optMeta` before returning clean canonical AST
  for (const k of outMod.kernels || []) delete k._optMeta;

  return {
    module: outMod,
    stats: {
      tablesSynthesized,
      totalTableBytes: allocation.usedBytes,
      budgetBytes,
      kernelReports
    }
  };
}

function buildChunkTableCandidate({ cfg, numStates, outputModes, tagWidths, unitMasks, effPerTok, tokenCounts }) {
  const { inputNames, outputNames } = cfg;
  const rawBits = tokenCounts.map((k, i) => k * tagWidths[i]);
  const effBits = tokenCounts.map((k, i) => k * effPerTok[i]);
  const fullMasks = tokenCounts.map((k, i) => repeatUnitMask(unitMasks[i], tagWidths[i], k));
  const isCompressed = tokenCounts.map((k, i) => effBits[i] < rawBits[i]);
  const compressed = isCompressed.some(Boolean);
  const totalEff = effBits.reduce((a, b) => a + b, 0);
  const numEntries = numStates * (1 << totalEff);
  const simulate = (startQ, inputBits) =>
    simulateKernelReferenceCFG({ ...cfg, startQ, inputBits, inputWidths: rawBits });

  let simOf;
  if (!compressed) {
    simOf = (idx) => {
      let rem = idx;
      const rawVals = new Array(inputNames.length);
      for (let p = inputNames.length - 1; p >= 0; p--) {
        rawVals[p] = rem & ((1 << rawBits[p]) - 1);
        rem >>>= rawBits[p];
      }
      return simulate(rem, rawVals);
    };
  } else {
    // Compressed table synthesis: exhaustively group ALL raw windows by compressed key!
    // Any compressed key where ALL raw windows agree gets the exact CONT/EXIT/FAIL entry;
    // any key where raw windows disagree (e.g. valid `_` vs invalid `0b11` on 3-tag `$bits`)
    // soundly stores `NEED_MORE`, punting the boundary/error case directly to `slow_step`!
    const rawSpace = numStates * rawBits.reduce((a, w) => a * (1 << w), 1);
    if (rawSpace > 16384) return null;

    const needMore = { kind: "NEED_MORE" };
    const buckets = new Array(numEntries).fill(needMore);
    const bucketKeys = new Array(numEntries); // null once raw windows disagree

    const rawValues = rawBits.map((w) => Array.from({ length: 1 << w }, (_, value) => value));
    forEachWindow(numStates, rawValues, (q, rawVals) => {
      const cIdx = rawVals.reduce((acc, raw, i) => {
        const eff = isCompressed[i] ? compressBitsWithMask(raw, rawBits[i], fullMasks[i]) : raw;
        return (acc << effBits[i]) | eff;
      }, q);
      if (bucketKeys[cIdx] === null) return;
      const sim = simulate(q, rawVals);
      const key = JSON.stringify(tableEntry(0, sim, chunkPayload));
      if (bucketKeys[cIdx] === undefined) {
        bucketKeys[cIdx] = key;
        buckets[cIdx] = sim;
      } else if (bucketKeys[cIdx] !== key) {
        bucketKeys[cIdx] = null;
        buckets[cIdx] = needMore;
      }
    });
    simOf = (idx) => buckets[idx];
  }

  const entries = [];
  const mwtrEdges = [];
  let maxEmitBits = 0;
  for (let idx = 0; idx < numEntries; idx++) {
    const sim = simOf(idx);
    if (sim.kind === "CONT") {
      const totalShifted = sim.shifts.reduce((a, b) => a + b, 0);
      if (totalShifted === 0) return null;
      mwtrEdges.push({ from: idx >>> totalEff, to: sim.nextQ, w: totalShifted, t: 1 });
    }
    maxEmitBits = maxEmitLen(maxEmitBits, sim);
    entries.push(tableEntry(idx, sim, chunkPayload));
  }

  if (mwtrEdges.length === 0 || maxEmitBits > 30) return null;

  return {
    kind: "chunk_table",
    regName: cfg.regName,
    inputNames,
    outputNames,
    entries,
    bytes: numEntries * (4 + 4 * outputNames.length), // compact native entry size
    rho: computeMWTR(numStates, mwtrEdges).rho,
    compressed,
    props: {
      states: numStates,
      inputs: inputNames.map((_, p) => ({
        port: p,
        raw_bits: rawBits[p],
        eff_bits: effBits[p],
        compress: isCompressed[p] ? { mask: fullMasks[p] } : { ident: "none" }
      })),
      outputs: outputNames.map((_, o) => ({
        port: o,
        mode: { ident: outputModes[o] },
        max_emit_bits: maxEmitBits
      }))
    }
  };
}

function buildStackTableCandidate({ cfg, numStates, stackName, wStream, wStack }) {
  const stackStride = (1 << (wStack + 1)) - 1; // bijective depth+bits encoding
  const numEntries = numStates * (1 << wStream) * stackStride;
  if (numEntries > 4096) return null;

  const entries = [];
  const mwtrEdges = [];
  let maxEmitBits = 0;

  for (let idx = 0; idx < numEntries; idx++) {
    const { depth, topBits } = decodeStackCode(idx % stackStride, wStack);
    const window = Math.floor(idx / stackStride);
    const startQ = window >>> wStream;
    const sim = simulateKernelReferenceCFG({
      ...cfg,
      startQ,
      inputBits: [window & ((1 << wStream) - 1)],
      inputWidths: [wStream],
      stackName,
      initStackBits: topBits,
      initStackDepth: depth,
      stackWindowTruncated: wStack > 0 && depth === wStack
    });

    if (sim.kind === "CONT") {
      const sh = sim.shifts[0];
      if (sim.stackCleared || sh + sim.popStack === 0) return null;
      // Amortized cycle weight: input bits shifted + popped bits (2b emitted per popped stack bit)
      mwtrEdges.push({ from: startQ, to: sim.nextQ, w: sh + sim.popStack * 2, t: 1 });
    }
    maxEmitBits = maxEmitLen(maxEmitBits, sim);
    entries.push(tableEntry(idx, sim, stackPayload));
  }

  if (mwtrEdges.length === 0 || maxEmitBits > 30) return null;

  return {
    kind: "stack_table",
    regName: cfg.regName,
    inputName: cfg.inputNames[0],
    outputName: cfg.outputNames[0],
    stackName,
    entries,
    bytes: numEntries * 8,
    rho: computeMWTR(numStates, mwtrEdges).rho,
    compressed: false,
    props: {
      states: numStates,
      stream_bits: wStream,
      stack_bits: wStack,
      stack_encoding: { ident: "bits" },
      output_mode: { ident: "push" }
    }
  };
}

function buildFsmTableCandidate({ cfg, wRaw }) {
  const { inputNames, outputNames } = cfg;
  const numEntries = 1 << wRaw;
  const entries = [];
  let maxEmitBits = 0;
  let exitCount = 0;

  for (let idx = 0; idx < numEntries; idx++) {
    const sim = simulateKernelReferenceCFG({
      ...cfg, loopHeader: null, startQ: 0, inputBits: [idx], inputWidths: [wRaw]
    });
    if (sim.kind === "EXIT") exitCount++;
    maxEmitBits = maxEmitLen(maxEmitBits, sim);
    entries.push(tableEntry(idx, sim, chunkPayload));
  }

  if (exitCount === 0 || maxEmitBits > 30) return null;
  return {
    kind: "fsm_table",
    regName: null,
    inputName: inputNames[0],
    outputNames,
    entries,
    bytes: numEntries * (4 + 4 * outputNames.length),
    rho: wRaw,
    compressed: false,
    props: {
      input_bits: wRaw,
      output_modes: outputNames.map(() => ({ ident: "push" }))
    }
  };
}
