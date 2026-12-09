/**
 * kTVM Schema & Wire Type System.
 *
 * Compiles kTVM schema AST expressions to canonical k-wire property-list graphs
 * (`plist`), computes Moore minimal bisimulation quotients for zero-copy splice
 * equivalence (`S1 ≡ S2`), derives node-list prefix derivatives (`s`-language
 * representation of aligned offsets), checks bit-level `s`-language wire
 * equivalence, and unifies polymorphic `kTVM-P` contracts against concrete
 * `k-wire` envelopes using K's `intersectPropertyListPatterns`.
 */

import { Buffer } from "node:buffer";
import { intersectPropertyListPatterns } from "../codecs/runtime/codec.mjs";
import { choiceWidth } from "../codecs/runtime/prefix-codec.mjs";
import { KTVMSchemaError, S } from "./ast.mjs";

export function compareLabels(a, b) {
  // Packed field and tag positions follow the wire codec's UTF-8 order.
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function isClosedSchemaKind(kind) {
  return kind === "closed-product" || kind === "closed-union";
}

export function isClosedPlist(plist) {
  if (!Array.isArray(plist) || plist.length === 0) return false;
  for (const node of plist) {
    if (!Array.isArray(node) || node.length !== 2) return false;
    if (!isClosedSchemaKind(node[0])) return false;
  }
  return true;
}

/**
 * Substitute schema parameters `$X -> schemaExpr` inside a schema AST expression.
 */
export function substituteSchemaExpr(expr, env) {
  if (!expr) return expr;
  switch (expr.kind) {
    case "unit":
    case "any":
      return expr;
    case "ref": {
      if ((!expr.args || expr.args.length === 0) && env.has(expr.name)) {
        return env.get(expr.name);
      }
      return S.ref(expr.name, (expr.args || []).map((a) => substituteSchemaExpr(a, env)));
    }
    case "product":
      return S.product(expr.fields.map((f) => ({ label: f.label, schema: substituteSchemaExpr(f.schema, env) })));
    case "open_product":
      return S.openProduct(expr.fields.map((f) => ({ label: f.label, schema: substituteSchemaExpr(f.schema, env) })));
    case "union":
      return S.union(expr.fields.map((f) => ({ label: f.label, schema: substituteSchemaExpr(f.schema, env) })));
    case "open_union":
      return S.openUnion(expr.fields.map((f) => ({ label: f.label, schema: substituteSchemaExpr(f.schema, env) })));
    default:
      throw new Error(`Unknown schema expr kind: ${expr.kind}`);
  }
}

function exprStructuralKey(expr) {
  switch (expr.kind) {
    case "unit": return "U";
    case "any": return "A";
    case "ref":
      return expr.args && expr.args.length > 0
        ? `R(${expr.name}[${expr.args.map(exprStructuralKey).join(",")}])`
        : `R(${expr.name})`;
    case "product":
    case "open_product":
    case "union":
    case "open_union": {
      const sorted = [...expr.fields].sort((a, b) => compareLabels(a.label, b.label));
      return `${expr.kind}(${sorted.map((f) => `${JSON.stringify(f.label)}:${exprStructuralKey(f.schema)}`).join(",")})`;
    }
    default:
      throw new Error(`Unknown schema expr kind: ${expr.kind}`);
  }
}

/**
 * Compile a closed (or open, if allowOpen=true) kTVM schema expression against
 * a map of schema declarations into a canonical k-wire property-list graph.
 */
export function compileSchemaExprToPlist(expr, schemaDecls, { paramBindings = new Map(), allowOpen = false } = {}) {
  const declMap = schemaDecls instanceof Map
    ? schemaDecls
    : new Map((schemaDecls || []).map((d) => [d.name, d]));

  const nodes = [];
  const memo = new Map();

  function visit(curExpr, env, expandingRefs = new Set()) {
    const resolved = substituteSchemaExpr(curExpr, env);
    if (resolved.kind === "ref") {
      const decl = declMap.get(resolved.name);
      if (!decl) {
        if (allowOpen) {
          const id = nodes.length;
          nodes.push(["any", []]);
          return id;
        }
        throw new KTVMSchemaError(`Unresolved schema reference '${resolved.name}'`);
      }
      const args = resolved.args || [];
      if (args.length !== (decl.params || []).length) {
        throw new KTVMSchemaError(
          `Schema '${resolved.name}' expects ${(decl.params || []).length} args, got ${args.length}`
        );
      }
      const key = `${resolved.name}[${args.map(exprStructuralKey).join(",")}]`;
      if (memo.has(key)) return memo.get(key);
      if (expandingRefs.has(key)) {
        throw new KTVMSchemaError(`Unguarded direct schema cycle on '${resolved.name}'`);
      }
      const nextEnv = new Map();
      for (let i = 0; i < args.length; i++) {
        nextEnv.set(decl.params[i], args[i]);
      }
      const nextExpanding = new Set(expandingRefs);
      nextExpanding.add(key);

      // Peek body kind; reserve node slot BEFORE descending into edges to tie recursive knots.
      const body = substituteSchemaExpr(decl.expr, nextEnv);
      if (body.kind === "ref") {
        const id = visit(body, nextEnv, nextExpanding);
        memo.set(key, id);
        return id;
      }
      const id = nodes.length;
      memo.set(key, id);
      nodes.push(null);
      nodes[id] = buildComposite(body, nextEnv);
      return id;
    }

    const id = nodes.length;
    nodes.push(null);
    nodes[id] = buildComposite(resolved, env);
    return id;
  }

  function buildComposite(resolved, env) {
    switch (resolved.kind) {
      case "unit":
        return ["closed-product", []];
      case "any":
        if (!allowOpen) throw new KTVMSchemaError("Schema 'any' is not allowed in concrete mono kTVM");
        return ["any", []];
      case "product":
      case "union": {
        const kind = resolved.kind === "product" ? "closed-product" : "closed-union";
        const sorted = [...resolved.fields].sort((a, b) => compareLabels(a.label, b.label));
        const edges = sorted.map((f) => [f.label, visit(f.schema, env)]);
        return [kind, edges];
      }
      case "open_product":
      case "open_union": {
        if (!allowOpen) {
          throw new KTVMSchemaError(`Open schema '${resolved.kind}' is not allowed in concrete mono kTVM`);
        }
        const kind = resolved.kind === "open_product" ? "open-product" : "open-union";
        const sorted = [...resolved.fields].sort((a, b) => compareLabels(a.label, b.label));
        const edges = sorted.map((f) => [f.label, visit(f.schema, env)]);
        return [kind, edges];
      }
      default:
        throw new KTVMSchemaError(`Unsupported schema kind '${resolved.kind}'`);
    }
  }

  visit(expr, paramBindings);
  return canonicalizePlistOrder(nodes, 0);
}

/**
 * Re-index a property-list graph in canonical DFS discovery order from `rootId`
 * with edges sorted in canonical label order.
 */
export function canonicalizePlistOrder(plist, rootId = 0) {
  const idMap = new Map();
  const out = [];

  function dfs(oldId) {
    if (idMap.has(oldId)) return idMap.get(oldId);
    const newId = out.length;
    idMap.set(oldId, newId);
    const [kind, edges] = plist[oldId];
    const sortedEdges = [...edges].sort((a, b) => compareLabels(a[0], b[0]));
    const slot = [kind, []];
    out.push(slot);
    slot[1] = sortedEdges.map(([label, target]) => [label, dfs(target)]);
    return newId;
  }

  dfs(rootId);
  return out;
}

/**
 * Extract the reachable subgraph rooted at `rootId` as a standalone property-list.
 */
export function subPlist(plist, rootId = 0) {
  return canonicalizePlistOrder(plist, rootId);
}

/**
 * Compute the Moore minimal bisimulation quotient of a property-list graph
 * rooted at `rootId`, returning both the minimized plist and a unique canonical
 * string key (`S1 ≡ S2  <=>  mooreKey(S1) === mooreKey(S2)`).
 */
export function mooreMinimize(plist, rootId = 0) {
  const sub = canonicalizePlistOrder(plist, rootId);
  const n = sub.length;

  // Initial partition by (kind, ordered label list)
  let cls = new Int32Array(n);
  const initSigs = new Map();
  let numClasses = 0;
  for (let i = 0; i < n; i++) {
    const [kind, edges] = sub[i];
    const sig = `${kind}|${edges.map(([l]) => JSON.stringify(l)).join(",")}`;
    let c = initSigs.get(sig);
    if (c === undefined) {
      c = numClasses++;
      initSigs.set(sig, c);
    }
    cls[i] = c;
  }

  // Refine partition to fixed point
  while (true) {
    const nextCls = new Int32Array(n);
    const sigMap = new Map();
    let nextNum = 0;
    for (let i = 0; i < n; i++) {
      const edges = sub[i][1];
      const sig = `${cls[i]}:${edges.map(([, t]) => cls[t]).join(",")}`;
      let c = sigMap.get(sig);
      if (c === undefined) {
        c = nextNum++;
        sigMap.set(sig, c);
      }
      nextCls[i] = c;
    }
    cls = nextCls;
    if (nextNum === numClasses) break;
    numClasses = nextNum;
  }

  // Build representative graph over classes and re-order canonically from root's class
  const repOfClass = new Int32Array(numClasses).fill(-1);
  for (let i = 0; i < n; i++) {
    if (repOfClass[cls[i]] === -1) repOfClass[cls[i]] = i;
  }
  const quotient = [];
  for (let c = 0; c < numClasses; c++) {
    const [kind, edges] = sub[repOfClass[c]];
    quotient.push([kind, edges.map(([l, t]) => [l, cls[t]])]);
  }
  const canonical = canonicalizePlistOrder(quotient, cls[0]);
  return { plist: canonical, key: JSON.stringify(canonical) };
}

const MOORE_KEY_CACHE = new WeakMap();

export function mooreKey(plist, rootId = 0) {
  let byRoot = MOORE_KEY_CACHE.get(plist);
  if (!byRoot) {
    byRoot = new Map();
    MOORE_KEY_CACHE.set(plist, byRoot);
  }
  let key = byRoot.get(rootId);
  if (key === undefined) {
    key = mooreMinimize(plist, rootId).key;
    byRoot.set(rootId, key);
  }
  return key;
}

export function schemasEquivalent(p1, r1, p2, r2) {
  if (p1 === p2 && r1 === r2) return true;
  return mooreKey(p1, r1) === mooreKey(p2, r2);
}

// --- Node-List Prefix Derivatives (s-Language Representation of Aligned Offsets) ---

function coerceNodeList(nodes) {
  if (nodes === undefined || nodes === null) return [0];
  if (typeof nodes === "number") return [nodes];
  if (Array.isArray(nodes)) return [...nodes];
  throw new KTVMSchemaError("Expected schema node ID or array of node IDs");
}

/**
 * Normalize a front-to-back residual schema node list `[v_1, ..., v_k]` over a
 * closed property-list graph by applying head-rewriting rules (unit elimination
 * and product expansion) until the list is empty or its head is a `closed-union`.
 *
 * Detects unguarded product cycles in O(|V| + |E|) time and throws `KTVMSchemaError`.
 */
export function normalizeNodeList(plist, nodes = [0]) {
  if (!Array.isArray(plist) || plist.length === 0) {
    throw new KTVMSchemaError("Schema property list must be a non-empty array");
  }
  const initial = coerceNodeList(nodes);
  // Working stack in LIFO order (head at top) with negative sentinels `-(id + 1)`
  // marking completion of an expanded product node.
  const stack = [];
  for (let i = initial.length - 1; i >= 0; i--) {
    const id = initial[i];
    if (!Number.isInteger(id) || id < 0 || id >= plist.length) {
      throw new KTVMSchemaError(`Invalid schema node id ${id}`);
    }
    stack.push(id);
  }

  const active = new Set();
  const knownUnit = new Set();

  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    if (top < 0) {
      stack.pop();
      const finishedId = -(top + 1);
      active.delete(finishedId);
      knownUnit.add(finishedId);
      continue;
    }
    const node = plist[top];
    if (!node || !Array.isArray(node)) {
      throw new KTVMSchemaError(`Invalid schema node ${top}`);
    }
    const [kind, edges] = node;
    if (kind === "closed-product") {
      stack.pop();
      if (knownUnit.has(top)) continue;
      if (active.has(top)) {
        throw new KTVMSchemaError(`Unguarded product cycle at schema node ${top}`);
      }
      active.add(top);
      stack.push(-(top + 1));
      for (let i = edges.length - 1; i >= 0; i--) {
        const targetId = edges[i][1];
        if (!Number.isInteger(targetId) || targetId < 0 || targetId >= plist.length) {
          throw new KTVMSchemaError(`Invalid edge target ${targetId} from schema node ${top}`);
        }
        stack.push(targetId);
      }
    } else if (kind === "closed-union") {
      break;
    } else {
      throw new KTVMSchemaError(
        `normalizeNodeList requires closed schema nodes, got '${kind}' at node ${top}`
      );
    }
  }

  const out = [];
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i] >= 0) out.push(stack[i]);
  }
  return out;
}

