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

import {
  compileSchemaExprToPlist,
  mooreMinimize
} from "../ktvm/schema.mjs";
import { BitDeque } from "../ktvm/bit-deque.mjs";
import {
  dequeToPaddedBytes,
  encodePayloadToDeque
} from "../ktvm/wire.mjs";
import { Value } from "../Value.mjs";
import {
  choiceWidth,
  CORE_PATTERN_PROPERTY_LIST
} from "../codecs/runtime/prefix-codec.mjs";
import { textToStringValue } from "../codecs/runtime/unicode-string.mjs";

export const IMM_MAX_BITS = 56;

function propertyListToPatternVal(plist) {
  const UNIT = Value.product({});
  const encodeKBitsUint = (n) => {
    if (n === 0) return Value.variant("_", UNIT);
    const bits = [];
    let v = n;
    while (v > 0) {
      bits.push(v & 1 ? "1" : "0");
      v = Math.floor(v / 2);
    }
    let cur = Value.variant("_", UNIT);
    for (let i = bits.length - 1; i >= 0; i--) cur = Value.variant(bits[i], cur);
    return cur;
  };
  let listVal = Value.variant("nil", UNIT);
  for (let i = plist.length - 1; i >= 0; i--) {
    const [kind, edges] = plist[i];
    let nodeVal;
    if (kind === "any") {
      nodeVal = Value.variant("any", UNIT);
    } else {
      let edgeList = Value.variant("nil", UNIT);
      for (let j = edges.length - 1; j >= 0; j--) {
        const [label, target] = edges[j];
        edgeList = Value.variant("cons", Value.product({
          car: Value.product({ label: textToStringValue(label), target: encodeKBitsUint(target) }),
          cdr: edgeList
        }));
      }
      nodeVal = Value.variant(kind, edgeList);
    }
    listVal = Value.variant("cons", Value.product({ car: nodeVal, cdr: listVal }));
  }
  return listVal;
}

export function encodePatternHeaderBits(plist) {
  const patVal = propertyListToPatternVal(plist);
  const dq = new BitDeque(-1);
  encodePayloadToDeque(patVal, CORE_PATTERN_PROPERTY_LIST, dq, 0);
  const bitLen = dq.length;
  const bytes = dequeToPaddedBytes(dq);
  dq.release();
  return { bytes, bitLen };
}

export function encodeTagWireBits(tagStr) {
  const strVal = textToStringValue(String(tagStr));
  const dq = new BitDeque(-1);
  encodePayloadToDeque(strVal, CORE_PATTERN_PROPERTY_LIST, dq, 7);
  const bitLen = dq.length;
  const bytes = dequeToPaddedBytes(dq);
  dq.release();
  return { bytes, bitLen };
}

