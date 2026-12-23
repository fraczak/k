/**
 * KIR-P -> kTVM-P / concrete kTVM Lowering Compiler.
 *
 * Implements Milestone 2 (DOCS/KTVM_SPEC.md §11.1):
 *   - Consumes canonical `KIR-P` (`objectToKIRP(obj)`) or a `k-object` directly.
 *   - Lowers all 11 KIR-P expression ops (`identity`, `empty`, `filter`, `code`,
 *     `dot`, `div`, `vid`, `ref`, `comp`, `product`, `union`) plus identity
 *     intrinsics (`_log!`).
 *   - Performs:
 *       * Exact `KIR-P` pattern-graph unification against concrete closed `k-wire`
 *         envelopes (with `KTVMSchemaError` on structural contradiction and clean
 *         fallback signaling for non-converged recursive relations).
 *       * Product `demux`-hoisting & common leading `match /tag`-hoisting so
 *         K's let-free `{ .xs /cons .cdr ..., .xs /cons .car ... }` compiles into
 *         single-pass zero-tee streaming `kTVM` networks.
 *       * Leading-guard prefix-disjoint analysis routing disjoint `union`s to
 *         zero-buffering `switch` and overlapping/backtracking `union`s to `spec`.
 *       * Static `isBranchingRecursive` SCC analysis inserting `after %tok`
 *         sequential sibling settlement on branching tree recursion.
 *       * Static validation via `validateModule` (always-on).
 */

import codes from "../codes.mjs";
import { isIdentityIntrinsic, isIntrinsic, unsupportedIntrinsic } from "../intrinsics.mjs";
import {
  objectToKIRP, relationPatternPropertyList, relationSourceHash, retypeObjectRelationForBackend
} from "../kir.mjs";
import { KTVMSchemaError, S, createModule } from "./ast.mjs";
import { reachableFrom } from "./call-graph.mjs";
import {
  compareLabels,
  isClosedPlist,
  isUnitSchema,
  mooreMinimize,
  plistToSchemaAst,
  productFieldInfo,
  productFields,
  schemaExprOfKind,
  schemasEquivalent,
  subPlist,
  unionTagInfo
} from "./schema.mjs";
import { validateModule } from "./validator.mjs";
import { executeKTVM, executeKTVMWire } from "./vm.mjs";
import { splitEnvelopedWire } from "./wire.mjs";

const UNIT_PLIST = [["closed-product", []]];

function sanitizeIdent(raw, fallback = "r") {
  const s = String(raw || "")
    .replace(/^@/, "")
    .replace(/[^A-Za-z0-9_]/g, "_")
    .replace(/^_+/, "");
  if (!s) return fallback;
  return /^[A-Za-z_]/.test(s) ? s.slice(0, 32) : `r_${s.slice(0, 30)}`;
}

function normalizeKIR(kirOrObject) {
  if (!kirOrObject || typeof kirOrObject !== "object") {
    throw new Error("kTVM lowering requires a KIR-P or k-object");
  }
  if (kirOrObject.format === "k-ir" && kirOrObject.layer === "KIR-P") {
    return { kir: kirOrObject, sourceObject: null };
  }
  if (kirOrObject.format === "k-object") {
    return {
      kir: objectToKIRP(kirOrObject, { includeRelationOrigins: true }),
      sourceObject: kirOrObject
    };
  }
  throw new Error(`Unsupported input format for kTVM lowering: '${kirOrObject.format}'`);
}

function makeCodeLookup(kir) {
  const table = kir.codes || {};
  return (hash) => {
    let cur = table[hash] || codes.find(hash);
    const seen = new Set([hash]);
    while (cur && cur.code === "ref" && cur.ref) {
      if (seen.has(cur.ref)) break;
      seen.add(cur.ref);
      cur = table[cur.ref] || codes.find(cur.ref);
    }
    return cur || null;
  };
}

function resolveRelHash(kir, name) {
  if (!name) return null;
  if (kir.rels?.[name]) return name;
  const alias = kir.relAlias?.[name];
  if (alias && kir.rels?.[alias]) return alias;
  if (alias) {
    for (const k of Object.keys(kir.rels || {})) {
      if (kir.relAlias?.[k] === alias) return k;
    }
  }
  return null;
}

function buildDisplayNameMap(kir) {
  const map = new Map();
  for (const [alias, hash] of Object.entries(kir.relAlias || {})) {
    if (!map.has(hash)) map.set(hash, alias);
  }
  return map;
}

// --- Mutable Local Pattern Graph for KIR-P Relation Unification ---

class LocalPatternGraph {
  constructor(kirPatternGraph, findCode) {
    this.findCode = findCode;
    this.nodes = []; // { kind, edges: Map<label, targetId> }
    this.parent = []; // union-find parent (-1 if root)
    this.kirIdToLocal = new Map();
    this.codeMemo = new Map();

    const kirNodes = kirPatternGraph?.nodes || [];
    for (const kn of kirNodes) this.kirIdToLocal.set(kn.id, this._newNode("any"));

    for (const kn of kirNodes) {
      const id = this.kirIdToLocal.get(kn.id);
      const node = this.nodes[id];
      if (kn.kind === "type") {
        const def = findCode(kn.code);
        if (!def) {
          throw new KTVMSchemaError(`KIR type node '${kn.code}' missing code definition`);
        }
        node.kind = kindOfCode(def);
        if (!kn.edges?.length) {
          // Expand edges directly from code definition
          this.codeMemo.set(kn.code, id);
          this._importCodeEdges(node, def);
        }
      } else {
        node.kind = kn.kind;
      }
      for (const e of kn.edges || []) node.edges.set(e.label, this.kirIdToLocal.get(e.target));
    }
  }

  _newNode(kind) {
    this.parent.push(-1);
    return this.nodes.push({ kind, edges: new Map() }) - 1;
  }

  _importCode(codeHash, what = "code hash") {
    if (this.codeMemo.has(codeHash)) return this.codeMemo.get(codeHash);
    const def = this.findCode(codeHash);
    if (!def) throw new KTVMSchemaError(`Unknown ${what} '${codeHash}'`);
    const id = this._newNode(kindOfCode(def));
    this.codeMemo.set(codeHash, id);
    this._importCodeEdges(this.nodes[id], def, what);
    return id;
  }

  _importCodeEdges(node, def, what) {
    const targets = def[def.code] || {};
    for (const l of Object.keys(targets).sort(compareLabels)) {
      node.edges.set(l, this._importCode(targets[l], what));
    }
  }

  importConcretePlist(plist, rootId = 0) {
    const idMap = new Map();
    const visit = (oldId) => {
      if (idMap.has(oldId)) return idMap.get(oldId);
      const [kind, edges] = plist[oldId];
      const newId = this._newNode(kind);
      idMap.set(oldId, newId);
      for (const [label, target] of edges) {
        this.nodes[newId].edges.set(label, visit(target));
      }
      return newId;
    };
    return visit(rootId);
  }

  find(id) {
    let cur = id;
    while (this.parent[cur] !== -1) cur = this.parent[cur];
    let x = id;
    while (this.parent[x] !== -1) {
      const p = this.parent[x];
      this.parent[x] = cur;
      x = p;
    }
    return cur;
  }