/**
 * Return `true` iff the residual node list denotes the completed empty-string
 * language `{ε}` (every remaining sub-pattern reduces to empty products).
 */
export function nodeListComplete(plist, nodes = [0]) {
  return normalizeNodeList(plist, nodes).length === 0;
}

/**
 * Advance a residual node list across one union tag ordinal `ordinal`.
 * Normalizes leading products/units before checking the head `closed-union`,
 * and normalizes the resulting suffix node list.
 */
export function stepNodeListTag(plist, nodes, ordinal) {
  const norm = normalizeNodeList(plist, nodes);
  if (norm.length === 0) {
    return { ok: false, reason: "node list is already complete (empty)" };
  }
  const headNodeId = norm[0];
  const node = plist[headNodeId];
  if (!node || node[0] !== "closed-union") {
    return {
      ok: false,
      reason: `expected closed-union at node ${headNodeId}, got '${node ? node[0] : "missing"}'`
    };
  }
  const edges = node[1];
  if (edges.length === 0) {
    return { ok: false, reason: `empty closed-union at node ${headNodeId}` };
  }
  if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal >= edges.length) {
    return {
      ok: false,
      reason: `invalid union ordinal ${ordinal} (expected 0..${edges.length - 1}) at node ${headNodeId}`
    };
  }
  const [label, targetId] = edges[ordinal];
  const nextNodes = normalizeNodeList(plist, [targetId, ...norm.slice(1)]);
  return {
    ok: true,
    headNodeId,
    label,
    ordinal,
    width: choiceWidth(edges.length),
    tagCount: edges.length,
    targetId,
    nextNodes
  };
}