export function analyzeSchemas(mod, { entry = null, acceptedInputPlists = [] } = {}) {
  const entryName = entry || mod.entry;
  const procMap = new Map((mod.procs || []).map((p) => [p.name, p]));
  const kernelMap = new Map((mod.kernels || []).map((k) => [k.name, k]));
  const schemaDecls = new Map((mod.schemas || []).map((s) => [s.name, s]));

  const entryTarget = procMap.get(entryName) || kernelMap.get(entryName);
  if (!entryTarget) throw new Error(`UVM: unknown entry '${entryName}'`);
  if (entryTarget.inputs.length !== 1 || entryTarget.outputs.length !== 1) {
    throw new Error(`UVM: entry '${entryName}' must have 1 input and 1 output`);
  }

  const tagToId = new Map();
  const tagStrings = [];
  const internTag = (tag) => {
    const s = String(tag);
    let id = tagToId.get(s);
    if (id === undefined) {
      id = tagStrings.length;
      tagToId.set(s, id);
      tagStrings.push(s);
    }
    return id;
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

  const schemaByMoore = new Map();
  const schemaNodes = [];

  const internPlistState = (plist, nodeId = 0) => {
    const min = mooreMinimize(plist, nodeId);
    if (schemaByMoore.has(min.key)) return schemaByMoore.get(min.key).id;
    const localToGlobal = new Array(min.plist.length);
    const newlyAdded = [];
    for (let i = 0; i < min.plist.length; i++) {
      const sm = i === 0 ? min : mooreMinimize(min.plist, i);
      if (schemaByMoore.has(sm.key)) {
        localToGlobal[i] = schemaByMoore.get(sm.key).id;
      } else {
        const id = schemaNodes.length;
        const entryNode = {
          id,
          key: sm.key,
          kind: min.plist[i][0] === "closed-union" ? "union" : "product",
          edges: [],
          width: 0,
          fixedBits: -1,
          maxBits: -1,
          reprClass: "STRUCT",
          needsSplit: false,
          selfLoopMask: 0,
          unitExitMask: 0,
          isSelfBitChain: false
        };
        schemaNodes.push(entryNode);
        schemaByMoore.set(sm.key, entryNode);
        localToGlobal[i] = id;
        newlyAdded.push({ i, entryNode });
      }
    }
    for (const { i, entryNode } of newlyAdded) {
      const [, rawEdges] = min.plist[i];
      entryNode.edges = rawEdges.map(([lbl, tgt], ord) => ({
        label: lbl,
        tagId: internTag(lbl),
        ordinal: ord,
        target: localToGlobal[tgt]
      }));
      entryNode.width = entryNode.kind === "union" ? choiceWidth(entryNode.edges.length) : 0;
    }
    return localToGlobal[0];
  };

  internPlistState([["closed-product", []]], 0); // ID 0 = unit
  const internSchemaExpr = (expr) => internPlistState(resolvePlist(expr), 0);

  const inPlist = resolvePlist(entryTarget.inputs[0].schema);
  const outPlist = resolvePlist(entryTarget.outputs[0].schema);
  const inSchemaId = internPlistState(inPlist, 0);
  const outSchemaId = internPlistState(outPlist, 0);

  const demuxedSchemas = new Set();
  const coercedSchemas = new Set();
  const kernelPortSchemas = new Set();

  const walkProcStmts = (stmts) => {
    for (const s of stmts || []) {
      if (s.schema) internSchemaExpr(s.schema);
      if (s.srcSchema) internSchemaExpr(s.srcSchema);
      if (s.dstSchema) internSchemaExpr(s.dstSchema);
      if (s.tag !== undefined) internTag(s.tag);
      if (s.op === "demux" && s.schema) {
        demuxedSchemas.add(internSchemaExpr(s.schema));
      } else if (s.op === "coerce" && s.srcSchema && s.dstSchema) {
        const sid = internSchemaExpr(s.srcSchema);
        const did = internSchemaExpr(s.dstSchema);
        if (sid !== did) coercedSchemas.add(sid);
      } else if (s.op === "switch") {
        for (const a of s.arms) {
          for (const p of a.patterns) if (p.kind === "tag") internTag(p.tag);
          walkProcStmts(a.body);
        }
        if (s.defaultBody) walkProcStmts(s.defaultBody);
      } else if (s.op === "spec") {
        for (const b of s.branches) walkProcStmts(b.body);
      }
    }
  };

  for (const p of mod.procs || []) {
    for (const i of p.inputs) internSchemaExpr(i.schema);
    for (const o of p.outputs) internSchemaExpr(o.schema);
    walkProcStmts(p.body);
  }
  for (const k of mod.kernels || []) {
    for (const i of k.inputs) kernelPortSchemas.add(internSchemaExpr(i.schema));
    for (const o of k.outputs) kernelPortSchemas.add(internSchemaExpr(o.schema));
    for (const b of k.blocks || []) {
      for (const s of b.stmts) {
        if (s.nextSchema) internSchemaExpr(s.nextSchema);
        if (s.schema) internSchemaExpr(s.schema);
        if (s.srcSchema) {
          const sid = internSchemaExpr(s.srcSchema);
          const did = internSchemaExpr(s.dstSchema);
          if (sid !== did) coercedSchemas.add(sid);
        }
      }
    }
  }

  // --- Compute exact fixedBits and maxBits by monotone relaxation ---
  const n = schemaNodes.length;
  const fixed = new Array(n).fill(-2); // -2 = unresolved, -1 = variable
  const maxB = new Array(n).fill(-2);

  for (let pass = 0; pass <= n; pass++) {
    let changed = false;
    for (const sn of schemaNodes) {
      if (sn.kind === "product") {
        if (sn.edges.length === 0) {
          if (fixed[sn.id] !== 0) { fixed[sn.id] = 0; changed = true; }
          if (maxB[sn.id] !== 0) { maxB[sn.id] = 0; changed = true; }
          continue;
        }
        let fSum = 0, fState = 1; // 1=exact, 0=wait, -1=var
        let mSum = 0, mState = 1;
        for (const e of sn.edges) {
          const cf = fixed[e.target];
          if (cf === -1) fState = -1;
          else if (cf === -2) { if (fState !== -1) fState = 0; }
          else if (fState === 1) {
            fSum += cf;
            if (fSum > 0x3fffffff) fState = -1;
          }

          const cm = maxB[e.target];
          if (cm === -1) mState = -1;
          else if (cm === -2) { if (mState !== -1) mState = 0; }
          else if (mState === 1) {
            mSum += cm;
            if (mSum > IMM_MAX_BITS) mState = -1;
          }
        }
        const nf = fState === 1 ? fSum : (fState === -1 ? -1 : -2);
        const nm = mState === 1 ? mSum : (mState === -1 ? -1 : -2);
        if (nf !== fixed[sn.id]) { fixed[sn.id] = nf; changed = true; }
        if (nm !== maxB[sn.id]) { maxB[sn.id] = nm; changed = true; }
      } else {
        // union
        if (sn.edges.length === 0) {
          if (fixed[sn.id] !== -1) { fixed[sn.id] = -1; changed = true; }
          if (maxB[sn.id] !== -1) { maxB[sn.id] = -1; changed = true; }
          continue;
        }
        let commonF = null, fState = 1;
        let maxChild = 0, mState = 1;
        for (const e of sn.edges) {
          const cf = fixed[e.target];
          if (cf === -1) fState = -1;
          else if (cf === -2) { if (fState !== -1) fState = 0; }
          else if (fState === 1) {
            if (commonF === null) commonF = cf;
            else if (commonF !== cf) fState = -1;
          }

          const cm = maxB[e.target];
          if (cm === -1) mState = -1;
          else if (cm === -2) { if (mState !== -1) mState = 0; }
          else if (mState === 1) {
            if (cm > maxChild) maxChild = cm;
          }
        }
        let nf = -2;
        if (fState === -1) nf = -1;
        else if (fState === 1) {
          nf = sn.width + commonF;
          if (nf > 0x3fffffff) nf = -1;
        }
        let nm = -2;
        if (mState === -1) nm = -1;
        else if (mState === 1) {
          nm = sn.width + maxChild;
          if (nm > IMM_MAX_BITS) nm = -1;
        }
        if (nf !== fixed[sn.id]) { fixed[sn.id] = nf; changed = true; }
        if (nm !== maxB[sn.id]) { maxB[sn.id] = nm; changed = true; }
      }
    }
    if (!changed) break;
  }

  for (const sn of schemaNodes) {
    sn.fixedBits = fixed[sn.id] >= 0 ? fixed[sn.id] : -1;
    sn.maxBits = (maxB[sn.id] >= 0 && maxB[sn.id] <= IMM_MAX_BITS) ? maxB[sn.id] : -1;
  }

  // --- Identify fast self-looping bit-chains (e.g. bits[] = < B 0, B 1, unit _ >) ---
  for (const sn of schemaNodes) {
    if (sn.kind === "union" && sn.edges.length >= 2 && sn.edges.length <= 8) {
      let allSelfOrUnit = true;
      let selfMask = 0;
      let unitMask = 0;
      for (const e of sn.edges) {
        if (e.target === sn.id) selfMask |= (1 << e.ordinal);
        else if (e.target === 0) unitMask |= (1 << e.ordinal);
        else { allSelfOrUnit = false; break; }
      }
      if (allSelfOrUnit && selfMask !== 0 && unitMask !== 0) {
        sn.isSelfBitChain = true;
        sn.selfLoopMask = selfMask;
        sn.unitExitMask = unitMask;
      }
    }
  }

  // --- Classify representation class: IMM vs PACKED vs STRUCT ---
  // Unary union chains over IMM / self-bit-chains (such as `bits[]` and `int[]`)
  // and variable-width `@kernel` port schemas use PACKED so bit-kernels and
  // tag prepend/strip never allocate per-bit heap nodes.
  for (const sn of schemaNodes) {
    if (sn.maxBits >= 0 && sn.maxBits <= IMM_MAX_BITS) {
      sn.reprClass = "IMM";
    }
  }

  let packedChanged = true;
  while (packedChanged) {
    packedChanged = false;
    for (const sn of schemaNodes) {
      if (sn.reprClass !== "STRUCT") continue;
      if (sn.isSelfBitChain || kernelPortSchemas.has(sn.id)) {
        sn.reprClass = "PACKED";
        packedChanged = true;
        continue;
      }
      // Also classify unions whose non-IMM targets are all PACKED (e.g. `int[] = < bits[] +, bits[] - >`)
      if (sn.kind === "union" && sn.edges.length > 0 && sn.edges.length <= 8) {
        const hasPacked = sn.edges.some((e) => schemaNodes[e.target].reprClass === "PACKED");
        const allPackedOrImm = sn.edges.every((e) => {
          const rc = schemaNodes[e.target].reprClass;
          return rc === "PACKED" || rc === "IMM";
        });
        if (hasPacked && allPackedOrImm) {
          sn.reprClass = "PACKED";
          packedChanged = true;
        }
      }
    }
  }

  // Propagate coerced schemas transitively to mark sub-products needing splits
  const coerceReachable = new Set(coercedSchemas);
  const cQueue = [...coercedSchemas];
  while (cQueue.length > 0) {
    const cur = cQueue.pop();
    for (const e of schemaNodes[cur].edges) {
      if (!coerceReachable.has(e.target)) {
        coerceReachable.add(e.target);
        cQueue.push(e.target);
      }
    }
  }

  // Mark `needsSplit` ONLY on variable-width products that are demuxed (or coerced)
  // and have at least one non-final variable-width field!
  for (const sn of schemaNodes) {
    if (sn.kind !== "product" || sn.edges.length <= 1) continue;
    if (sn.reprClass === "IMM") continue;
    if (!demuxedSchemas.has(sn.id) && !coerceReachable.has(sn.id)) continue;
    let hasVarNonFinal = false;
    for (let i = 0; i < sn.edges.length - 1; i++) {
      if (schemaNodes[sn.edges[i].target].fixedBits < 0) {
        hasVarNonFinal = true;
        break;
      }
    }
    sn.needsSplit = hasVarNonFinal;
  }

  // Pre-encode input/output headers
  const inHeader = encodePatternHeaderBits(inPlist);
  const outHeader = encodePatternHeaderBits(outPlist);
  const headerPresets = [inHeader];
  const seenHdrHex = new Set([Buffer.from(inHeader.bytes).toString("hex") + ":" + inHeader.bitLen]);
  for (const extraPl of acceptedInputPlists || []) {
    if (!extraPl) continue;
    try {
      const h = encodePatternHeaderBits(extraPl);
      const hk = Buffer.from(h.bytes).toString("hex") + ":" + h.bitLen;
      if (!seenHdrHex.has(hk)) {
        seenHdrHex.add(hk);
        headerPresets.push(h);
      }
    } catch { /* ignore */ }
  }

  return {
    entryName,
    entryTarget,
    inPlist,
    outPlist,
    inSchemaId,
    outSchemaId,
    inHeader,
    outHeader,
    headerPresets,
    tagStrings,
    tagToId,
    internTag,
    schemaNodes,
    internSchemaExpr,
    resolvePlist
  };
}