  /**
   * Unify pattern node `patId` against concrete closed `plist` at `cRoot`,
   * mutating `this` in-place so shared `any` / open nodes become concrete.
   */
  unifyWithConcrete(patId, concretePlist, cRoot = 0, { strictClosedUnion = false } = {}) {
    const visited = new Set();

    const step = (pid, cid) => {
      const rep = this.find(pid);
      const key = `${rep}@${cid}`;
      if (visited.has(key)) return;
      visited.add(key);

      const node = this.nodes[rep];
      const [cKind, cEdges] = concretePlist[cid];
      const cMap = new Map(cEdges);

      if (node.kind === "any") {
        // Bind `any` to concrete subgraph!
        this.parent[rep] = this.importConcretePlist(concretePlist, cid);
        return;
      }

      if (node.kind === "closed-product" || node.kind === "open-product") {
        const isOpen = node.kind === "open-product";
        if (cKind !== "closed-product") {
          throw new KTVMSchemaError(`Expected ${isOpen ? "product for open-product" : "closed-product"}, got ${cKind}`);
        }
        if (!isOpen && node.edges.size !== cEdges.length) {
          throw new KTVMSchemaError(
            `Closed product field mismatch: expected [${[...node.edges.keys()].join(", ")}], got [${cEdges.map(([l]) => l).join(", ")}]`
          );
        }
        for (const [label, tId] of node.edges.entries()) {
          if (!cMap.has(label)) {
            throw new KTVMSchemaError(
              `${isOpen ? "Input product missing required" : "Closed product missing"} field '${label}'`
            );
          }
          step(tId, cMap.get(label));
        }
        // Close to concrete product, adding extra fields from concrete envelope
        node.kind = "closed-product";
        for (const [label, cTarget] of cEdges) {
          if (!node.edges.has(label)) {
            node.edges.set(label, this.importConcretePlist(concretePlist, cTarget));
          }
        }
        return;
      }

      if (node.kind === "closed-union" || node.kind === "open-union") {
        if (cKind !== "closed-union") {
          throw new KTVMSchemaError(`Expected union, got ${cKind}`);
        }
        const inputTags = cEdges.map(([l]) => l);
        const unhandled = inputTags.filter((l) => !node.edges.has(l));
        if (node.kind === "closed-union" && strictClosedUnion && unhandled.length > 0) {
          throw new KTVMSchemaError(
            `Input union carries unhandled tag(s): ${unhandled.join(", ")}`
          );
        }
        if (node.edges.size > 0 && unhandled.length === inputTags.length) {
          throw new KTVMSchemaError(
            `Disjoint ${node.kind} tags: contract [${[...node.edges.keys()].join(", ")}] vs input [${inputTags.join(", ")}]`
          );
        }

        // Unify every shared tag payload
        for (const [label, cTarget] of cEdges) {
          if (node.edges.has(label)) {
            step(node.edges.get(label), cTarget);
          }
        }
        // For `closed-union`, keep its contract tag set intact so a value-derived
        // subtype at one field (e.g. `den = <_>`) never deletes valid tags (`0`, `1`)
        // needed by another field sharing the same closed-union node (`num = <1:<_>>`)!
        if (node.kind === "closed-union") {
          return;
        }
        // For `open-union`: take over the concrete tags
        node.kind = "closed-union";
        node.edges = new Map(cEdges.map(([label, cTarget]) =>
          [label, node.edges.get(label) ?? this.importConcretePlist(concretePlist, cTarget)]
        ));
        return;
      }

      throw new KTVMSchemaError(`Unsupported pattern kind '${node.kind}'`);
    };

    step(patId, cRoot);
  }

  /**
   * Extract a property-list graph rooted at `patId`.
   * If `closeOpenUnions = true`, converts remaining `open-union` nodes (e.g.
   * unannotated variant outputs like `_classify_bits`) into `closed-union`.
   */
  extractPlist(patId, { closeOpenUnions = false } = {}) {
    const remap = new Map();
    const out = [];

    const dfs = (id) => {
      const rep = this.find(id);
      if (remap.has(rep)) return remap.get(rep);
      const node = this.nodes[rep];
      const slot = [closeOpenUnions && node.kind === "open-union" ? "closed-union" : node.kind, []];
      const newId = out.push(slot) - 1;
      remap.set(rep, newId);
      const labels = [...node.edges.keys()].sort(compareLabels);
      slot[1] = labels.map((l) => [l, dfs(node.edges.get(l))]);
      return newId;
    };

    dfs(patId);
    return isClosedPlist(out) ? mooreMinimize(out, 0).plist : out;
  }
}

const kindOfCode = (def) => (def.code === "product" ? "closed-product" : "closed-union");

/** Closed property-list graph of the K code `codeHash`. */
function codeHashToPlist(codeHash, findCode) {
  const graph = new LocalPatternGraph(null, findCode);
  return graph.extractPlist(graph._importCode(codeHash, "K code hash"));
}

// --- Closed Schema Combinators (Join, Composite, Filter) ---

/** Copy the part of `plist` below `id` to the end of `nodes`; `copied` maps the ids that are there already. */
function copyGraph(plist, id, nodes, copied = new Map()) {
  if (copied.has(id)) return copied.get(id);
  const [kind, edges] = plist[id];
  const slot = [kind, []];
  const newId = nodes.push(slot) - 1;
  copied.set(id, newId);
  slot[1] = edges.map(([l, t]) => [l, copyGraph(plist, t, nodes, copied)]);
  return newId;
}

/** Closed product or union (`kind`) of `fieldEntries`: `[{ label, plist }]`. */
function composeClosedPlist(kind, fieldEntries) {
  const edges = [];
  const nodes = [[kind, edges]];
  for (const { label, plist } of fieldEntries) edges.push([label, copyGraph(plist, 0, nodes)]);
  return mooreMinimize(nodes, 0).plist;
}

/**
 * Least upper bound (structural join) of two closed k-wire property-list graphs.
 */
function joinClosedPlists(pA, pB) {
  if (schemasEquivalent(pA, 0, pB, 0)) return pA;
  const nodes = [];
  const pairMemo = new Map();
  const copiedA = new Map();
  const copiedB = new Map();

  function joinNodes(iA, iB) {
    const key = `${iA}|${iB}`;
    if (pairMemo.has(key)) return pairMemo.get(key);
    const [kA, eA] = pA[iA];
    const [kB, eB] = pB[iB];
    if (kA !== kB) {
      throw new KTVMSchemaError(`Incompatible branch output schemas: ${kA} vs ${kB}`);
    }
    const mapA = new Map(eA);
    const mapB = new Map(eB);
    const isProduct = kA === "closed-product";
    if (isProduct && mapA.size !== mapB.size) {
      throw new KTVMSchemaError(
        `Incompatible product branch outputs: [${[...mapA.keys()].join(",")}] vs [${[...mapB.keys()].join(",")}]`
      );
    }

    // closed-union: union of tags, joining shared tag payloads
    const edges = [];
    const nid = nodes.push([kA, edges]) - 1;
    pairMemo.set(key, nid);
    const labels = isProduct ? mapA.keys() : new Set([...mapA.keys(), ...mapB.keys()]);
    for (const l of [...labels].sort(compareLabels)) {
      if (mapA.has(l) && mapB.has(l)) {
        edges.push([l, joinNodes(mapA.get(l), mapB.get(l))]);
      } else if (isProduct) {
        throw new KTVMSchemaError(`Incompatible product branch outputs: missing '${l}'`);
      } else if (mapA.has(l)) {
        edges.push([l, copyGraph(pA, mapA.get(l), nodes, copiedA)]);
      } else {
        edges.push([l, copyGraph(pB, mapB.get(l), nodes, copiedB)]);
      }
    }
    return nid;
  }

  joinNodes(0, 0);
  return mooreMinimize(nodes, 0).plist;
}

/**
 * Intersect a concrete closed `inPlist` with a (possibly open) `filterPlist`.
 * Returns `{ status: "ALWAYS_TRUE" | "ALWAYS_FALSE" | "RUNTIME_FILTER", plist }`.
 */