/**
 * Advance a residual node list across one union tag identified by its `label`.
 */
export function stepNodeListLabel(plist, nodes, label) {
  const norm = normalizeNodeList(plist, nodes);
  if (norm.length === 0) {
    return { ok: false, reason: "node list is already complete (empty)" };
  }
  const headNodeId = norm[0];
  const node = plist[headNodeId];
  if (!node || node[0] !== "closed-union") {
    return {
      ok: false,
      reason: `expected closed-union at node ${headNodeId}, got '${node ? node[0] : "missing"}'`
    };
  }
  const ordinal = node[1].findIndex(([l]) => l === label);
  if (ordinal < 0) {
    return { ok: false, reason: `unknown union tag '${label}' at node ${headNodeId}` };
  }
  return stepNodeListTag(plist, norm, ordinal);
}

// --- Bit-Level s-Language Wire Equivalence (Binary GNF + Prime Suffix Factoring) ---

const WIRE_LANG_KEY_CACHE = new WeakMap();
const MAX_GNF_FLAT_LEN = 65536;
const MAX_GNF_FACTOR_ITERS = 1024;

function substGnfSeq(seq, targetId, replacement) {
  if (seq === null) return null;
  let found = false;
  for (let i = 0; i < seq.length; i++) {
    if (seq[i] === targetId) {
      found = true;
      break;
    }
  }
  if (!found) return seq;
  const out = [];
  for (let i = 0; i < seq.length; i++) {
    if (seq[i] === targetId) {
      for (let j = 0; j < replacement.length; j++) out.push(replacement[j]);
    } else {
      out.push(seq[i]);
    }
  }
  return out;
}

