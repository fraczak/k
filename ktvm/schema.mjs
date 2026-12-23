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
    case "open_product":
    case "union":
    case "open_union":
      return {
        kind: expr.kind,
        fields: expr.fields.map((f) => ({ label: f.label, schema: substituteSchemaExpr(f.schema, env) }))
      };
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
      const sorted = [...expr.fields].sort(byLabel);
      return `${expr.kind}(${sorted.map((f) => `${JSON.stringify(f.label)}:${exprStructuralKey(f.schema)}`).join(",")})`;
    }
    default:
      throw new Error(`Unknown schema expr kind: ${expr.kind}`);
  }
}

const byLabel = (a, b) => compareLabels(a.label, b.label);

const toDeclMap = (schemaDecls) =>
  (schemaDecls instanceof Map ? schemaDecls : new Map((schemaDecls || []).map((d) => [d.name, d])));

/** Bindings of the parameters of `decl` for the arguments of the reference `ref`. */
function bindSchemaArgs(decl, ref) {
  const params = decl.params || [];
  const args = ref.args || [];
  if (args.length !== params.length) {
    throw new KTVMSchemaError(`Schema '${ref.name}' expects ${params.length} args, got ${args.length}`);
  }
  return new Map(params.map((param, i) => [param, args[i]]));
}

/**
 * Compile a closed (or open, if allowOpen=true) kTVM schema expression against
 * a map of schema declarations into a canonical k-wire property-list graph.
 */