function intersectConcreteWithFilter(inPlist, filterPlist) {
  const nodes = [];
  const memo = new Map();
  const copied = new Map();

  function intersect(cId, fId) {
    const key = `${cId}|${fId}`;
    if (memo.has(key)) return memo.get(key);
    const [cKind, cEdges] = inPlist[cId];
    const [fKind, fEdges] = filterPlist[fId];
    if (fKind === "any") return copyGraph(inPlist, cId, nodes, copied);

    const isOpen = fKind.startsWith("open-");
    const isProduct = fKind.endsWith("-product");
    if (cKind !== (isProduct ? "closed-product" : "closed-union")) return -1;
    const fMap = new Map(fEdges);
    if (isProduct) {
      const cMap = new Map(cEdges);
      if (!isOpen && cEdges.length !== fEdges.length) return -1;
      if (!fEdges.every(([l]) => cMap.has(l))) return -1;
    }

    const edges = [];
    const nid = nodes.push([cKind, edges]) - 1;
    memo.set(key, nid);
    for (const [l, cT] of cEdges) {
      let child = -1;
      if (fMap.has(l)) child = intersect(cT, fMap.get(l));
      else if (isOpen) child = copyGraph(inPlist, cT, nodes, copied);
      if (child >= 0) edges.push([l, child]);
      else if (isProduct) return -1;
    }
    return edges.length > 0 || isProduct ? nid : -1;
  }

  const root = intersect(0, 0);
  if (root < 0) return { status: "ALWAYS_FALSE", plist: null };
  const narrowed = mooreMinimize(nodes, root).plist;
  if (schemasEquivalent(inPlist, 0, narrowed, 0)) {
    return { status: "ALWAYS_TRUE", plist: inPlist };
  }
  return { status: "RUNTIME_FILTER", plist: narrowed };
}

// --- Static Analysis Helpers (Used Paths, Leading Guards, Branching SCC) ---

const childExps = (exp) => exp.items || (exp.fields || []).map((f) => f.expr);

const isStep = (exp) => exp.op !== "identity";

function ignoresInput(exp) {
  if (exp?.op === "product") return exp.fields.every((f) => ignoresInput(f.expr));
  return exp?.op === "comp" && ignoresInput(exp.items[0]);
}

/**
 * Compute which top-level fields of `inScope` an expression reads:
 *   - `null`   => ignores input completely (constant `{}` / `{} |nil`)
 *   - `"ALL"`  => reads the whole input (cannot demux into individual fields)
 *   - `Set<label>` => ONLY reads those specific top-level `.label` fields!
 */
function analyzeFieldUses(exp) {
  switch (exp?.op) {
    case "dot":
      return new Set([exp.label]);
    case "comp":
      return analyzeFieldUses(exp.items.find(isStep));
    case "product":
    case "union": {
      const uses = childExps(exp).map(analyzeFieldUses);
      if (uses.includes("ALL") || (exp.op === "union" && uses.length === 0)) return "ALL";
      const read = uses.filter((labels) => labels !== null);
      return read.length > 0 ? new Set(read.flatMap((labels) => [...labels])) : null;
    }
    default:
      return "ALL";
  }
}

/** The step after each `.fieldLabel` that `exp` applies to its input, null where none follows. */
function stepsAfterField(exp, fieldLabel) {
  switch (exp?.op) {
    case "dot":
      return exp.label === fieldLabel ? [null] : [];
    case "comp": {
      const [first, next = null] = exp.items.filter(isStep);
      if (first?.op === "dot" && first.label === fieldLabel) return [next];
      return stepsAfterField(first, fieldLabel);
    }
    case "product":
    case "union":
      return childExps(exp).flatMap((child) => stepsAfterField(child, fieldLabel));
    default:
      return [];
  }
}

/**
 * Rewrite every `.fieldLabel` followed by a step inside `exp` (at top-level input position) into the
 * single step that `merge(dot, next)` returns; where it returns null both steps stay.
 */
function mergeStepsAfterField(exp, fieldLabel, merge) {
  const rewrite = (child) => mergeStepsAfterField(child, fieldLabel, merge);
  switch (exp?.op) {
    case "comp": {
      if (exp.items.length === 0) return exp;
      const [first, ...rest] = exp.items;
      if (first.op === "identity") {
        return { ...exp, items: [first, ...rewrite({ op: "comp", items: rest }).items] };
      }
      const nextAt = rest.findIndex(isStep);
      const isField = first.op === "dot" && first.label === fieldLabel;
      const merged = isField && nextAt >= 0 ? merge(first, rest[nextAt]) : null;
      if (!merged) return { ...exp, items: [rewrite(first), ...rest] };
      const tail = rest.slice(nextAt + 1);
      return tail.length === 0 ? merged : { ...exp, items: [merged, ...tail] };
    }
    case "product":
      return { ...exp, fields: exp.fields.map((f) => ({ ...f, expr: rewrite(f.expr) })) };
    case "union":
      return { ...exp, items: exp.items.map(rewrite) };
    default:
      return exp;
  }
}

/**
 * Compute sound leading head-tag guards `Map<key, Set<tag>> | "DEAD"`
 * where `key` is `""` for root input or `label` for top-level field `.label`.
 */
function computeLeadingGuards(exp) {
  switch (exp?.op) {
    case "empty":
      return "DEAD";
    case "div":
      return new Map([["", new Set([exp.tag])]]);
    case "comp": {
      const start = exp.items.findIndex(isStep);
      const first = exp.items[start];
      if (first?.op !== "dot") return computeLeadingGuards(first);
      const sub = computeLeadingGuards({ op: "comp", items: exp.items.slice(start + 1) });
      if (sub === "DEAD") return "DEAD";
      return new Map(sub.has("") ? [[first.label, sub.get("")]] : []);
    }
    case "product": {
      const merged = new Map();
      for (const f of exp.fields) {
        const sub = computeLeadingGuards(f.expr);
        if (sub === "DEAD") return "DEAD";
        for (const [k, tags] of sub) {
          const inter = merged.has(k) ? [...merged.get(k)].filter((t) => tags.has(t)) : tags;
          merged.set(k, new Set(inter));
          if (merged.get(k).size === 0) return "DEAD";
        }
      }
      return merged;
    }
    case "union": {
      const liveSubs = exp.items.map(computeLeadingGuards).filter((sub) => sub !== "DEAD");
      if (liveSubs.length === 0) return "DEAD";
      const common = new Map();
      for (const k of liveSubs[0].keys()) {
        if (liveSubs.every((sub) => sub.has(k))) {
          common.set(k, new Set(liveSubs.flatMap((sub) => [...sub.get(k)])));
        }
      }
      return common;
    }
    default:
      return new Map();
  }
}

/**
 * Analysis of the relations in `kir.rels`: returns a function that gives the strongly connected
 * component & branching-recursion status of a relation (matches `BlueprintRegistryV2.isBranchingRecursive`).
 */
function makeSccAnalysis(kir) {
  const refsOf = (exp) => {
    if (!exp) return [];
    return exp.op === "ref" ? [resolveRelHash(kir, exp.ref)] : childExps(exp).flatMap(refsOf);
  };
  const calls = new Map(Object.entries(kir.rels || {}).map(([hash, rel]) =>
    [hash, refsOf(rel.body).filter((target) => target)]
  ));
  const memo = new Map();

  const analyze = (relHash) => {
    const reachable = reachableFrom(calls, calls.get(relHash));
    if (!reachable.has(relHash)) return { scc: new Set(), isBranching: false };
    const scc = new Set([...reachable].filter((h) => reachableFrom(calls, calls.get(h)).has(relHash)));

    const maxCalls = (exp) => {
      if (!exp) return 0;
      if (exp.op === "ref") return scc.has(resolveRelHash(kir, exp.ref)) ? 1 : 0;
      const counts = childExps(exp).map(maxCalls);
      return exp.op === "union" ? Math.max(0, ...counts) : counts.reduce((a, c) => a + c, 0);
    };
    return { scc, isBranching: [...scc].some((h) => maxCalls(kir.rels[h].body) >= 2) };
  };

  return (relHash) => {
    if (!memo.has(relHash)) memo.set(relHash, analyze(relHash));
    return memo.get(relHash);
  };
}