function canonicalizeGnfDfs(rootSeq, nodes) {
  const idMap = new Map();
  const outNodes = [];

  function visit(oldId) {
    if (idMap.has(oldId)) return idMap.get(oldId);
    const newId = outNodes.length;
    idMap.set(oldId, newId);
    const slot = { b0: null, b1: null };
    outNodes.push(slot);
    const cur = nodes[oldId];
    slot.b0 = cur.b0 === null ? null : cur.b0.map(visit);
    slot.b1 = cur.b1 === null ? null : cur.b1.map(visit);
    return newId;
  }

  const outRoot = rootSeq.map(visit);
  return { root: outRoot, nodes: outNodes };
}

function gcAndMinimizeGnf(rootSeq, nodes) {
  const reach = canonicalizeGnfDfs(rootSeq, nodes);
  const rNodes = reach.nodes;
  const n = rNodes.length;
  if (n === 0) return reach;

  let cls = new Int32Array(n);
  const initSigs = new Map();
  let numClasses = 0;
  for (let i = 0; i < n; i++) {
    const { b0, b1 } = rNodes[i];
    const sig = `${b0 === null ? "X" : b0.length}|${b1 === null ? "X" : b1.length}`;
    let c = initSigs.get(sig);
    if (c === undefined) {
      c = numClasses++;
      initSigs.set(sig, c);
    }
    cls[i] = c;
  }

  while (true) {
    const nextCls = new Int32Array(n);
    const sigMap = new Map();
    let nextNum = 0;
    for (let i = 0; i < n; i++) {
      const { b0, b1 } = rNodes[i];
      const s0 = b0 === null ? "X" : b0.map((t) => cls[t]).join(",");
      const s1 = b1 === null ? "X" : b1.map((t) => cls[t]).join(",");
      const sig = `${cls[i]}|${s0}|${s1}`;
      let c = sigMap.get(sig);
      if (c === undefined) {
        c = nextNum++;
        sigMap.set(sig, c);
      }
      nextCls[i] = c;
    }
    cls = nextCls;
    if (nextNum === numClasses) break;
    numClasses = nextNum;
  }

  const repOfClass = new Int32Array(numClasses).fill(-1);
  for (let i = 0; i < n; i++) {
    if (repOfClass[cls[i]] === -1) repOfClass[cls[i]] = i;
  }
  const quotient = [];
  for (let c = 0; c < numClasses; c++) {
    const { b0, b1 } = rNodes[repOfClass[c]];
    quotient.push({
      b0: b0 === null ? null : b0.map((t) => cls[t]),
      b1: b1 === null ? null : b1.map((t) => cls[t])
    });
  }
  const mappedRoot = reach.root.map((t) => cls[t]);
  return canonicalizeGnfDfs(mappedRoot, quotient);
}

/**
 * Compute a label-erased, bit-level canonical key for the `k-wire` `s`-language
 * `L([v_1, ..., v_k]) ⊆ {0,1}*` of a closed schema node list.
 *
 * Unlike structural `mooreKey` (which preserves field/tag labels and product
 * nesting for `coerce`, `mux`/`demux` fusion, and `kTVM-P` unification),
 * `wireLanguageKey` erases labels, flattens associative products, eliminates
 * units and 1-tag unions, prunes empty branches, expands multi-bit tags into
 * binary `{0,1}` choice tries, applies sound prime right-suffix factoring
 * (single-branch peel, common suffix, and self-recursive suffix factoring),
 * and computes the Moore minimal quotient of the resulting GNF `s`-grammar.
 */
export function wireLanguageKey(plist, nodes = [0]) {
  if (!isClosedPlist(plist)) {
    throw new KTVMSchemaError("wireLanguageKey requires a closed property-list schema");
  }
  const isSingleId = typeof nodes === "number";
  if (isSingleId) {
    let byRoot = WIRE_LANG_KEY_CACHE.get(plist);
    if (byRoot && byRoot.has(nodes)) return byRoot.get(nodes);
  }

  const initList = coerceNodeList(nodes);
  for (const id of initList) {
    if (!Number.isInteger(id) || id < 0 || id >= plist.length) {
      throw new KTVMSchemaError(`Invalid schema node id ${id}`);
    }
  }

  const key = computeWireLanguageKey(plist, initList);
  if (isSingleId) {
    let byRoot = WIRE_LANG_KEY_CACHE.get(plist);
    if (!byRoot) {
      byRoot = new Map();
      WIRE_LANG_KEY_CACHE.set(plist, byRoot);
    }
    byRoot.set(nodes, key);
  }
  return key;
}