export function compileSchemaExprToPlist(expr, schemaDecls, { paramBindings = new Map(), allowOpen = false } = {}) {
  const declMap = toDeclMap(schemaDecls);
  const nodes = [];
  const memo = new Map();

  function visit(curExpr, env, expandingRefs = new Set()) {
    const resolved = substituteSchemaExpr(curExpr, env);
    if (resolved.kind !== "ref") return addNode(resolved, env);
    const decl = declMap.get(resolved.name);
    if (!decl) {
      if (allowOpen) return nodes.push(["any", []]) - 1;
      throw new KTVMSchemaError(`Unresolved schema reference '${resolved.name}'`);
    }
    const nextEnv = bindSchemaArgs(decl, resolved);
    const key = `${resolved.name}[${(resolved.args || []).map(exprStructuralKey).join(",")}]`;
    if (memo.has(key)) return memo.get(key);
    if (expandingRefs.has(key)) {
      throw new KTVMSchemaError(`Unguarded direct schema cycle on '${resolved.name}'`);
    }

    const body = substituteSchemaExpr(decl.expr, nextEnv);
    if (body.kind !== "ref") return addNode(body, nextEnv, key);
    const id = visit(body, nextEnv, new Set([...expandingRefs, key]));
    memo.set(key, id);
    return id;
  }

  /** Reserve the node BEFORE descending into its edges, to tie recursive knots. */
  function addNode(resolved, env, key = null) {
    const id = nodes.push(null) - 1;
    if (key !== null) memo.set(key, id);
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
      case "open_product":
      case "open_union":
        if (!allowOpen) {
          throw new KTVMSchemaError(`Open schema '${resolved.kind}' is not allowed in concrete mono kTVM`);
        }
      // falls through
      case "product":
      case "union": {
        const kind = resolved.kind.startsWith("open_") ? resolved.kind.replace("_", "-") : `closed-${resolved.kind}`;
        return [kind, [...resolved.fields].sort(byLabel).map((f) => [f.label, visit(f.schema, env)])];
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

/** Number the items `0..n-1` by signature, in the order in which the signatures first occur. */
function classify(n, signatureOf) {
  const classOf = new Map();
  const cls = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const signature = signatureOf(i);
    let known = classOf.get(signature);
    if (known === undefined) {
      known = classOf.size;
      classOf.set(signature, known);
    }
    cls[i] = known;
  }
  return { cls, count: classOf.size };
}

/**
 * Split the items `0..n-1` into classes by `initialSignature(i)`, then by `signature(i, cls)` until
 * nothing changes. Returns the class of each item and the first item of each class.
 */
function refineClasses(n, initialSignature, signature) {
  let current = classify(n, initialSignature);
  let count;
  do {
    const { cls } = current;
    count = current.count;
    current = classify(n, (i) => `${cls[i]}:${signature(i, cls)}`);
  } while (current.count !== count);
  const firstOf = [];
  current.cls.forEach((c, i) => {
    firstOf[c] ??= i;
  });
  return { cls: current.cls, firstOf };
}

/**
 * Compute the Moore minimal bisimulation quotient of a property-list graph
 * rooted at `rootId`, returning both the minimized plist and a unique canonical
 * string key (`S1 ≡ S2  <=>  mooreKey(S1) === mooreKey(S2)`).
 */
export function mooreMinimize(plist, rootId = 0) {
  const sub = canonicalizePlistOrder(plist, rootId);
  const { cls, firstOf } = refineClasses(
    sub.length,
    (i) => `${sub[i][0]}|${sub[i][1].map(([l]) => JSON.stringify(l)).join(",")}`,
    (i, classes) => sub[i][1].reduce((text, [, t]) => `${text},${classes[t]}`, "")
  );
  // Build representative graph over classes and re-order canonically from root's class
  const quotient = firstOf.map((i) => [sub[i][0], sub[i][1].map(([l, t]) => [l, cls[t]])]);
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

/** Normalize `nodes` and look up the edges of the `closed-union` at its head, or the `reason` it has none. */
function headUnion(plist, nodes) {
  const norm = normalizeNodeList(plist, nodes);
  if (norm.length === 0) return { reason: "node list is already complete (empty)" };
  const headNodeId = norm[0];
  const node = plist[headNodeId];
  if (!node || node[0] !== "closed-union") {
    return { reason: `expected closed-union at node ${headNodeId}, got '${node ? node[0] : "missing"}'` };
  }
  return { norm, headNodeId, edges: node[1] };
}

/**
 * Advance a residual node list across one union tag ordinal `ordinal`.
 * Normalizes leading products/units before checking the head `closed-union`,
 * and normalizes the resulting suffix node list.
 */
export function stepNodeListTag(plist, nodes, ordinal) {
  const { reason, norm, headNodeId, edges } = headUnion(plist, nodes);
  if (reason) return { ok: false, reason };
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
  const { reason, norm, headNodeId, edges } = headUnion(plist, nodes);
  if (reason) return { ok: false, reason };
  const ordinal = edges.findIndex(([l]) => l === label);
  if (ordinal < 0) {
    return { ok: false, reason: `unknown union tag '${label}' at node ${headNodeId}` };
  }
  return stepNodeListTag(plist, norm, ordinal);
}

// --- Bit-Level s-Language Wire Equivalence (Binary GNF + Prime Suffix Factoring) ---

const WIRE_LANG_KEY_CACHE = new WeakMap();
const MAX_GNF_FLAT_LEN = 65536;
const MAX_GNF_FACTOR_ITERS = 1024;

// A grammar is `{ root, nodes }`: `root` is a sequence of node ids, and each node `{ b0, b1 }` holds the
// sequences that follow a 0 and a 1 bit, or null for a bit that cannot come.

const mapNode = ({ b0, b1 }, mapSeq) => ({ b0: b0 && mapSeq(b0), b1: b1 && mapSeq(b1) });

function canonicalizeGnfDfs(rootSeq, nodes) {
  const idMap = new Map();
  const outNodes = [];

  function visit(oldId) {
    if (idMap.has(oldId)) return idMap.get(oldId);
    const newId = outNodes.length;
    idMap.set(oldId, newId);
    outNodes.push(null);
    outNodes[newId] = mapNode(nodes[oldId], (seq) => seq.map(visit));
    return newId;
  }

  return { root: rootSeq.map(visit), nodes: outNodes };
}

function gcAndMinimizeGnf(rootSeq, nodes) {
  const reach = canonicalizeGnfDfs(rootSeq, nodes);
  const signature = (i, seqKey) => {
    const { b0, b1 } = reach.nodes[i];
    return `${b0 === null ? "X" : seqKey(b0)}|${b1 === null ? "X" : seqKey(b1)}`;
  };
  const { cls, firstOf } = refineClasses(
    reach.nodes.length,
    (i) => signature(i, (seq) => seq.length),
    (i, classes) => signature(i, (seq) => seq.map((t) => classes[t]).join(","))
  );
  const toClasses = (seq) => seq.map((t) => cls[t]);
  return canonicalizeGnfDfs(toClasses(reach.root), firstOf.map((i) => mapNode(reach.nodes[i], toClasses)));
}

/**
 * Factor node `id` of a grammar with one of the prime right-suffix rules. Returns a new node, which gets
 * the id `newId`, and the sequence that replaces every use of `id`, or null when no rule applies.
 */
function factorGnfNode({ nodes }, id) {
  const { b0, b1 } = nodes[id];
  const newId = nodes.length;

  // R1: Single-branch peel (0·α => P_0·α, 1·α => P_1·α)
  if (b0 === null || b1 === null) {
    const rest = b0 ?? b1;
    return rest?.length > 0 ? { node: { b0: b0 && [], b1: b1 && [] }, replacement: [newId, ...rest] } : null;
  }
  if (b0.length === 0 || b1.length === 0) return null;

  // R2: Common right suffix (0·β0·S ∪ 1·β1·S => A'·S)
  // R3: Self-recursive common right suffix (0·β0·A ∪ 1·β1·S => A'·S)
  const last0 = b0.at(-1);
  const last1 = b1.at(-1);
  const suffixId = last0 === id ? last1 : last0;
  if (suffixId === id || (last0 !== last1 && last0 !== id && last1 !== id)) return null;
  const replacement = [newId, suffixId];
  const dropSuffix = (seq) => {
    const head = substGnfSeq(seq.slice(0, -1), id, replacement);
    return seq.at(-1) === id ? [...head, newId] : head;
  };
  return { node: mapNode(nodes[id], dropSuffix), replacement };
}

function substGnfSeq(seq, targetId, replacement) {
  if (!seq.includes(targetId)) return seq;
  return seq.flatMap((t) => (t === targetId ? replacement : t));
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
  if (!WIRE_LANG_KEY_CACHE.has(plist)) WIRE_LANG_KEY_CACHE.set(plist, new Map());
  const keyByRoot = WIRE_LANG_KEY_CACHE.get(plist);
  if (keyByRoot.has(nodes)) return keyByRoot.get(nodes);

  const initList = coerceNodeList(nodes);
  for (const id of initList) {
    if (!Number.isInteger(id) || id < 0 || id >= plist.length) {
      throw new KTVMSchemaError(`Invalid schema node id ${id}`);
    }
  }

  const key = computeWireLanguageKey(plist, initList);
  if (typeof nodes === "number") keyByRoot.set(nodes, key);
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

  /** Least set of nodes that `holds(node, set)` accepts, as a mask. */
  const leastFixpoint = (holds) => {
    const set = new Uint8Array(raw.length);
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < raw.length; i++) {
        if (set[i] || !holds(raw[i], set)) continue;
        set[i] = 1;
        changed = true;
      }
    }
    return set;
  };

  // 2. Least fixed point for productive nodes (L(v) ≠ ∅).
  const productive = leastFixpoint((node, set) =>
    (node.kind === "PROD" ? node.children.every((c) => set[c]) : node.kind === "BIN" && (set[node.left] || set[node.right]))
  );
  if (!initList.every((id) => productive[id])) return "EMPTY";

  // 3. Least fixed point for unit-only nodes (L(v) = {ε}).
  //    Because closed k-wire languages are prefix-free, ε ∈ L(v) <=> L(v) = {ε}.
  const isEps = leastFixpoint((node, set) => node.kind === "PROD" && node.children.every((c) => set[c]));

  // 4. Flatten productive PROD nodes into Greibach Normal Form (GNF) lists of
  //    BIN nonterminals. Every productive PROD has strictly decreasing
  //    productivity rank to its children, so flattening is acyclic.
  const binIds = new Map(); // raw id of each BIN nonterminal in use -> its index in `binNodes`
  const flatMemo = new Map();

  /** The BIN nonterminals that `rawId` stands for, or null when it is not productive. */
  function flattenToBins(rawId) {
    if (!productive[rawId]) return null;
    if (isEps[rawId]) return [];
    if (flatMemo.has(rawId)) return flatMemo.get(rawId);
    const node = raw[rawId];
    let out = [];
    if (node.kind === "BIN") {
      if (!binIds.has(rawId)) binIds.set(rawId, binIds.size);
      out = [binIds.get(rawId)];
    } else {
      for (const child of node.children) {
        const part = flattenToBins(child);
        if (out.length + part.length > MAX_GNF_FLAT_LEN) {
          throw new KTVMSchemaError("Schema product expansion exceeded wireLanguageKey limit");
        }
        for (const bin of part) out.push(bin);
      }
    }
    flatMemo.set(rawId, out);
    return out;
  }

  const rootSeq = initList.flatMap((id) => flattenToBins(id));
  if (rootSeq.length === 0) return "EPS";

  const binNodes = [];
  // `binIds` grows while the children are flattened
  for (const rawId of binIds.keys()) {
    binNodes.push({ b0: flattenToBins(raw[rawId].left), b1: flattenToBins(raw[rawId].right) });
  }

  // 5. Iterate Moore minimization + sound prime right-suffix factoring (R1/R2/R3).
  //    Each rewrite strictly decreases the norm multiset of active nonterminals.
  let gnf = gcAndMinimizeGnf(rootSeq, binNodes);
  for (let iter = 0; iter < MAX_GNF_FACTOR_ITERS; iter++) {
    let factored = null;
    let id = -1;
    while (!factored && ++id < gnf.nodes.length) factored = factorGnfNode(gnf, id);
    if (!factored) break;
    const replaceUses = (seq) => substGnfSeq(seq, id, factored.replacement);
    const nodes = gnf.nodes.map((node, j) => (j === id ? node : mapNode(node, replaceUses)));
    gnf = gcAndMinimizeGnf(replaceUses(gnf.root), [...nodes, factored.node]);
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

function unionEdges(plist, nodeId) {
  const node = plist[nodeId];
  return node && (node[0] === "closed-union" || node[0] === "open-union") ? node[1] : [];
}

export function unionTagInfo(plist, nodeId, label) {
  const edges = unionEdges(plist, nodeId);
  const ordinal = edges.findIndex(([l]) => l === label);
  if (ordinal < 0) return null;
  return { ordinal, width: choiceWidth(edges.length), targetId: edges[ordinal][1], tagCount: edges.length };
}

export function unionOrdinalInfo(plist, nodeId, ordinal) {
  const edges = unionEdges(plist, nodeId);
  if (ordinal < 0 || ordinal >= edges.length) return null;
  const [label, targetId] = edges[ordinal];
  return { label, targetId, width: choiceWidth(edges.length), tagCount: edges.length };
}

export function productFields(plist, nodeId = 0) {
  const node = plist[nodeId];
  if (!node || (node[0] !== "closed-product" && node[0] !== "open-product")) return null;
  return node[1].map(([label, targetId]) => ({ label, targetId }));
}

export function productFieldInfo(plist, nodeId, label) {
  const fields = productFields(plist, nodeId) || [];
  const index = fields.findIndex((f) => f.label === label);
  return index < 0 ? null : { index, label, targetId: fields[index].targetId, fields };
}

/** Schema expression for a property-list node of `kind`. */
export function schemaExprOfKind(kind, fields) {
  switch (kind) {
    case "closed-product": return fields.length === 0 ? S.unit() : S.product(fields);
    case "open-product": return S.openProduct(fields);
    case "closed-union": return S.union(fields);
    case "open-union": return S.openUnion(fields);
    default: return S.any();
  }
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

  const nameOf = new Map();
  for (let i = 0; i < min.length; i++) {
    if (isUnitSchema(min, i)) continue; // inline `unit`
    if (isCycleTarget[i] || inDegree[i] > 1 || i === 0) {
      nameOf.set(i, nameOf.size === 0 ? namePrefix : `${namePrefix}_${nameOf.size}`);
    }
  }

  function buildExpr(i, inlineSelf = false) {
    if (!inlineSelf && nameOf.has(i)) return S.ref(nameOf.get(i));
    const [kind, edges] = min[i];
    return schemaExprOfKind(kind, edges.map(([label, t]) => ({ label, schema: buildExpr(t) })));
  }

  const decls = [...nameOf].map(([nodeId, name]) => ({ name, params: [], expr: buildExpr(nodeId, true) }));
  return { decls, rootExpr: buildExpr(0), plist: min };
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
  const declMap = toDeclMap(schemaDecls);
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
          if (!schemasEquivalent(prev, 0, candidate, 0) || !schemasEquivalent(inter, 0, prev, 0)) {
            throw new KTVMSchemaError(`Conflicting bindings for schema parameter '${resolved.name}'`);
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
      const nextEnv = bindSchemaArgs(decl, resolved);
      const visitKey = `${exprStructuralKey(resolved)}@${nodeId}`;
      if (visited.has(visitKey)) return;
      visited.add(visitKey);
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
      }
      // open_union: contract tags present in input must unify; the others are ignored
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