// --- Monomorphizing Compiler: KIR-P + S_in -> Concrete Validated `mono` kTVM ---

const COMPILE_CACHE = new WeakMap();

const CLOSED_KIND = { "open-union": "closed-union", "open-product": "closed-product" };

export function compileKIRToKTVM(
  kirOrObject,
  entryName,
  concreteInputPlist,
  {
    validate = true, verifyTables = true, allowRetypeFallback = true, useCache = true,
    preserveCallOrder = false
  } = {}
) {
  const { kir, sourceObject } = normalizeKIR(kirOrObject);
  const resolvedEntry = resolveRelHash(kir, entryName || kir.main);
  if (!resolvedEntry) {
    throw new KTVMSchemaError(`Unknown entry relation '${entryName || kir.main}'`);
  }
  if (!Array.isArray(concreteInputPlist) || concreteInputPlist.length === 0) {
    throw new KTVMSchemaError("compileKIRToKTVM requires a closed concrete k-wire input pattern");
  }
  const closedInput = concreteInputPlist.map(([kind, edges]) => [CLOSED_KIND[kind] ?? kind, edges]);
  if (!isClosedPlist(closedInput)) {
    throw new KTVMSchemaError("compileKIRToKTVM requires a closed concrete k-wire input pattern");
  }

  const { plist: normalizedIn, key: inKey } = mooreMinimize(closedInput, 0);
  const cacheKey = JSON.stringify([resolvedEntry, inKey, preserveCallOrder]);
  const loweringOptions = { validate, verifyTables, preserveCallOrder };

  if (useCache && !COMPILE_CACHE.has(kirOrObject)) COMPILE_CACHE.set(kirOrObject, new Map());
  const cache = useCache ? COMPILE_CACHE.get(kirOrObject) : null;
  if (cache?.has(cacheKey)) return { ...cache.get(cacheKey), cached: true };

  try {
    const res = compileKIRInternal(kir, resolvedEntry, normalizedIn, loweringOptions);
    cache?.set(cacheKey, res);
    return { ...res, cached: false };
  } catch (err) {
    // Optional fallback for non-converged `.ko` relations via retypeObjectRelationForBackend
    if (allowRetypeFallback && sourceObject && !(err instanceof KTVMSchemaError)) {
      const retyped = retypeObjectRelationForBackend(sourceObject, resolvedEntry, normalizedIn, {
        includeRelationOrigins: true
      });
      const res = compileKIRInternal(retyped.kir, retyped.entryName, normalizedIn, loweringOptions);
      return { ...res, cached: false, retyped: true };
    }
    throw err;
  }
}