function computeWireLanguageKey(plist, initList) {
  if (initList.length === 0) return "EPS";

  // 1. Expand closed property list into a binary-branching raw graph over
  //    { EMPTY, PROD(children[]), BIN(left, right) }, reserving 0..plist.length-1
  //    for the original plist vertices so cyclic edges tie directly.
  const nOrig = plist.length;
  const EMPTY_ID = nOrig;
  const raw = new Array(nOrig + 1);
  raw[EMPTY_ID] = { kind: "EMPTY" };

  function buildUnionTrie(edges, depth, prefix, width, targetSlot) {
    if (depth === width) {
      return prefix < edges.length ? edges[prefix][1] : EMPTY_ID;
    }
    const left = buildUnionTrie(edges, depth + 1, prefix << 1, width, -1);
    const right = buildUnionTrie(edges, depth + 1, (prefix << 1) | 1, width, -1);
    const node = { kind: "BIN", left, right };
    if (targetSlot >= 0) {
      raw[targetSlot] = node;
      return targetSlot;
    }
    const id = raw.length;
    raw.push(node);
    return id;
  }

  for (let i = 0; i < nOrig; i++) {
    const [kind, edges] = plist[i];
    if (kind === "closed-product") {
      raw[i] = { kind: "PROD", children: edges.map(([, t]) => t) };
    } else if (kind === "closed-union") {
      if (edges.length === 0) {
        raw[i] = { kind: "EMPTY" };
      } else if (edges.length === 1) {
        // 1-tag closed union has choiceWidth(1) === 0 bits.
        raw[i] = { kind: "PROD", children: [edges[0][1]] };
      } else {
        buildUnionTrie(edges, 0, 0, choiceWidth(edges.length), i);
      }
    } else {
      throw new KTVMSchemaError(`wireLanguageKey requires closed nodes, got '${kind}'`);
    }
  }

  const totalRaw = raw.length;

  // 2. Least fixed point for productive nodes (L(v) ≠ ∅).
  const productive = new Uint8Array(totalRaw);
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < totalRaw; i++) {
      if (productive[i]) continue;
      const node = raw[i];
      if (node.kind === "PROD") {
        let allProd = true;
        for (const c of node.children) {
          if (!productive[c]) {
            allProd = false;
            break;
          }
        }
        if (allProd) {
          productive[i] = 1;
          changed = true;
        }
      } else if (node.kind === "BIN") {
        if (productive[node.left] || productive[node.right]) {
          productive[i] = 1;
          changed = true;
        }
      }
    }
  }

  for (const id of initList) {
    if (!productive[id]) return "EMPTY";
  }

  // 3. Least fixed point for unit-only nodes (L(v) = {ε}).
  //    Because closed k-wire languages are prefix-free, ε ∈ L(v) <=> L(v) = {ε}.
  const isEps = new Uint8Array(totalRaw);
  changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < totalRaw; i++) {
      if (isEps[i]) continue;
      const node = raw[i];
      if (node.kind === "PROD") {
        let allEps = true;
        for (const c of node.children) {
          if (!isEps[c]) {
            allEps = false;
            break;
          }
        }
        if (allEps) {
          isEps[i] = 1;
          changed = true;
        }
      }
    }
  }

  // 4. Flatten productive PROD nodes into Greibach Normal Form (GNF) lists of
  //    BIN nonterminals. Every productive PROD has strictly decreasing
  //    productivity rank to its children, so flattening is acyclic.
  const rawToBin = new Map();
  const binRawIds = [];
  const flatMemo = new Map();

  function getBinId(rawId) {
    let bid = rawToBin.get(rawId);
    if (bid === undefined) {
      bid = binRawIds.length;
      rawToBin.set(rawId, bid);
      binRawIds.push(rawId);
    }
    return bid;
  }

  function flattenToBins(rawId) {
    if (!productive[rawId]) return null;
    if (isEps[rawId]) return [];
    if (flatMemo.has(rawId)) return flatMemo.get(rawId);
    const node = raw[rawId];
    if (node.kind === "BIN") {
      const res = [getBinId(rawId)];
      flatMemo.set(rawId, res);
      return res;
    }
    // Productive non-eps PROD
    const out = [];
    for (const c of node.children) {
      const part = flattenToBins(c);
      if (part === null) {
        flatMemo.set(rawId, null);
        return null;
      }
      if (out.length + part.length > MAX_GNF_FLAT_LEN) {
        throw new KTVMSchemaError("Schema product expansion exceeded wireLanguageKey limit");
      }
      for (let i = 0; i < part.length; i++) out.push(part[i]);
    }
    flatMemo.set(rawId, out);
    return out;
  }

  const rootSeq = [];
  for (const id of initList) {
    const part = flattenToBins(id);
    if (part === null) return "EMPTY";
    for (let i = 0; i < part.length; i++) rootSeq.push(part[i]);
  }
  if (rootSeq.length === 0) return "EPS";

  const binNodes = [];
  for (let bid = 0; bid < binRawIds.length; bid++) {
    const node = raw[binRawIds[bid]];
    const b0 = flattenToBins(node.left);
    const b1 = flattenToBins(node.right);
    binNodes.push({ b0, b1 });
  }

  // 5. Iterate Moore minimization + sound prime right-suffix factoring (R1/R2/R3).
  //    Each rewrite strictly decreases the norm multiset of active nonterminals.
  let gnf = gcAndMinimizeGnf(rootSeq, binNodes);
  for (let iter = 0; iter < MAX_GNF_FACTOR_ITERS; iter++) {
    let rewrote = false;
    const count = gnf.nodes.length;
    for (let id = 0; id < count; id++) {
      const { b0, b1 } = gnf.nodes[id];

      // R1: Single-branch peel (0·α => P_0·α, 1·α => P_1·α)
      if (b0 !== null && b0.length > 0 && b1 === null) {
        const p0Id = gnf.nodes.length;
        gnf.nodes.push({ b0: [], b1: null });
        const rep = [p0Id, ...b0];
        gnf.root = substGnfSeq(gnf.root, id, rep);
        for (let j = 0; j < p0Id; j++) {
          if (j === id) continue;
          gnf.nodes[j].b0 = substGnfSeq(gnf.nodes[j].b0, id, rep);
          gnf.nodes[j].b1 = substGnfSeq(gnf.nodes[j].b1, id, rep);
        }
        gnf = gcAndMinimizeGnf(gnf.root, gnf.nodes);
        rewrote = true;
        break;
      }
      if (b1 !== null && b1.length > 0 && b0 === null) {
        const p1Id = gnf.nodes.length;
        gnf.nodes.push({ b0: null, b1: [] });
        const rep = [p1Id, ...b1];
        gnf.root = substGnfSeq(gnf.root, id, rep);
        for (let j = 0; j < p1Id; j++) {
          if (j === id) continue;
          gnf.nodes[j].b0 = substGnfSeq(gnf.nodes[j].b0, id, rep);
          gnf.nodes[j].b1 = substGnfSeq(gnf.nodes[j].b1, id, rep);
        }
        gnf = gcAndMinimizeGnf(gnf.root, gnf.nodes);
        rewrote = true;
        break;
      }

      if (b0 !== null && b1 !== null && b0.length > 0 && b1.length > 0) {
        const last0 = b0[b0.length - 1];
        const last1 = b1[b1.length - 1];

        // R2: Common right suffix (0·β0·S ∪ 1·β1·S => A'·S)
        if (last0 === last1 && last0 !== id) {
          const suffixId = last0;
          const newId = gnf.nodes.length;
          const rep = [newId, suffixId];
          const newB0 = substGnfSeq(b0.slice(0, -1), id, rep);
          const newB1 = substGnfSeq(b1.slice(0, -1), id, rep);
          gnf.nodes.push({ b0: newB0, b1: newB1 });
          gnf.root = substGnfSeq(gnf.root, id, rep);
          for (let j = 0; j < newId; j++) {
            if (j === id) continue;
            gnf.nodes[j].b0 = substGnfSeq(gnf.nodes[j].b0, id, rep);
            gnf.nodes[j].b1 = substGnfSeq(gnf.nodes[j].b1, id, rep);
          }
          gnf = gcAndMinimizeGnf(gnf.root, gnf.nodes);
          rewrote = true;
          break;
        }

        // R3: Self-recursive common right suffix (0·β0·A ∪ 1·β1·S => A'·S)
        if (last0 === id && last1 !== id) {
          const suffixId = last1;
          const newId = gnf.nodes.length;
          const rep = [newId, suffixId];
          const newB0 = [...substGnfSeq(b0.slice(0, -1), id, rep), newId];
          const newB1 = substGnfSeq(b1.slice(0, -1), id, rep);
          gnf.nodes.push({ b0: newB0, b1: newB1 });
          gnf.root = substGnfSeq(gnf.root, id, rep);
          for (let j = 0; j < newId; j++) {
            if (j === id) continue;
            gnf.nodes[j].b0 = substGnfSeq(gnf.nodes[j].b0, id, rep);
            gnf.nodes[j].b1 = substGnfSeq(gnf.nodes[j].b1, id, rep);
          }
          gnf = gcAndMinimizeGnf(gnf.root, gnf.nodes);
          rewrote = true;
          break;
        }
        if (last1 === id && last0 !== id) {
          const suffixId = last0;
          const newId = gnf.nodes.length;
          const rep = [newId, suffixId];
          const newB0 = substGnfSeq(b0.slice(0, -1), id, rep);
          const newB1 = [...substGnfSeq(b1.slice(0, -1), id, rep), newId];
          gnf.nodes.push({ b0: newB0, b1: newB1 });
          gnf.root = substGnfSeq(gnf.root, id, rep);
          for (let j = 0; j < newId; j++) {
            if (j === id) continue;
            gnf.nodes[j].b0 = substGnfSeq(gnf.nodes[j].b0, id, rep);
            gnf.nodes[j].b1 = substGnfSeq(gnf.nodes[j].b1, id, rep);
          }
          gnf = gcAndMinimizeGnf(gnf.root, gnf.nodes);
          rewrote = true;
          break;
        }
      }
    }
    if (!rewrote) break;
  }

  return JSON.stringify({
    root: gnf.root,
    nodes: gnf.nodes.map((node) => [node.b0, node.b1])
  });
}

