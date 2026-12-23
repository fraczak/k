/**
 * Schema Interning, Representation Classification, and Split-Profile Analysis for UVM.
 *
 * Consumes a validated `mono` kTVM module (produced by `compileObjectToKTVM` +
 * `optimizeKTVM(..., { unfold: false })`) and builds:
 *   - Moore-minimized closed schema table (`ID 0` = `unit`)
 *   - Exact `fixedBits` and `maxBits` per schema state
 *   - Static `reprClass` (`"IMM"` for maxBits <= 56, `"PACKED"` for bit-chains /
 *     kernel ports, `"STRUCT"` for general tuples/ADTs)
 *   - Static `needsSplit` markers on product schemas that require variable-width
 *     non-final field boundary lookup on `TAG_SPAN` inputs
 *   - Pre-encoded input/output `k-wire` headers
 */

import { walkStmts } from "../ktvm/ast.mjs";
import { encodePatternHeaderBits, findCallable, internModuleSchemas } from "../ktvm/emit-common.mjs";

export { encodePatternHeaderBits, encodeTagWireBits } from "../ktvm/emit-common.mjs";

export const IMM_MAX_BITS = 56;

/**
 * Width of every schema state whose payloads all have at most `limit` bits: the sum of the
 * fields of a product, `unionBits(width of each variant)` more than the tag for a union.
 * A state that depends on itself or exceeds the limit has width -1.
 */
function solveBitWidths(schemaNodes, limit, unionBits) {
  const widths = schemaNodes.map(() => -1);
  let changed = true;
  while (changed) {
    changed = false;
    for (const { id, kind, edges, width } of schemaNodes) {
      const parts = edges.map((e) => widths[e.target]);
      if (widths[id] >= 0 || parts.includes(-1) || (kind === "union" && parts.length === 0)) continue;
      const total = kind === "union" ? width + unionBits(parts) : parts.reduce((sum, part) => sum + part, 0);
      if (total < 0 || total > limit) continue;
      widths[id] = total;
      changed = true;
    }
  }
  return widths;
}

/** Whether taking a value of product schema `sn` apart needs to find where a field of variable width ends. */
export function hasSplitFields(sn, schemaNodes) {
  return sn.kind === "product" && sn.reprClass !== "IMM" &&
    sn.edges.slice(0, -1).some((e) => schemaNodes[e.target].fixedBits < 0);
}

export function analyzeSchemas(mod, { entry = null } = {}) {
  const entryName = entry || mod.entry;
  const entryTarget = findCallable(mod, entryName);
  if (!entryTarget) throw new Error(`UVM: unknown entry '${entryName}'`);
  if (entryTarget.inputs.length !== 1 || entryTarget.outputs.length !== 1) {
    throw new Error(`UVM: entry '${entryName}' must have 1 input and 1 output`);
  }

  const schemas = internModuleSchemas(mod, entryTarget);
  const { schemaNodes, internSchemaExpr } = schemas;

  const demuxedSchemas = new Set();
  const coercedSchemas = new Set();
  const kernelPortSchemas = new Set();
  const noteSchemas = (s) => {
    if (s.op === "demux" && s.schema) demuxedSchemas.add(internSchemaExpr(s.schema));
    if (!s.srcSchema || !s.dstSchema) return;
    const srcId = internSchemaExpr(s.srcSchema);
    if (srcId !== internSchemaExpr(s.dstSchema)) coercedSchemas.add(srcId);
  };
  for (const p of mod.procs || []) walkStmts(p.body, noteSchemas);
  for (const k of mod.kernels || []) {
    for (const port of [...k.inputs, ...k.outputs]) kernelPortSchemas.add(internSchemaExpr(port.schema));
    for (const b of k.blocks || []) b.stmts.forEach(noteSchemas);
  }

  // --- Compute exact fixedBits and maxBits ---
  const sameWidth = (parts) => (parts.every((part) => part === parts[0]) ? parts[0] : -Infinity);
  const fixedBits = solveBitWidths(schemaNodes, 0x3fffffff, sameWidth);
  const maxBits = solveBitWidths(schemaNodes, IMM_MAX_BITS, (parts) => Math.max(...parts));

  for (const sn of schemaNodes) {
    // Identify fast self-looping bit-chains (e.g. bits[] = < B 0, B 1, unit _ >)
    const ordinalMask = (target) => sn.edges.reduce((mask, e) => mask | (e.target === target ? 1 << e.ordinal : 0), 0);
    const selfLoopMask = ordinalMask(sn.id);
    const unitExitMask = ordinalMask(0);
    const isSelfBitChain =
      sn.kind === "union" && sn.edges.length >= 2 && sn.edges.length <= 8 &&
      selfLoopMask !== 0 && unitExitMask !== 0 &&
      sn.edges.every((e) => e.target === sn.id || e.target === 0);
    Object.assign(sn, {
      fixedBits: fixedBits[sn.id],
      maxBits: maxBits[sn.id],
      reprClass: "STRUCT",
      needsSplit: false,
      selfLoopMask: isSelfBitChain ? selfLoopMask : 0,
      unitExitMask: isSelfBitChain ? unitExitMask : 0,
      isSelfBitChain
    });
  }

  // --- Classify representation class: IMM vs PACKED vs STRUCT ---
  // Unary union chains over IMM / self-bit-chains (such as `bits[]` and `int[]`)
  // and variable-width `@kernel` port schemas use PACKED so bit-kernels and
  // tag prepend/strip never allocate per-bit heap nodes.
  for (const sn of schemaNodes) {
    if (sn.maxBits >= 0) sn.reprClass = "IMM";
    else if (sn.isSelfBitChain || kernelPortSchemas.has(sn.id)) sn.reprClass = "PACKED";
  }

  // Also classify unions whose non-IMM targets are all PACKED (e.g. `int[] = < bits[] +, bits[] - >`)
  const isPackedUnion = (sn) => {
    if (sn.reprClass !== "STRUCT" || sn.kind !== "union" || sn.edges.length > 8) return false;
    const targetClasses = sn.edges.map((e) => schemaNodes[e.target].reprClass);
    return targetClasses.includes("PACKED") && !targetClasses.includes("STRUCT");
  };
  let packedUnion;
  do {
    packedUnion = schemaNodes.find(isPackedUnion);
    if (packedUnion) packedUnion.reprClass = "PACKED";
  } while (packedUnion);

  // Propagate coerced schemas transitively to mark sub-products needing splits
  const splitCandidates = new Set(coercedSchemas);
  for (const id of splitCandidates) {
    for (const e of schemaNodes[id].edges) splitCandidates.add(e.target);
  }
  for (const id of demuxedSchemas) splitCandidates.add(id);

  // Mark `needsSplit` ONLY on variable-width products that are demuxed (or coerced)
  // and have at least one non-final variable-width field!
  for (const sn of schemaNodes) {
    sn.needsSplit = splitCandidates.has(sn.id) && hasSplitFields(sn, schemaNodes);
  }

  return {
    entryName,
    entryTarget,
    ...schemas,
    inHeader: encodePatternHeaderBits(schemas.inPlist),
    outHeader: encodePatternHeaderBits(schemas.outPlist)
  };
}