function compileKIRInternal(kir, entryHash, entryInPlist, { validate, verifyTables, preserveCallOrder }) {
  const findCode = makeCodeLookup(kir);
  const displayNames = buildDisplayNameMap(kir);
  const getSccInfo = makeSccAnalysis(kir);

  // Deduplicated concrete schemas for emitted `mono` module
  const schemaByMoore = new Map();
  const emittedSchemas = [];

  function internSchema(plist, hint = "S") {
    const min = mooreMinimize(plist, 0);
    if (isUnitSchema(min.plist)) return { expr: S.unit(), plist: min.plist };
    if (schemaByMoore.has(min.key)) return schemaByMoore.get(min.key);
    const prefix = `$${sanitizeIdent(hint, "S")}_${schemaByMoore.size}`;
    const { decls, rootExpr } = plistToSchemaAst(min.plist, prefix);
    for (const d of decls) emittedSchemas.push(d);
    const rec = { expr: rootExpr, plist: min.plist };
    schemaByMoore.set(min.key, rec);
    return rec;
  }

  const specMemo = new Map(); // `${relHash}::${mooreKey(inPlist)}` -> { procName, inPlist, outPlist }
  const emittedProcs = [];
  const relationContracts = [];
  let procSeq = 0;

  function specializeRel(relHash, inPlist, isEntry = false, callerDesiredOut = null) {
    const inMin = mooreMinimize(inPlist, 0);
    const outHintMin = callerDesiredOut ? mooreMinimize(callerDesiredOut, 0) : null;
    const memoKey = `${relHash}::${inMin.key}::${outHintMin ? outHintMin.key : "*"}`;
    if (specMemo.has(memoKey)) return specMemo.get(memoKey);

    const rel = kir.rels[relHash];
    if (!rel) throw new KTVMSchemaError(`Unknown KIR relation '${relHash}'`);

    const niceName = sanitizeIdent(displayNames.get(relHash) || relHash, "rel");
    const procName = `@${niceName}_${procSeq++}`;

    // Build local pattern graph and unify `inputPattern` with concrete `inPlist`
    const lpg = new LocalPatternGraph(rel.patternGraph, findCode);
    const localInId = lpg.kirIdToLocal.get(rel.inputPattern);
    const localOutId = lpg.kirIdToLocal.get(rel.outputPattern);

    if (localInId != null) {
      lpg.unifyWithConcrete(localInId, inMin.plist, 0, { strictClosedUnion: isEntry });
    }
    // If caller supplies a concrete expected return schema (binding output-only
    // type parameters like `nil = {} |nil : list[X]`), unify `outputPattern` too!
    if (outHintMin && localOutId != null) {
      try {
        lpg.unifyWithConcrete(localOutId, outHintMin.plist, 0, { strictClosedUnion: false });
      } catch {
        // Ignore if caller expects a supertype/coercion; coerce at call site handles it!
      }
    }

    const closedPattern = (patId) => {
      const localId = lpg.kirIdToLocal.get(patId);
      if (localId == null) return null;
      const plist = lpg.extractPlist(localId, { closeOpenUnions: true });
      return isClosedPlist(plist) ? plist : null;
    };
    const closedOut = (exp) => closedPattern(exp?.patterns?.[1]);

    // Try predicting closed output schema before lowering body (essential for recursion!)
    const predictedOut = closedPattern(rel.outputPattern) || outHintMin?.plist || null;

    const sccInfo = getSccInfo(relHash);
    if (sccInfo.scc.size > 0 && !predictedOut) {
      throw new KTVMSchemaError(
        `Non-converged recursive relation '${niceName}' could not close output schema statically`
      );
    }

    const specRec = {
      procName,
      inPlist: inMin.plist,
      outPlist: predictedOut
    };
    if (predictedOut) {
      specMemo.set(memoKey, specRec);
    }

    // Lower relation body into network statements. A channel is `{ varName, plist }`; a scope, what an
    // expression reads, is a channel or `{ fields: Map<label, channel> }` for a product taken apart.
    let varSeq = 0;
    const freshVar = (p = "v") => `%${sanitizeIdent(p, "v")}_${varSeq++}`;

    const emitChan = (stmts, plist, hint = "v") => {
      const name = freshVar(hint);
      stmts.push({ op: "chan", name, schema: internSchema(plist, hint).expr });
      return name;
    };

    const emitBarrier = (stmts) => {
      const name = freshVar("bar");
      stmts.push({ op: "barrier", name });
      return name;
    };

    const emitCoerceOrSplice = (stmts, src, dst) => {
      if (schemasEquivalent(src.plist, 0, dst.plist, 0)) {
        stmts.push({ op: "splice", src: src.varName, dst: dst.varName });
      } else {
        stmts.push({
          op: "coerce",
          src: src.varName,
          srcSchema: internSchema(src.plist, "cs").expr,
          dst: dst.varName,
          dstSchema: internSchema(dst.plist, "cd").expr
        });
      }
    };

    /** Drain `channels` and return the barrier that tells when they are done. */
    const emitDrains = (stmts, channels, barrier = emitBarrier(stmts)) => {
      for (const { varName, plist } of channels) {
        stmts.push({ op: "drain", src: varName, schema: internSchema(plist, "dr").expr, barrier });
      }
      return barrier;
    };

    /** Hold `channel` back until `barrier` is reached. */
    const emitGate = (stmts, barrier, { varName, plist }, hint) => {
      const gated = emitChan(stmts, plist, hint);
      stmts.push({ op: "gate", barrier, src: varName, dst: gated });
      return { varName: gated, plist };
    };

    const emitUnit = (stmts) => {
      const varName = emitChan(stmts, UNIT_PLIST, "u");
      stmts.push({ op: "const_unit", dst: varName });
      return { varName, plist: UNIT_PLIST };
    };

    /** Split a product channel into a map from label to field channel. */
    const emitDemux = (stmts, { varName, plist }) => {
      const fields = new Map(productFields(plist, 0).map(({ label, targetId }) => {
        const fieldPlist = subPlist(plist, targetId);
        return [label, { varName: emitChan(stmts, fieldPlist, label), plist: fieldPlist }];
      }));
      stmts.push({
        op: "demux",
        src: varName,
        schema: internSchema(plist, "dm").expr,
        fields: [...fields].map(([label, field]) => ({ label, name: field.varName }))
      });
      return fields;
    };

    /** Join `fields` (`[{ label, varName, plist }]` in label order) into a product channel. */
    const emitMux = (stmts, fields, hint) => {
      const plist = composeClosedPlist("closed-product", fields);
      const varName = emitChan(stmts, plist, hint);
      stmts.push({
        op: "mux",
        fields: fields.map((f) => ({ label: f.label, name: f.varName })),
        dst: varName,
        schema: internSchema(plist, hint).expr
      });
      return { varName, plist };
    };

    const channelsOf = (scope) => (scope.fields ? [...scope.fields.values()] : [scope]);

    function failScope(scope, desiredOut, stmts) {
      const plist = desiredOut || UNIT_PLIST;
      const varName = emitChan(stmts, plist, "fail");
      const inputs = channelsOf(scope).map((ch) => ch.varName);
      stmts.push({ op: "spec", inputs, outputs: [varName], branches: [] });
      return { varName, plist, alwaysFails: true };
    }

    function materializeSingle(scope, stmts) {
      if (!scope.fields) return scope;
      if (scope.fields.size === 0) return emitUnit(stmts);
      const entries = [...scope.fields].map(([label, ch]) => ({ label, ...ch }));
      return emitMux(stmts, entries.sort((a, b) => compareLabels(a.label, b.label)), "mat");
    }

    /** Take a product channel apart when `exp` reads nothing but fields of it. */
    function maybeDemuxScope(scope, exp, stmts) {
      if (scope.fields || scope.plist[0][0] !== "closed-product" || scope.plist[0][1].length === 0) return scope;
      return analyzeFieldUses(exp) instanceof Set ? { fields: emitDemux(stmts, scope) } : scope;
    }

    /** One channel for each of `readers`, copied with a `tee` when there are several. */
    function fanOut(stmts, channel, readers, prefix) {
      if (readers.length < 2) return [channel];
      const { plist } = channel;
      const copies = readers.map((idx) => ({ varName: emitChan(stmts, plist, `${prefix}${idx}`), plist }));
      stmts.push({ op: "tee", src: channel.varName, dsts: copies.map((copy) => copy.varName) });
      return copies;
    }

    /**
     * Lower `exp` consuming every live channel in `scope` exactly once and
     * returning its output channel, with `sccToken` and `alwaysFails` where they apply.
     */
    function lowerExp(exp, scope, desiredOut, stmts, afterToken = null) {
      switch (exp.op) {
        case "identity":
          return materializeSingle(scope, stmts);

        case "empty":
          return failScope(scope, desiredOut, stmts);

        case "dot": {
          let { fields } = scope;
          let barrier;
          if (!fields?.size) {
            const single = materializeSingle(scope, stmts);
            const info = productFieldInfo(single.plist, 0, exp.label);
            if (!info) return failScope(single, desiredOut, stmts);
            if (info.fields.length > 1) barrier = emitBarrier(stmts);
            fields = emitDemux(stmts, single);
          }
          const chosen = fields.get(exp.label);
          if (!chosen) return failScope(scope, desiredOut, stmts);
          if (fields.size === 1) return chosen;
          const others = [...fields.values()].filter((ch) => ch !== chosen);
          return emitGate(stmts, emitDrains(stmts, others, barrier), chosen, exp.label);
        }

        case "div": {
          const single = materializeSingle(scope, stmts);
          const info = unionTagInfo(single.plist, 0, exp.tag);
          if (!info) return failScope(single, desiredOut, stmts);
          const plist = subPlist(single.plist, info.targetId);
          const varName = emitChan(stmts, plist, "m");
          stmts.push({ op: "match", tag: exp.tag, src: single.varName, dst: varName });
          return { varName, plist };
        }

        case "vid": {
          const single = materializeSingle(scope, stmts);
          const payloadOf = (plist) => {
            const info = plist && unionTagInfo(plist, 0, exp.tag);
            return info && subPlist(plist, info.targetId);
          };
          // Determine target union schema: prefer `desiredOut` if compatible!
          let plist = desiredOut;
          if (!payloadOf(plist)) {
            // Check if KIR-P outPattern already closed to a concrete union containing `exp.tag`
            plist = closedOut(exp);
            const payload = payloadOf(plist);
            if (!payload || !schemasEquivalent(single.plist, 0, payload, 0)) {
              plist = composeClosedPlist("closed-union", [{ label: exp.tag, plist: single.plist }]);
            }
          }
          let payload = { varName: single.varName, plist: payloadOf(plist) };
          if (!schemasEquivalent(single.plist, 0, payload.plist, 0)) {
            payload = { varName: emitChan(stmts, payload.plist, "wp"), plist: payload.plist };
            emitCoerceOrSplice(stmts, single, payload);
          }
          const varName = emitChan(stmts, plist, "w");
          stmts.push({ op: "wrap", tag: exp.tag, src: payload.varName, dst: varName });
          return { varName, plist };
        }

        case "filter":
        case "code": {
          const single = materializeSingle(scope, stmts);
          let filterPlist = null;
          if (exp.op === "code") {
            filterPlist = codeHashToPlist(exp.code, findCode);
          } else {
            const localId = lpg.kirIdToLocal.get(exp.patterns?.[0]);
            if (localId != null) filterPlist = lpg.extractPlist(localId);
          }
          if (!filterPlist) return single;
          const check = intersectConcreteWithFilter(single.plist, filterPlist);
          if (check.status === "ALWAYS_TRUE") return single;
          if (check.status === "ALWAYS_FALSE") {
            return failScope(single, desiredOut || single.plist, stmts);
          }
          // Runtime partial filter via iterative `dpda_coerce`!
          const filtered = { varName: emitChan(stmts, check.plist, "flt"), plist: check.plist };
          emitCoerceOrSplice(stmts, single, filtered);
          return filtered;
        }

        case "ref": {
          const single = materializeSingle(scope, stmts);
          if (isIntrinsic(exp.ref)) {
            if (isIdentityIntrinsic(exp.ref)) return single;
            throw unsupportedIntrinsic("kTVM", exp.ref);
          }
          const targetHash = resolveRelHash(kir, exp.ref);
          if (!targetHash) {
            throw new KTVMSchemaError(`Unresolved relation ref '${exp.ref}'`);
          }
          const callDesiredOut = desiredOut || closedOut(exp);
          let childSpec;
          try {
            childSpec = specializeRel(targetHash, single.plist, false, callDesiredOut);
          } catch (err) {
            if (err instanceof KTVMSchemaError) {
              // Internal call whose concrete argument is disjoint from callee's
              // partial input contract cannot match at runtime -> always fails.
              return failScope(single, callDesiredOut, stmts);
            }
            throw err;
          }
          const varName = emitChan(stmts, childSpec.outPlist, "call");
          const isSameScc = sccInfo.isBranching && sccInfo.scc.has(targetHash);
          const token = isSameScc ? freshVar("tok") : null;
          stmts.push({
            op: "spawn",
            target: childSpec.procName,
            schemaArgs: [],
            inputs: [single.varName],
            outputs: [varName],
            after: isSameScc ? afterToken : null,
            token
          });
          return { varName, plist: childSpec.outPlist, sccToken: token };
        }

        case "comp": {
          if (exp.items.length === 0) return materializeSingle(scope, stmts);
          let curScope = scope;
          let sccToken = null;
          let res = null;
          for (const [i, item] of exp.items.entries()) {
            const isLast = i === exp.items.length - 1;
            res = lowerExp(item, curScope, (isLast && desiredOut) || closedOut(item), stmts, sccToken || afterToken);
            sccToken = res.sccToken || sccToken;
            curScope = { varName: res.varName, plist: res.plist };
          }
          return { ...res, sccToken };
        }

        case "product":
          return lowerProduct(exp, scope, desiredOut, stmts, afterToken);

        case "union":
          return lowerUnion(exp, scope, desiredOut, stmts, afterToken);

        default:
          throw new Error(`Unsupported KIR-P expression op: '${exp.op}'`);
      }
    }

    function lowerProduct(exp, scope, desiredOut, stmts, afterToken) {
      // Empty product `{}` -> unit (draining input to enforce strict K partiality!)
      if (exp.fields.length === 0) {
        const live = channelsOf(scope);
        const barrier = live.length > 0 ? emitDrains(stmts, live) : null;
        const unit = emitUnit(stmts);
        return barrier ? emitGate(stmts, barrier, unit, "ug") : unit;
      }

      let fields = [...exp.fields];
      if (!preserveCallOrder) fields.sort((a, b) => compareLabels(a.label, b.label));

      // Rule 1: Demux input product ONCE if all branches only project fields!
      let curScope = maybeDemuxScope(scope, { op: "product", fields }, stmts);

      // Rule 2: Common leading `/tag` hoisting on any field used 2+ times with same tag!
      // (Transforms `_reverse`'s `.xs /cons .cdr` + `.xs /cons .car` into ZERO tees!)
      if (!preserveCallOrder && curScope.fields) {
        const uses = fields.map((f) => analyzeFieldUses(f.expr)).filter((used) => used instanceof Set);
        for (const label of new Set(uses.flatMap((used) => [...used]))) {
          if (uses.filter((used) => used.has(label)).length < 2) continue;
          const channel = curScope.fields.get(label);
          if (channel?.plist[0][0] !== "closed-union") continue;
          const nextSteps = stepsAfterField({ op: "product", fields }, label);
          const commonTag = nextSteps[0]?.tag;
          if (!commonTag || !nextSteps.every((next) => next?.op === "div" && next.tag === commonTag)) continue;
          const tInfo = unionTagInfo(channel.plist, 0, commonTag);
          if (!tInfo) return failScope(curScope, desiredOut, stmts);
          const plist = subPlist(channel.plist, tInfo.targetId);
          const payload = { varName: emitChan(stmts, plist, `${label}_${commonTag}`), plist };
          stmts.push({ op: "match", tag: commonTag, src: channel.varName, dst: payload.varName });
          curScope = { fields: new Map(curScope.fields).set(label, payload) };
          const mergeSteps = (merge) => {
            fields = fields.map((f) => ({ ...f, expr: mergeStepsAfterField(f.expr, label, merge) }));
          };
          mergeSteps((dot, next) => (next.op === "div" && next.tag === commonTag ? dot : null));

          // And if every branch reading `label` immediately does `.sub` on a product payload, demux it
          // right here too!
          if (plist[0][0] !== "closed-product" || plist[0][1].length < 2) continue;
          if (!stepsAfterField({ op: "product", fields }, label).every((next) => next?.op === "dot")) continue;
          const synthLabel = (sub) => `__${label}__${sub}`;
          const subFields = emitDemux(stmts, payload);
          for (const [sub, subChannel] of subFields) curScope.fields.set(synthLabel(sub), subChannel);
          curScope.fields.delete(label);
          mergeSteps((dot, next) =>
            (next.op === "dot" && subFields.has(next.label) ? { op: "dot", label: synthLabel(next.label) } : null)
          );
        }
      }

      // Compute exact per-branch input scopes & allocate minimal `tee`s / `drain`s
      const branchScopes = fields.map(() => ({ fields: new Map() }));
      const unused = [];
      const shareOut = (channel, isRead, prefix, assign) => {
        const readers = [...fields.keys()].filter((i) => isRead(fields[i].expr));
        if (readers.length === 0) unused.push(channel);
        const copies = fanOut(stmts, channel, readers, prefix);
        readers.forEach((reader, k) => assign(reader, copies[k]));
      };
      if (curScope.fields) {
        // per-field minimal fan-out!
        for (const [label, channel] of curScope.fields) {
          const isRead = (e) => {
            const used = analyzeFieldUses(e);
            return used === "ALL" || Boolean(used?.has(label));
          };
          shareOut(channel, isRead, `${label}_`, (reader, copy) => branchScopes[reader].fields.set(label, copy));
        }
      } else {
        shareOut(curScope, (e) => !ignoresInput(e), "t", (reader, copy) => {
          branchScopes[reader] = copy;
        });
      }
      const unusedBarrier = unused.length > 0 ? emitDrains(stmts, unused) : null;

      // Determine desired per-field output schemas from `desiredOut` or `lpg`
      const prodDesired = desiredOut || closedOut(exp);
      const desiredField = (label) => {
        const info = prodDesired && productFieldInfo(prodDesired, 0, label);
        return info && subPlist(prodDesired, info.targetId);
      };

      // Lower every field (chaining `after %tok` across branching recursive sibling calls!)
      let sccToken = null;
      const loweredFields = fields.map(({ label, expr }, i) => {
        const desired = desiredField(label) || closedOut(expr);
        const res = lowerExp(expr, branchScopes[i], desired, stmts, sccToken || afterToken);
        sccToken = res.sccToken || sccToken;
        return { label, varName: res.varName, plist: res.plist };
      });

      // Layout order is independent of evaluation order.
      if (preserveCallOrder) loweredFields.sort((a, b) => compareLabels(a.label, b.label));
      const product = emitMux(stmts, loweredFields, "prod");
      return { ...(unusedBarrier ? emitGate(stmts, unusedBarrier, product, "pg") : product), sccToken };
    }

    function lowerUnion(exp, scope, desiredOut, stmts, afterToken) {
      if (exp.items.length === 0) return failScope(scope, desiredOut, stmts);

      // Demux product input once upfront if all branches only project fields!
      const curScope = maybeDemuxScope(scope, exp, stmts);
      // Map key -> channel for all inspectable channels in `curScope`
      const channels = curScope.fields || new Map([["", curScope]]);

      // Analyze leading guards & prune statically dead branches!
      const liveBranches = [];
      for (const branch of exp.items) {
        // In a hosted build a later failed test cannot skip an earlier call
        // that could report a host error.
        const leading = preserveCallOrder ? new Map() : computeLeadingGuards(branch);
        if (leading === "DEAD") continue;
        const guards = new Map();
        for (const [k, tags] of leading) {
          if (!channels.has(k)) continue;
          const [kind, edges] = channels.get(k).plist[0];
          const available = new Set(kind === "closed-union" ? edges.map(([t]) => t) : []);
          guards.set(k, new Set([...tags].filter((t) => available.has(t))));
        }
        if ([...guards.values()].every((tags) => tags.size > 0)) liveBranches.push({ exp: branch, guards });
      }

      if (liveBranches.length === 0) return failScope(curScope, desiredOut, stmts);
      if (liveBranches.length === 1) {
        return lowerExp(liveBranches[0].exp, curScope, desiredOut, stmts, afterToken);
      }

      // Check whether prefix-disjoint `switch` is sound!
      const switchPlan = tryBuildDisjointSwitchPlan(liveBranches, channels);

      // Lower each live branch in a fresh statement list to discover exact branch output schemas!
      const loweredBranches = liveBranches.map((branch) => {
        const body = [];
        return { body, res: lowerExp(branch.exp, curScope, desiredOut, body, null) };
      });

      // Compute unified output schema across all non-failing live branches
      const validPlists = loweredBranches.filter(({ res }) => !res.alwaysFails).map(({ res }) => res.plist);
      const plist = desiredOut
        || (validPlists.length > 0 ? validPlists.reduce((a, b) => joinClosedPlists(a, b)) : UNIT_PLIST);
      const out = { varName: emitChan(stmts, plist, "uout"), plist };

      // Finalize every branch body to write into `out`
      const finalBodies = loweredBranches.map(({ body, res }) => {
        emitCoerceOrSplice(body, res, out);
        return body;
      });

      if (switchPlan) {
        // Emit zero-buffering prefix-disjoint `switch`!
        stmts.push({
          op: "switch",
          inputs: switchPlan.inspectVars,
          arms: switchPlan.arms.map(({ patterns, branchIdx }) => ({
            patterns,
            // Clone AST body if a branch appears in multiple tag arms
            body: structuredClone(finalBodies[branchIdx])
          })),
          defaultBody: null
        });
      } else {
        // Emit ordered speculative `spec`!
        stmts.push({
          op: "spec",
          inputs: channelsOf(curScope).map((ch) => ch.varName),
          outputs: [out.varName],
          branches: finalBodies.map((body, index) => ({ index, body }))
        });
      }
      return out;
    }

    // Lower top-level relation body
    const body = [];
    const rootRes = lowerExp(rel.body, { varName: "%in", plist: inMin.plist }, predictedOut, body);

    specRec.outPlist = predictedOut || rootRes.plist;
    specMemo.set(memoKey, specRec);

    emitCoerceOrSplice(body, rootRes, { varName: "%out", plist: specRec.outPlist });

    const inSchemaRec = internSchema(inMin.plist, "in");
    const outSchemaRec = internSchema(specRec.outPlist, "out");

    emittedProcs.push({
      name: procName,
      params: [],
      inputs: [{ name: "%in", schema: inSchemaRec.expr }],
      outputs: [{ name: "%out", schema: outSchemaRec.expr }],
      attrs: sccInfo.isBranching ? ["branching"] : [],
      body
    });
    const hash = relationSourceHash(kir, relHash);
    if (hash) relationContracts.push({
      proc: procName,
      hash,
      input: inSchemaRec.plist,
      output: outSchemaRec.plist
    });

    return specRec;
  }

  const rootSpec = specializeRel(entryHash, entryInPlist, true);
  const module = createModule({ entry: rootSpec.procName, schemas: emittedSchemas, procs: emittedProcs });

  if (validate) {
    validateModule(module, { verifyTables });
  }

  return {
    module,
    entry: rootSpec.procName,
    inputPlist: rootSpec.inPlist,
    outputPlist: rootSpec.outPlist,
    relationContracts
  };
}