/**
 * Sound bit-level `s`-language equivalence predicate over closed schemas or
 * residual node lists (`L(p1, nodes1) == L(p2, nodes2) ⊆ {0,1}*`).
 */
export function wireLanguagesEqual(p1, nodes1 = [0], p2, nodes2 = [0]) {
  if (p1 === p2) {
    if (nodes1 === nodes2) return true;
    if (
      Array.isArray(nodes1) &&
      Array.isArray(nodes2) &&
      nodes1.length === nodes2.length &&
      nodes1.every((v, idx) => v === nodes2[idx])
    ) {
      return true;
    }
  }
  return wireLanguageKey(p1, nodes1) === wireLanguageKey(p2, nodes2);
}

// --- Wire Layout Helpers ---

export function isUnitSchema(plist, nodeId = 0) {
  const node = plist[nodeId];
  return node[0] === "closed-product" && node[1].length === 0;
}

export function unionTagInfo(plist, nodeId, label) {
  const node = plist[nodeId];
  if (!node || (node[0] !== "closed-union" && node[0] !== "open-union")) return null;
  const edges = node[1];
  const ordinal = edges.findIndex(([l]) => l === label);
  if (ordinal < 0) return null;
  return {
    ordinal,
    width: choiceWidth(edges.length),
    targetId: edges[ordinal][1],
    tagCount: edges.length
  };
}

export function unionOrdinalInfo(plist, nodeId, ordinal) {
  const node = plist[nodeId];
  if (!node || (node[0] !== "closed-union" && node[0] !== "open-union")) return null;
  const edges = node[1];
  if (ordinal < 0 || ordinal >= edges.length) return null;
  return {
    label: edges[ordinal][0],
    targetId: edges[ordinal][1],
    width: choiceWidth(edges.length),
    tagCount: edges.length
  };
}

export function productFields(plist, nodeId = 0) {
  const node = plist[nodeId];
  if (!node || (node[0] !== "closed-product" && node[0] !== "open-product")) return null;
  return node[1].map(([label, targetId]) => ({ label, targetId }));
}

export function productFieldInfo(plist, nodeId, label) {
  const fields = productFields(plist, nodeId);
  if (!fields) return null;
  const idx = fields.findIndex((f) => f.label === label);
  if (idx < 0) return null;
  return { index: idx, label, targetId: fields[idx].targetId, fields };
}

/**
 * Convert a concrete closed property-list graph back into clean kTVM schema
 * declarations (`$prefix_0`, ...) plus a root schema expression.
 */
export function plistToSchemaAst(plist, namePrefix = "$S") {
  const min = mooreMinimize(plist, 0).plist;
  // Detect which nodes are referenced recursively (or multiple times) so we emit clean named decls.
  const inDegree = new Int32Array(min.length);
  const isCycleTarget = new Uint8Array(min.length);
  const state = new Int8Array(min.length);

  function mark(u) {
    state[u] = 1;
    for (const [, v] of min[u][1]) {
      inDegree[v]++;
      if (state[v] === 1) isCycleTarget[v] = 1;
      else if (state[v] === 0) mark(v);
    }
    state[u] = 2;
  }
  mark(0);

  const decls = [];
  const nameOf = new Map();
  let seq = 0;
  for (let i = 0; i < min.length; i++) {
    const [kind, edges] = min[i];
    if (kind === "closed-product" && edges.length === 0) continue; // inline `unit`
    if (isCycleTarget[i] || inDegree[i] > 1 || i === 0) {
      nameOf.set(i, seq === 0 ? namePrefix : `${namePrefix}_${seq}`);
      seq++;
    }
  }

  function buildExpr(i, inlineSelf) {
    const [kind, edges] = min[i];
    if (kind === "closed-product" && edges.length === 0) return S.unit();
    if (!inlineSelf && nameOf.has(i)) return S.ref(nameOf.get(i));
    const fields = edges.map(([label, t]) => ({ label, schema: buildExpr(t, false) }));
    if (kind === "closed-product") return S.product(fields);
    if (kind === "closed-union") return S.union(fields);
    if (kind === "open-product") return S.openProduct(fields);
    if (kind === "open-union") return S.openUnion(fields);
    return S.any();
  }

  for (const [nodeId, name] of nameOf.entries()) {
    decls.push({ name, params: [], expr: buildExpr(nodeId, true) });
  }
  const rootExpr = nameOf.has(0) ? S.ref(nameOf.get(0)) : buildExpr(0, true);
  return { decls, rootExpr, plist: min };
}

/**
 * Unify a polymorphic kTVM-P contract expression against a concrete closed
 * k-wire property-list graph `concretePlist`.
 *
 * Returns `Map<paramName, concreteSubPlist>` binding every schema parameter
 * `$X` in `paramSet`, or throws `KTVMSchemaError` on any structural contradiction.
 */