// --- Helper: Sound Prefix-Disjoint `switch` Planner ---

function tryBuildDisjointSwitchPlan(liveBranches, channels) {
  const inspectKeys = [...new Set(liveBranches.flatMap((b) => [...b.guards.keys()]))].sort(compareLabels);
  if (inspectKeys.length === 0 || inspectKeys.length > 3) return null;

  const inspectVars = inspectKeys.map((k) => channels.get(k).varName);
  const arms = [];
  const addArm = (tags, branchIdx) => {
    arms.push({ patterns: tags.map((tag) => ({ kind: "tag", tag })), branchIdx });
  };

  // Fast path: single inspected union channel (scales cleanly even to 128-tag ascii[]!)
  if (inspectKeys.length === 1) {
    const seenTags = new Set();
    for (const [i, { guards }] of liveBranches.entries()) {
      const tags = guards.get(inspectKeys[0]);
      if (!tags) return null; // wildcard overlaps earlier branches -> use `spec`!
      // Avoid code duplication if a single branch expands to many tags
      if (tags.size > 1 && arms.length + tags.size > 16) return null;
      for (const t of tags) {
        if (seenTags.has(t)) return null; // overlapping tag -> must use `spec`!
        seenTags.add(t);
        addArm([t], i);
      }
    }
    return { inspectVars, arms };
  }

  // Multi-channel case (2..3 ports): check Cartesian size & pairwise disjointness
  const domainTags = inspectKeys.map((k) => channels.get(k).plist[0][1].map(([t]) => t));
  if (domainTags.reduce((size, tags) => size * tags.length, 1) > 64) return null;
  const tuples = domainTags.reduce(
    (prefixes, tags) => prefixes.flatMap((prefix) => tags.map((t) => [...prefix, t])),
    [[]]
  );

  // Verify every concrete tuple matches AT MOST ONE branch
  const armsOfBranch = liveBranches.map(() => 0);
  for (const tuple of tuples) {
    const accepts = ({ guards }) => tuple.every((t, d) => guards.get(inspectKeys[d])?.has(t) ?? true);
    const matched = liveBranches.findIndex(accepts);
    if (matched === -1) continue;
    if (liveBranches.findLastIndex(accepts) !== matched) return null; // Overlap! Must use `spec`
    addArm(tuple, matched);
    armsOfBranch[matched]++;
  }
  // Avoid excessive body duplication if a single branch spans many tuples
  if (arms.length === 0 || armsOfBranch.some((count) => count > 8)) return null;
  return { inspectVars, arms };
}