export function unifyContractWithConcrete(contractExpr, schemaDecls, paramNames, concretePlist, concreteRootId = 0) {
  if (!isClosedPlist(concretePlist)) {
    throw new KTVMSchemaError("Input envelope schema must be a closed concrete k-wire pattern graph");
  }
  const declMap = schemaDecls instanceof Map
    ? schemaDecls
    : new Map((schemaDecls || []).map((d) => [d.name, d]));
  const paramSet = new Set(paramNames || []);
  const bindings = new Map(); // $X -> minimized concrete subPlist
  const visited = new Set();

  function unify(cExpr, localEnv, nodeId) {
    const resolved = substituteSchemaExpr(cExpr, localEnv);
    const cNode = concretePlist[nodeId];
    if (!cNode) throw new KTVMSchemaError(`Invalid concrete schema node ${nodeId}`);
    const [cKind, cEdges] = cNode;

    // Schema parameter `$X`
    if (resolved.kind === "ref" && (!resolved.args || resolved.args.length === 0) && paramSet.has(resolved.name)) {
      const candidate = mooreMinimize(concretePlist, nodeId).plist;
      if (bindings.has(resolved.name)) {
        const prev = bindings.get(resolved.name);
        // Verify compatibility via K's pattern intersection and Moore equivalence
        try {
          const inter = intersectPropertyListPatterns(prev, candidate);
          const mPrev = mooreKey(prev, 0);
          const mCand = mooreKey(candidate, 0);
          const mInter = mooreKey(inter, 0);
          if (mPrev !== mCand || mInter !== mPrev) {
            throw new KTVMSchemaError(
              `Conflicting bindings for schema parameter '${resolved.name}'`
            );
          }
        } catch (err) {
          if (err instanceof KTVMSchemaError) throw err;
          throw new KTVMSchemaError(
            `Incompatible bindings for schema parameter '${resolved.name}': ${err.message}`
          );
        }
      } else {
        bindings.set(resolved.name, candidate);
      }
      return;
    }

    if (resolved.kind === "any") {
      return;
    }

    if (resolved.kind === "unit") {
      if (cKind !== "closed-product" || cEdges.length !== 0) {
        throw new KTVMSchemaError(`Expected 'unit', got '${cKind}' with ${cEdges.length} edges`);
      }
      return;
    }

    // Named schema reference (possibly recursive & parameterized)
    if (resolved.kind === "ref") {
      const decl = declMap.get(resolved.name);
      if (!decl) {
        throw new KTVMSchemaError(`Unknown schema '${resolved.name}'`);
      }
      const args = resolved.args || [];
      if (args.length !== (decl.params || []).length) {
        throw new KTVMSchemaError(
          `Schema '${resolved.name}' expects ${(decl.params || []).length} args, got ${args.length}`
        );
      }
      const visitKey = `${exprStructuralKey(resolved)}@${nodeId}`;
      if (visited.has(visitKey)) return;
      visited.add(visitKey);

      const nextEnv = new Map();
      for (let i = 0; i < args.length; i++) {
        nextEnv.set(decl.params[i], args[i]);
      }
      unify(decl.expr, nextEnv, nodeId);
      return;
    }

    // Products
    if (resolved.kind === "product" || resolved.kind === "open_product") {
      if (cKind !== "closed-product") {
        throw new KTVMSchemaError(`Expected product schema, got '${cKind}'`);
      }
      const cMap = new Map(cEdges);
      const reqFields = resolved.fields || [];
      if (resolved.kind === "product" && reqFields.length !== cEdges.length) {
        throw new KTVMSchemaError(
          `Closed product arity mismatch: contract has ${reqFields.length} fields, input has ${cEdges.length}`
        );
      }
      for (const f of reqFields) {
        if (!cMap.has(f.label)) {
          throw new KTVMSchemaError(`Input product is missing required field '${f.label}'`);
        }
        unify(f.schema, localEnv, cMap.get(f.label));
      }
      return;
    }

    // Unions
    if (resolved.kind === "union" || resolved.kind === "open_union") {
      if (cKind !== "closed-union") {
        throw new KTVMSchemaError(`Expected union schema, got '${cKind}'`);
      }
      const cMap = new Map(cEdges);
      const contractMap = new Map((resolved.fields || []).map((f) => [f.label, f.schema]));
      if (resolved.kind === "union") {
        // Every tag in input must be accepted by closed union contract; for exact closed-union
        // contract, check exact tag set match (consistent with k-wire closed union).
        for (const [label] of cEdges) {
          if (!contractMap.has(label)) {
            throw new KTVMSchemaError(`Input union carries unhandled tag '${label}'`);
          }
        }
        if (contractMap.size !== cEdges.length) {
          throw new KTVMSchemaError(
            `Closed union tag set mismatch: contract expects [${[...contractMap.keys()].join(", ")}], input has [${cEdges.map(([l]) => l).join(", ")}]`
          );
        }
      } else {
        // open_union: contract tags present in input must unify; intersection must be non-empty
        // if contract has tags, at least compatible kinds.
      }
      for (const [label, targetId] of cEdges) {
        if (contractMap.has(label)) {
          unify(contractMap.get(label), localEnv, targetId);
        }
      }
      return;
    }

    throw new KTVMSchemaError(`Unsupported contract kind '${resolved.kind}'`);
  }

  unify(contractExpr, new Map(), concreteRootId);
  return bindings;
}

/**
 * Intersect two concrete or open property-list patterns using K's canonical
 * `intersectPropertyListPatterns`, converting errors into `KTVMSchemaError`.
 */
export function intersectSchemas(leftPlist, rightPlist) {
  try {
    return canonicalizePlistOrder(intersectPropertyListPatterns(leftPlist, rightPlist), 0);
  } catch (err) {
    throw new KTVMSchemaError(err.message);
  }
}

/**
 * Compute the constant payload bit-width of a closed property-list graph rooted
 * at `rootId`, or return `-1` if variable-width, cyclic, or uninhabited (`union {}`).
 */
export function fixedSchemaBitWidth(plist, rootId = 0) {
  if (!Array.isArray(plist) || rootId < 0 || rootId >= plist.length) return -1;
  const state = new Uint8Array(plist.length); // 0=unvisited, 1=visiting, 2=done
  const widths = new Int32Array(plist.length).fill(-1);

  function solve(id) {
    if (state[id] === 2) return widths[id];
    if (state[id] === 1) return -1;
    state[id] = 1;
    const node = plist[id];
    let result = -1;
    if (Array.isArray(node) && Array.isArray(node[1])) {
      const [kind, edges] = node;
      if (kind === "closed-product" || kind === "open-product") {
        let sum = 0;
        for (const [, target] of edges) {
          const cw = solve(target);
          if (cw < 0 || sum + cw > 0x3fffffff) {
            sum = -1;
            break;
          }
          sum += cw;
        }
        result = sum;
      } else if ((kind === "closed-union" || kind === "open-union") && edges.length > 0) {
        const tagBits = choiceWidth(edges.length);
        let common = -2;
        for (const [, target] of edges) {
          const cw = solve(target);
          if (cw < 0 || (common !== -2 && cw !== common)) {
            common = -1;
            break;
          }
          common = cw;
        }
        if (common >= 0 && tagBits + common <= 0x3fffffff) {
          result = tagBits + common;
        }
      }
    }
    state[id] = 2;
    widths[id] = result;
    return result;
  }

  return solve(rootId);
}