// --- Polymorphic AOT Lowering: KIR-P -> `kTVM-P` (`layer: "poly"`) ---

/**
 * Lower a `KIR-P` (or `k-object`) into an inspectable polymorphic `kTVM-P`
 * module (`layer: "poly"`) without requiring a concrete input envelope yet.
 */
export function lowerKIRToKTVMP(kirOrObject, { entry = null, validate = true } = {}) {
  const { kir } = normalizeKIR(kirOrObject);
  const findCode = makeCodeLookup(kir);
  const displayNames = buildDisplayNameMap(kir);
  const getSccInfo = makeSccAnalysis(kir);

  const relHashes = Object.keys(kir.rels || {});
  const entryHash = resolveRelHash(kir, entry || kir.main) || relHashes[0] || null;
  const relNameByHash = new Map(relHashes.map((h, i) =>
    [h, `@${sanitizeIdent(displayNames.get(h) || h, "rel")}_${i}`]
  ));

  const emittedSchemas = [];
  const emittedProcs = [];
  let schemaSeq = 0;

  for (const [relHash, rel] of Object.entries(kir.rels || {})) {
    const lpg = new LocalPatternGraph(rel.patternGraph, findCode);

    // Build schema expressions for nodes in `lpg`; the ones on a cycle need a name
    const cycleTargets = new Set();
    const visitState = new Map();
    const mark = (id) => {
      visitState.set(id, 1);
      for (const t of lpg.nodes[id].edges.values()) {
        if (visitState.get(t) === 1) cycleTargets.add(t);
        else if (!visitState.has(t)) mark(t);
      }
      visitState.set(id, 2);
    };
    const patternIds = [...lpg.kirIdToLocal.values()];
    for (const id of patternIds) {
      if (!visitState.has(id)) mark(id);
    }
    const nodeSchemaNames = new Map(
      patternIds.filter((id) => cycleTargets.has(id)).map((id) => [id, `$P_${schemaSeq++}`])
    );

    const toSchemaExpr = (id, inlineSelf = false) => {
      if (!inlineSelf && nodeSchemaNames.has(id)) return S.ref(nodeSchemaNames.get(id));
      const { kind, edges } = lpg.nodes[id];
      const fields = [...edges]
        .sort(([a], [b]) => compareLabels(a, b))
        .map(([label, t]) => ({ label, schema: toSchemaExpr(t) }));
      return schemaExprOfKind(kind, fields);
    };

    for (const [id, name] of nodeSchemaNames) {
      emittedSchemas.push({ name, params: [], expr: toSchemaExpr(id, true) });
    }

    const patSchema = (kirPatId) => {
      const localId = lpg.kirIdToLocal.get(kirPatId);
      return localId == null ? S.any() : toSchemaExpr(localId);
    };

    let vSeq = 0;
    const fVar = (p = "v") => `%${p}_${vSeq++}`;

    const lowerPolyExp = (exp, inVar, stmts) => {
      const inS = patSchema(exp.patterns?.[0]);
      const outS = patSchema(exp.patterns?.[1]);
      /** Declare a channel, emit the statement that writes to it and return its name. */
      const emitTo = (prefix, stmtFor, schema = outS) => {
        const dst = fVar(prefix);
        stmts.push({ op: "chan", name: dst, schema });
        stmts.push(stmtFor(dst));
        return dst;
      };
      switch (exp.op) {
        case "identity":
          return inVar;
        case "empty":
          return emitTo("fail", (dst) => ({ op: "spec", inputs: [inVar], outputs: [dst], branches: [] }));
        case "dot":
          return emitTo("dot", (dst) => ({
            op: "project", field: exp.label, src: inVar, srcSchema: inS, dst, dstSchema: outS
          }));
        case "div":
          return emitTo("div", (dst) => ({ op: "match", tag: exp.tag, src: inVar, dst }));
        case "vid":
          return emitTo("vid", (dst) => ({ op: "wrap", tag: exp.tag, src: inVar, dst }));
        case "filter":
        case "code":
          return emitTo("flt", (dst) => ({ op: "guard", schema: inS, src: inVar, dst }));
        case "ref":
          if (isIntrinsic(exp.ref)) {
            if (isIdentityIntrinsic(exp.ref)) return inVar;
            throw unsupportedIntrinsic("kTVM-P", exp.ref);
          }
          return emitTo("call", (dst) => ({
            op: "spawn",
            target: relNameByHash.get(resolveRelHash(kir, exp.ref)),
            schemaArgs: [],
            inputs: [inVar],
            outputs: [dst],
            after: null,
            token: null
          }));
        case "comp":
          return exp.items.reduce((cur, item) => lowerPolyExp(item, cur, stmts), inVar);
        case "product": {
          if (exp.fields.length === 0) {
            const barrier = fVar("bar");
            stmts.push({ op: "barrier", name: barrier });
            stmts.push({ op: "drain", src: inVar, schema: inS, barrier });
            const unit = emitTo("u", (dst) => ({ op: "const_unit", dst }), S.unit());
            return emitTo("ug", (dst) => ({ op: "gate", barrier, src: unit, dst }), S.unit());
          }
          const sorted = [...exp.fields].sort((a, b) => compareLabels(a.label, b.label));
          let branchIns = [inVar];
          if (sorted.length > 1) {
            branchIns = sorted.map((_, idx) => {
              const name = fVar(`t${idx}`);
              stmts.push({ op: "chan", name, schema: inS });
              return name;
            });
            stmts.push({ op: "tee", src: inVar, dsts: branchIns });
          }
          const fields = sorted.map((f, idx) => ({
            label: f.label,
            name: lowerPolyExp(f.expr, branchIns[idx], stmts)
          }));
          return emitTo("prod", (dst) => ({ op: "mux", fields, dst, schema: outS }));
        }
        case "union":
          return emitTo("uout", (dst) => ({
            op: "spec",
            inputs: [inVar],
            outputs: [dst],
            branches: exp.items.map((br, index) => ({ index, body: lowerPolyBody(br, inVar, dst) }))
          }));
        default:
          throw new Error(`Unsupported KIR-P op '${exp.op}'`);
      }
    };

    const lowerPolyBody = (exp, inVar, dst) => {
      const body = [];
      body.push({ op: "splice", src: lowerPolyExp(exp, inVar, body), dst });
      return body;
    };

    emittedProcs.push({
      name: relNameByHash.get(relHash),
      params: [],
      inputs: [{ name: "%in", schema: patSchema(rel.inputPattern) }],
      outputs: [{ name: "%out", schema: patSchema(rel.outputPattern) }],
      attrs: getSccInfo(relHash).isBranching ? ["branching"] : [],
      body: lowerPolyBody(rel.body, "%in", "%out")
    });
  }

  const polyMod = createModule({
    layer: "poly",
    entry: entryHash ? relNameByHash.get(entryHash) : null,
    schemas: emittedSchemas,
    procs: emittedProcs
  });

  if (validate) {
    validateModule(polyMod, { verifyTables: false });
  }
  return polyMod;
}

// --- High-Level Object Artifact & Execution API (Mirroring `kvm.mjs`) ---

export function compileObjectToKTVM(object, relationName = null, inputPlist = null, options = {}) {
  if (!inputPlist) {
    return {
      module: lowerKIRToKTVMP(object, { entry: relationName || object.main, validate: options.validate !== false }),
      layer: "poly",
      isPolymorphic: true
    };
  }
  return compileKIRToKTVM(object, relationName || object.main, inputPlist, options);
}

/**
 * Execute a K `k-object` relation via `kTVM` on either:
 *   - an enveloped `k-wire` `Buffer` / `Uint8Array`, OR
 *   - a K `Value` (with `opts.inputPlist` or inferred pattern from the relation/value).
 */
export function executeObjectWithKTVM(object, relationName, inputValOrWire, opts = {}) {
  const relName = relationName || object.main;
  const compile = (inPlist) => compileKIRToKTVM(object, relName, inPlist, {
    validate: opts.validate !== false,
    verifyTables: opts.verifyTables !== false,
    useCache: opts.useCache !== false
  });

  if (inputValOrWire instanceof Uint8Array) {
    const { plist: inPlist, payloadDeque } = splitEnvelopedWire(inputValOrWire, { quota: opts.quota });
    const compiled = compile(inPlist);
    payloadDeque.release();
    return executeKTVMWire(compiled.module, inputValOrWire, {
      entry: compiled.entry,
      validate: false, // already validated during compileKIRToKTVM
      quota: opts.quota,
      decodeValue: opts.decodeValue
    });
  }

  // In-memory K Value path
  let inPlist = opts.inputPlist || inputValOrWire?.pattern || null;
  if (!inPlist) {
    const relHash = resolveRelHash(object, relName);
    const rel = object.rels?.[relHash];
    if (rel) {
      inPlist = relationPatternPropertyList(rel, 0);
    }
  }
  if (!inPlist || !isClosedPlist(inPlist)) {
    throw new KTVMSchemaError(
      `executeObjectWithKTVM requires a closed input pattern (pass an enveloped k-wire Buffer or opts.inputPlist)`
    );
  }

  const compiled = compile(inPlist);
  return executeKTVM(compiled.module, [inputValOrWire], {
    entry: compiled.entry,
    validate: false,
    quota: opts.quota,
    decodeValues: opts.decodeValues
  });
}
