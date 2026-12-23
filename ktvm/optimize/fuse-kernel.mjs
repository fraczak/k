/**
 * CPS Symbolic `proc -> kernel` Fusion, TMC Streaming, Finite-Enum Register
 * Promotion, and Virtual LIFO Bit-Stack Promotion (`kTVM -> kTVM`).
 *
 * Operates purely on validated concrete `mono` kTVM modules:
 *   1. Flattens product ports into flat leaf streams (replacing the proc body
 *      with a thin `demux -> exec @kernel -> mux` wrapper).
 *   2. Symbolically executes the SPSC proc DAG (inlining acyclic helpers,
 *      eliminating `mux`/`demux`/`tee`/`spec` overhead) into a compact
 *      deterministic Decision DAG.
 *   3. Recognizes both strict self-tail loops and Tail-Modulo-Constructor (TMC)
 *      forward-streaming loops (`wrap |tag` around direct self-`spawn`).
 *   4. Promotes finite unit-enum loop ports (`bit[]`, `order[]`, carry/borrow/mode)
 *      to in-register `reg r : enum(K)`.
 *   5. Promotes LIFO `bits[]`-like accumulator ports (e.g. `_lsb_trim`'s `z` or
 *      `_rev_bits`'s `acc`) to kernel-local `stack s : bits`.
 *   6. Gracefully skips wide-alphabet unions (`> maxUnionTags`, e.g. `ascii[]`
 *      in `djson.k`) and branching-recursive orchestrators, leaving them intact.
 */

import { S, cloneAst, createModule, walkStmts } from "../ast.mjs";
import { acyclicProcs, callGraph, maxCallsPerPath } from "../call-graph.mjs";
import {
  compileSchemaExprToPlist,
  isUnitSchema,
  mooreMinimize,
  plistToSchemaAst,
  productFields,
  schemasEquivalent,
  subPlist,
  unionTagInfo
} from "../schema.mjs";
import { choiceWidth } from "../../codecs/runtime/prefix-codec.mjs";

const BAIL = Symbol("BAIL");

function bail(reason = "bail") {
  const err = new Error(reason);
  err[BAIL] = true;
  throw err;
}

function toBitsLit(val, width) {
  return (val >>> 0).toString(2).padStart(width, "0");
}

function sanitize(raw) {
  const s = String(raw || "").replace(/^[@$%]/, "").replace(/[^A-Za-z0-9_]/g, "_");
  return /^[A-Za-z_]/.test(s) ? s : `k_${s}`;
}

/** Edges of a non-empty `closed-product` node, or null for a leaf (a union or `unit`). */
function productEdges(plist, nodeId) {
  const [kind, edges] = plist[nodeId];
  return kind === "closed-product" && edges.length > 0 ? edges : null;
}

/**
 * Flatten a concrete closed schema into leaf streams (splitting nested closed-products).
 * Empty `closed-product` (`unit`) is kept as a single unit leaf.
 */
function flattenLeaves(plist, nodeId = 0, path = []) {
  const edges = productEdges(plist, nodeId);
  if (edges) return edges.flatMap(([label, target]) => flattenLeaves(plist, target, [...path, label]));
  return [{
    path,
    pathKey: path.join("."),
    nodeId,
    plist: subPlist(plist, nodeId),
    isUnit: isUnitSchema(plist, nodeId)
  }];
}

// Symbolic values (SVal) of channels:
//   { kind: "bundle", fields: Map<label, SVal> }  a product
//   { kind: "cons", tag, tail, plist }            `tail` wrapped in `tag`, of schema `plist`
//   { kind: "port", p, depth, plist }             input leaf `p` after its first `depth` tags
//   { kind: "selfOut", q, plist }                 output leaf `q` of the recursive call
//   { kind: "unit" }

/** SVal of schema `plist`: a bundle for each product and `leaf(plist, index)` for each leaf, in order. */
function buildSVal(plist, leaf, box, nodeId = 0) {
  const edges = productEdges(plist, nodeId);
  if (!edges) return leaf(subPlist(plist, nodeId), box.next++);
  return {
    kind: "bundle",
    fields: new Map(edges.map(([label, target]) => [label, buildSVal(plist, leaf, box, target)]))
  };
}

function svalToLeaves(v) {
  return v.kind === "bundle" ? [...v.fields.values()].flatMap(svalToLeaves) : [v];
}

/**
 * Check if a leaf schema is a finite unit-only union enum (2..8 states, all payloads unit).
 */
function getUnitEnumInfo(plist) {
  const [kind, edges] = plist[0];
  if (kind !== "closed-union" || edges.length < 2 || edges.length > 8) return null;
  if (!edges.every(([, target]) => isUnitSchema(plist, target))) return null;
  return { states: edges.length, width: choiceWidth(edges.length) };
}

/**
 * Check if a leaf schema is a self-recursive LIFO bit-stackable union (e.g. `$bits = { 0: $bits, 1: $bits, _: unit }`),
 * with 1 terminal `unit` tag and 1 or 2 self-recursive tags, so that 1 stack bit stands for a pushed tag!
 */
function getBitStackSchemaInfo(plist) {
  const [kind, edges] = plist[0];
  if (kind !== "closed-union" || edges.length < 2 || edges.length > 5) return null;
  const termTags = [];
  const recTags = [];
  for (const [ord, [tag, target]] of edges.entries()) {
    if (isUnitSchema(plist, target)) termTags.push({ tag, ord });
    else if (schemasEquivalent(plist, 0, plist, target)) recTags.push({ tag, ord });
    else return null;
  }
  if (termTags.length !== 1 || recTags.length < 1 || recTags.length > 2) return null;
  return {
    tagWidth: choiceWidth(edges.length),
    termTag: termTags[0].tag,
    termOrd: termTags[0].ord,
    recTags,
    recTagToBit: new Map(recTags.map((r, i) => [r.tag, i]))
  };
}

/** `push_bits` or `unshift_bits` statements for the non-empty tag codes in `tokens`. */
function bitsStmts(op, dst, tokens) {
  return tokens
    .filter((tok) => tok.width > 0)
    .map((tok) => ({ op, dst, bits: toBitsLit(tok.ord, tok.width), width: tok.width }));
}

/**
 * Fuse eligible procedures in a concrete `mono` kTVM module into single-node
 * compiled `kernel`s (FSM, tail-loop, TMC streaming, register-promoted, and
 * virtual-stack kernels).
 */
export function fuseKernels(
  mod,
  {
    maxDecisionNodes = 192,
    maxEvalSteps = 3000,
    maxInlineDepth = 16,
    maxUnionTags = 12,
    enableVirtualStack = true
  } = {}
) {
  if (mod.layer !== "mono") {
    throw new Error("fuseKernels requires a concrete 'mono' kTVM module");
  }

  const schemaDecls = new Map((mod.schemas || []).map((s) => [s.name, s]));
  const procMap = new Map((mod.procs || []).map((p) => [p.name, p]));
  const plistCache = new Map();

  function resolvePlist(expr) {
    const key = JSON.stringify(expr);
    if (!plistCache.has(key)) {
      plistCache.set(key, mooreMinimize(compileSchemaExprToPlist(expr, schemaDecls, { allowOpen: false }), 0).plist);
    }
    return plistCache.get(key);
  }

  // Deduplicated schema interning for any new leaf schemas needed by kernel ports
  const emittedSchemas = cloneAst(mod.schemas || []);
  const schemaByMoore = new Map();
  for (const s of emittedSchemas) {
    schemaByMoore.set(mooreMinimize(resolvePlist(S.ref(s.name)), 0).key, S.ref(s.name));
  }
  let schemaSeq = 0;

  function internSchemaExpr(plist, hint) {
    const min = mooreMinimize(plist, 0);
    if (isUnitSchema(min.plist, 0)) return S.unit();
    if (schemaByMoore.has(min.key)) return schemaByMoore.get(min.key);
    const { decls, rootExpr } = plistToSchemaAst(min.plist, `$${sanitize(hint)}_k${schemaSeq++}`);
    for (const d of decls) {
      emittedSchemas.push(d);
      schemaDecls.set(d.name, d);
    }
    schemaByMoore.set(min.key, rootExpr);
    return rootExpr;
  }

  const calls = callGraph(mod.procs);
  const acyclic = acyclicProcs(calls);
  const emittedKernels = cloneAst(mod.kernels || []);
  const existingKernelNames = new Set(emittedKernels.map((k) => k.name));
  const newProcs = [];
  const helperProcs = [];

  const stats = {
    fusedFSMs: 0,
    fusedLoops: 0,
    tmcLoops: 0,
    registerPromotions: 0,
    stackKernels: 0,
    skippedWideOrComplex: 0
  };

  let helperSeq = 0;

  /** Only single-pass procs and linear self-recursion can become a kernel. */
  function isFusible(proc) {
    const isLoop = calls.get(proc.name).has(proc.name);
    if (!isLoop && !acyclic.has(proc.name)) return false;
    if (isLoop && (proc.attrs?.includes("branching") || maxCallsPerPath(proc.body, proc.name) > 1)) return false;
    // Don't fuse trivial 1-statement `splice`/`exec` wrappers
    return proc.body.length > 2 || proc.body.some((s) => !["splice", "exec", "const_unit"].includes(s.op));
  }

  for (const proc of mod.procs || []) {
    if (!isFusible(proc)) {
      newProcs.push(cloneAst(proc));
      continue;
    }
    const compiled = trySymbolicFuseProc(proc);
    if (!compiled) {
      stats.skippedWideOrComplex += 1;
      newProcs.push(cloneAst(proc));
      continue;
    }

    newProcs.push(emitKernelFromDecisionDag(proc, compiled));
    if (compiled.isLoop) {
      stats.fusedLoops += 1;
      if (compiled.hasTmcEmit) stats.tmcLoops += 1;
      stats.registerPromotions += compiled.regPorts.size;
      if (compiled.stackPort) stats.stackKernels += 1;
    } else {
      stats.fusedFSMs += 1;
    }
  }

  // --- Core Symbolic Evaluator over Concrete `kTVM` `proc` DAG ---

  function trySymbolicFuseProc(proc) {
    const hasSelf = calls.get(proc.name).has(proc.name);
    const inPortPlists = proc.inputs.map((p) => resolvePlist(p.schema));
    const outPortPlists = proc.outputs.map((p) => resolvePlist(p.schema));
    const leavesOf = (ports, plists) =>
      ports.flatMap((port, i) => flattenLeaves(plists[i], 0, ports.length === 1 ? [] : [port.name.slice(1)]));
    const inLeaves = leavesOf(proc.inputs, inPortPlists);
    const outLeaves = leavesOf(proc.outputs, outPortPlists);

    const P = inLeaves.length;
    const Q = outLeaves.length;
    if (P === 0 || Q === 0 || P > 6 || Q > 4) return null;

    // Bail early on wide-alphabet schemas (`ascii[]`/`unicode[]`)
    if (inLeaves.some(({ plist: [[kind, edges]] }) => kind === "closed-union" && edges.length > maxUnionTags)) return null;

    let nodeIdSeq = 0;
    let evalSteps = 0;
    const dnodeByKey = new Map();
    const plistKeyCache = new WeakMap();
    const FAIL_NODE = { id: -1, kind: "fail" };
    let hasLoopLeaf = false;
    let hasTmcEmit = false;
    let hasFail = false;

    const getPlKey = (pl) => {
      if (!plistKeyCache.has(pl)) plistKeyCache.set(pl, mooreMinimize(pl, 0).key);
      return plistKeyCache.get(pl);
    };

    /** The decision node of `obj`, shared by all nodes with the same `key`. */
    const allocDNode = (obj, key) => {
      const text = JSON.stringify([obj.kind, key]);
      if (!dnodeByKey.has(text)) {
        if (nodeIdSeq >= maxDecisionNodes) bail("maxDecisionNodes");
        dnodeByKey.set(text, { id: nodeIdSeq++, ...obj });
      }
      return dnodeByKey.get(text);
    };
    const codeKey = (tokens) => tokens.map((t) => [t.ord, t.width]);
    const exprKey = (e) => (e.kind === "const" ? codeKey(e.tokens) : [e.p, e.consumeCount, codeKey(e.prefix)]);
    const shiftKey = (tokens) => tokens.map((t) => [t.width, getPlKey(t.nextPlist)]);

    const tick = () => {
      if (++evalSteps > maxEvalSteps) bail("maxEvalSteps");
    };

    /** The tags read in turn from a stream of schema `plist`: { tag, ord, width, nextPlist }. */
    function readTags(plist, tags, reason) {
      let cur = plist;
      return tags.map((tag) => {
        const info = unionTagInfo(cur, 0, tag);
        if (!info) bail(reason);
        cur = subPlist(cur, info.targetId);
        return { tag, ord: info.ordinal, width: info.width, nextPlist: cur };
      });
    }
    /** Schema of what follows `tokens` in a stream of schema `plist`. */
    const restAfter = (plist, tokens) => (tokens.length > 0 ? tokens[tokens.length - 1].nextPlist : plist);

    /** The tags wrapped around `v`, outermost first, and the value `inner` in them. */
    function unwrap(v, reason) {
      const prefix = [];
      let inner = v;
      for (; inner.kind === "cons"; inner = inner.tail) {
        const info = unionTagInfo(inner.plist, 0, inner.tag);
        if (!info) bail(reason);
        prefix.push({ tag: inner.tag, ord: info.ordinal, width: info.width });
      }
      return { prefix, inner };
    }

    const tagsOf = (tokens) => tokens.map((t) => t.tag);

    /**
     * Compile an output leaf SVal into:
     *   - `{ kind: "const", tokens: [{ tag, ord, width }] }`
     *   - `{ kind: "splice", prefix: [{ tag, ord, width }], p, consumeCount }`
     *
     * When `forLoop === true`, `port(p, depth)` shifts ONLY `depth` actually consumed
     * tokens (leaving peeked-but-unconsumed tokens untouched in `%p`) and keeps `prefix`
     * strictly equal to explicitly `wrap`ped tags.
     */
    function compileLeafOutExpr(v, st, expectedPlist, { forLoop = false } = {}) {
      const { prefix, inner } = unwrap(v, "cons-tag-info");
      if (inner.kind === "unit") return { kind: "const", tokens: prefix };
      if (inner.kind !== "port") bail("leaf-out-expr");
      const { p, depth, plist } = inner;
      const expectedAfter = (tokens, reason) => restAfter(expectedPlist, readTags(expectedPlist, tagsOf(tokens), reason));
      if (forLoop) {
        // Leave any unconsumed peeked tags `st.peeks[p].slice(depth)` in `%p`!
        if (!schemasEquivalent(plist, 0, expectedAfter(prefix, "loop-prefix-schema"), 0)) bail("loop-tail-schema");
        return { kind: "splice", prefix, p, consumeCount: depth };
      }

      // Emit leaf: re-emit unconsumed peeked tags in order so all `st.peeks[p]` can be shifted cleanly.
      const unconsumed = readTags(plist, st.peeks[p].slice(depth), "emit-unconsumed-info");
      const tailPlist = restAfter(plist, unconsumed);
      const allPrefix = [...prefix, ...unconsumed];
      // The remaining unit is drained at the exit. The output is fully known.
      if (st.drained[p] || isUnitSchema(tailPlist, 0)) return { kind: "const", tokens: allPrefix };
      // Verify tail schema matches expected suffix schema (after prefix + unconsumed)
      if (!schemasEquivalent(tailPlist, 0, expectedAfter(allPrefix, "emit-prefix-schema"), 0)) bail("emit-tail-schema");
      // Kernel `push_bits` does not advance `dst.prodSchema`, so `splice` after non-empty prefix
      // requires `tailPlist` to remain schema-equivalent to `expectedPlist` (true for all recursive streams!).
      if (allPrefix.length > 0 && !schemasEquivalent(tailPlist, 0, expectedPlist, 0)) bail("emit-nonrec-splice");
      return { kind: "splice", prefix: allPrefix, p, consumeCount: st.peeks[p].length };
    }

    /** Input ports whose undrained rest a `drain` of `v` leaves non-unit. */
    function nonUnitDrains(v, st) {
      if (!v || v.kind === "unit") return [];
      if (v.kind === "cons") return nonUnitDrains(v.tail, st);
      if (v.kind === "bundle") return [...v.fields.values()].flatMap((c) => nonUnitDrains(c, st));
      if (v.kind !== "port") bail();
      const rest = restAfter(v.plist, readTags(v.plist, st.peeks[v.p].slice(v.depth)));
      return isUnitSchema(rest, 0) ? [] : [v.p];
    }

    function makeEmitLeaf(outVals, st) {
      const outLeafVals = outVals.flatMap(svalToLeaves);
      if (outLeafVals.length !== Q) bail();
      const outExprs = outLeafVals.map((lv, q) => compileLeafOutExpr(lv, st, outLeaves[q].plist));

      // Verify no input port is spliced twice across outputs (SPSC linearity!)
      const spliced = outExprs.filter((e) => e.kind === "splice").map((e) => e.p);
      if (new Set(spliced).size !== spliced.length) bail();

      // Compute exact shifts and remaining drains per input port.
      // A tee alias may have inspected more tags since a symbolic drain.
      // The guard runs after every peeked tag above has been shifted.
      const shiftTokens = inLeaves.map((l, p) => readTags(l.plist, st.peeks[p]));
      const drainGuards = inLeaves.map((l, p) => (spliced.includes(p) ? null : restAfter(l.plist, shiftTokens[p])));

      return allocDNode(
        { kind: "emit", outExprs, shiftTokens, drainGuards },
        [outExprs.map(exprKey), shiftTokens.map(shiftKey), drainGuards.map((d) => d && getPlKey(d))]
      );
    }

    function makeLoopLeaf(outVals, st) {
      const nextInLeafVals = st.selfCall.nextArgs.flatMap(svalToLeaves);
      if (nextInLeafVals.length !== P) bail("self-arity");

      // Check TMC output wrapping around `selfOut(q)`
      const outLeafVals = outVals.flatMap(svalToLeaves);
      if (outLeafVals.length !== Q) bail("loop-out-arity");
      const outEmitPrefixes = outLeafVals.map((v, q) => {
        const { prefix, inner } = unwrap(v, "tmc-prefix-info");
        if (inner.kind !== "selfOut" || inner.q !== q) bail("not-tmc-selfout");
        if (prefix.length > 0) hasTmcEmit = true;
        return prefix;
      });

      const nextExprs = nextInLeafVals.map((nv, p) => {
        const { plist } = inLeaves[p];
        const expr = compileLeafOutExpr(nv, st, plist, { forLoop: true });
        // Terminal-keep equivalence: on non-unit-enum ports (e.g. `$bits`), if `p` was peeked
        // all the way to terminal tag `t` (`st.drained[p] === true`, last peek === `t`) and the
        // recursive call passes `const([t])` (e.g. `pop_lsb_bit` or `drop2` clamping at `_`),
        // leaving `t` unshifted on `%p` (`consumeCount = st.peeks[p].length - 1`) is bit-exact!
        const kept = st.peeks[p].slice(0, -1);
        const isTerminalKept =
          !getUnitEnumInfo(plist) &&
          expr.kind === "const" &&
          expr.tokens.length === 1 &&
          st.drained[p] &&
          st.peeks[p][kept.length] === expr.tokens[0].tag &&
          schemasEquivalent(restAfter(plist, readTags(plist, kept)), 0, plist, 0);
        return isTerminalKept ? { kind: "splice", prefix: [], p, consumeCount: kept.length } : expr;
      });

      // Verify every non-constant port maps to itself (no port permutation in-place)
      if (nextExprs.some((e, p) => e.kind === "splice" && e.p !== p)) bail("port-permute");

      // Record any non-unit drain where port `p` is NOT kept live in `nextExprs[p]`
      // (a `drain` on a `tee`'d copy of a still-live port `p` is redundant because `p` remains owned!).
      const droppedDrainFull = nextExprs.map((e, p) => st.mustDrainNonUnit[p] && e.kind !== "splice");

      // Compute exact bit shifts per port (ONLY `consumeCount` tokens for splice ports!)
      const shiftTokens = nextExprs.map((e, p) =>
        readTags(inLeaves[p].plist, e.kind === "splice" ? st.peeks[p].slice(0, e.consumeCount) : [], "loop-shift-info")
      );

      hasLoopLeaf = true;
      return allocDNode(
        { kind: "loop", nextExprs, outEmitPrefixes, shiftTokens, droppedDrainFull },
        [nextExprs.map(exprKey), outEmitPrefixes.map(codeKey), shiftTokens.map(shiftKey), droppedDrainFull]
      );
    }

    /** What remains of port value `val` after its next tag, whose payload is node `targetId`. */
    const payloadOf = ({ p, depth, plist }, targetId) =>
      isUnitSchema(plist, targetId)
        ? { kind: "unit" }
        : { kind: "port", p, depth: depth + 1, plist: subPlist(plist, targetId) };

    /**
     * Symbolically inspect a single union SVal `val`, calling `onTag(tag, payloadVal, nextSt)`
     * or `onFail(st)` if impossible.
     */
    function inspectUnion(val, st, onTag, onFail) {
      tick();
      if (val.kind === "cons") return onTag(val.tag, val.tail, st);
      if (val.kind !== "port") bail();
      const { p, depth, plist } = val;
      const [kind, edges] = plist[0];
      if (kind !== "closed-union" || edges.length > maxUnionTags) bail();

      if (depth < st.peeks[p].length) {
        const tag = st.peeks[p][depth];
        const info = unionTagInfo(plist, 0, tag);
        return info ? onTag(tag, payloadOf(val, info.targetId), st) : onFail(st);
      }

      const readNext = ([tag, targetId]) => {
        const payload = payloadOf(val, targetId);
        const nextSt = {
          ...st,
          peeks: st.peeks.map((tags, i) => (i === p ? [...tags, tag] : tags)),
          drained: st.drained.map((isDrained, i) => (i === p ? isDrained || payload.kind === "unit" : isDrained))
        };
        return onTag(tag, payload, nextSt);
      };
      // Singleton 1-tag union (`width === 0`): no peek bits needed, step deterministically!
      if (edges.length === 1) return readNext(edges[0]);

      // Branch decision node `peek(p, depth)`!
      const offsetBits = readTags(inLeaves[p].plist, st.peeks[p]).reduce((sum, t) => sum + t.width, 0);
      const width = choiceWidth(edges.length);
      const cases = Object.create(null);
      for (const [ord, edge] of edges.entries()) {
        cases[edge[0]] = { ord, bits: toBitsLit(ord, width), node: readNext(edge) };
      }
      // Redundant-peek elimination: if all tags lead to the exact same canonical DNode,
      // collapse this peek node directly (only skip bit-validation when the alphabet fills
      // all `2^width` codes OR when the collapsed sub-DAG never shifts `p` past `depth`!).
      const caseVals = Object.values(cases);
      const firstTarget = caseVals[0].node;
      if (caseVals.every((c) => c.node === firstTarget)) {
        const seen = new Set();
        const shiftsAtOrPastDepth = (n) => {
          if (seen.has(n)) return false;
          seen.add(n);
          if (n.kind !== "peek") return n.shiftTokens?.[p].length > depth;
          return (n.p === p && n.depth >= depth) || Object.values(n.cases).some((c) => shiftsAtOrPastDepth(c.node));
        };
        const isFullPowerOf2 = edges.length === (1 << width);
        if (isFullPowerOf2 || !shiftsAtOrPastDepth(firstTarget)) return firstTarget;
      }

      return allocDNode(
        { kind: "peek", p, depth, offsetBits, width, cases },
        [p, depth, offsetBits, width, caseVals.map((c) => [c.bits, c.node.id])]
      );
    }

    /** Env entry of a channel before anything is written to it. */
    const unwritten = (plist) => ({ kind: "unwritten", plist });

    /**
     * Symbolically execute a block of kTVM statements in `env` with explicit CPS
     * `(onDone(finalEnv, finalSt), onFail(st))`. Neither `env` nor `st` is ever changed in place.
     */
    function symExecBlock(stmts, idx, env, st, inlineDepth, onDone, onFail) {
      tick();
      if (idx >= stmts.length) return onDone(env, st);
      const s = stmts[idx];
      const cont = (nextEnv, nextSt) => symExecBlock(stmts, idx + 1, nextEnv, nextSt, inlineDepth, onDone, onFail);
      const bind = (...entries) => new Map([...env, ...entries]);

      switch (s.op) {
        case "chan":
          return cont(bind([s.name, unwritten(resolvePlist(s.schema))]), st);
        case "barrier":
          return cont(env, st);
        case "const_unit":
          return cont(bind([s.dst, { kind: "unit" }]), st);
        case "splice":
        case "gate":
          return cont(bind([s.dst, env.get(s.src)]), st);
        case "tee":
          return cont(bind(...s.dsts.map((d) => [d, env.get(s.src)])), st);
        case "drain": {
          const ports = nonUnitDrains(env.get(s.src), st);
          const mustDrainNonUnit = st.mustDrainNonUnit.map((must, p) => must || ports.includes(p));
          return cont(env, { ...st, mustDrainNonUnit });
        }
        case "mux": {
          const nameByLabel = new Map(s.fields.map((f) => [f.label, f.name]));
          const labels = productFields(resolvePlist(s.schema), 0).map((f) => f.label);
          const fields = new Map(labels.map((label) => [label, env.get(nameByLabel.get(label))]));
          return cont(bind([s.dst, { kind: "bundle", fields }]), st);
        }
        case "demux": {
          const val = env.get(s.src);
          if (val?.kind !== "bundle") bail();
          return cont(bind(...s.fields.map((f) => [f.name, val.fields.get(f.label)])), st);
        }
        case "wrap": {
          const dst = env.get(s.dst);
          if (dst?.kind !== "unwritten") bail();
          return cont(bind([s.dst, { kind: "cons", tag: s.tag, tail: env.get(s.src), plist: dst.plist }]), st);
        }
        case "match":
          return inspectUnion(
            env.get(s.src),
            st,
            (tag, payload, nextSt) => (tag === s.tag ? cont(bind([s.dst, payload]), nextSt) : onFail(nextSt)),
            onFail
          );
        case "coerce": {
          const dPl = resolvePlist(s.dstSchema);
          const val = env.get(s.src);
          if (schemasEquivalent(resolvePlist(s.srcSchema), 0, dPl, 0)) return cont(bind([s.dst, val]), st);
          // Re-tag known `cons` values (common in variant widening/narrowing!)
          if (val.kind !== "cons") bail();
          return unionTagInfo(dPl, 0, val.tag) ? cont(bind([s.dst, { ...val, plist: dPl }]), st) : onFail(st);
        }
        case "switch": {
          // Inspect all non-wildcard switch inputs sequentially!
          const needed = [...s.inputs.keys()].filter((j) => s.arms.some((a) => a.patterns[j].kind === "tag"));
          const observedTags = new Array(s.inputs.length).fill(null);
          const inspectNext = (k, curSt) => {
            if (k >= needed.length) {
              const arm = s.arms.find((a) => a.patterns.every((p, j) => p.kind !== "tag" || p.tag === observedTags[j]));
              const chosen = arm ? arm.body : s.defaultBody;
              return chosen ? symExecBlock(chosen, 0, env, curSt, inlineDepth, cont, onFail) : onFail(curSt);
            }
            const j = needed[k];
            const onTag = (tag, _payload, nextSt) => {
              observedTags[j] = tag;
              return inspectNext(k + 1, nextSt);
            };
            return inspectUnion(env.get(s.inputs[j]), curSt, onTag, onFail);
          };
          return inspectNext(0, st);
        }
        case "spec": {
          const brEnv = new Map([...s.inputs, ...s.outputs].map((v) => [v, env.get(v)]));
          const tryBranch = (bIdx, curSt) => {
            if (bIdx >= s.branches.length) return onFail(curSt);
            return symExecBlock(
              s.branches[bIdx].body,
              0,
              brEnv,
              curSt,
              inlineDepth,
              (outEnv, okSt) => cont(bind(...s.outputs.map((v) => [v, outEnv.get(v)])), okSt),
              // Roll back local side effects of the failed speculative branch while preserving
              // `peeks` and `drained` already committed by ancestor `peek` nodes along this path!
              (failSt) => tryBranch(bIdx + 1, { ...curSt, peeks: failSt.peeks, drained: failSt.drained })
            );
          };
          return tryBranch(0, st);
        }
        case "spawn": {
          // 1. Direct self-recursion -> tail-loop or TMC streaming loop!
          if (s.target === proc.name) {
            if (st.selfCall !== null || inlineDepth > 0) bail();
            const box = { next: 0 };
            const selfOut = (plist, q) => ({ kind: "selfOut", q, plist });
            const outputs = s.outputs.map((v, i) => [v, buildSVal(outPortPlists[i], selfOut, box)]);
            return cont(bind(...outputs), { ...st, selfCall: { nextArgs: s.inputs.map((v) => env.get(v)) } });
          }

          // 2. Acyclic helper proc -> inline symbolically!
          // (an external recursive call stays in the outer proc orchestrator)
          if (!acyclic.has(s.target) || inlineDepth >= maxInlineDepth) bail();
          const callee = procMap.get(s.target);
          const subEnv = new Map([
            ...callee.inputs.map((p, i) => [p.name, env.get(s.inputs[i])]),
            ...callee.outputs.map((p) => [p.name, unwritten(resolvePlist(p.schema))])
          ]);
          const onReturn = (doneEnv, doneSt) =>
            cont(bind(...s.outputs.map((v, i) => [v, doneEnv.get(callee.outputs[i].name)])), doneSt);
          return symExecBlock(callee.body, 0, subEnv, st, inlineDepth + 1, onReturn, onFail);
        }
        default:
          bail();
      }
    }

    try {
      const initSt = {
        peeks: inLeaves.map(() => []), // tags read from each input leaf so far
        drained: inLeaves.map((l) => l.isUnit),
        mustDrainNonUnit: inLeaves.map(() => false),
        selfCall: null
      };
      const inBox = { next: 0 };
      const inPort = (plist, p) => ({ kind: "port", p, depth: 0, plist });
      const initEnv = new Map([
        ...proc.inputs.map((port, i) => [port.name, buildSVal(inPortPlists[i], inPort, inBox)]),
        ...proc.outputs.map((port, i) => [port.name, unwritten(outPortPlists[i])])
      ]);

      const onDone = (finalEnv, finalSt) => {
        const outVals = proc.outputs.map((o) => finalEnv.get(o.name));
        return finalSt.selfCall ? makeLoopLeaf(outVals, finalSt) : makeEmitLeaf(outVals, finalSt);
      };
      const onFail = () => {
        hasFail = true;
        return FAIL_NODE;
      };
      const root = symExecBlock(proc.body, 0, initEnv, initSt, 0, onDone, onFail);

      if (root === FAIL_NODE) return null;
      if (hasSelf && !hasLoopLeaf) return null;

      const compiled = { isLoop: hasLoopLeaf, hasTmcEmit, hasFail, inLeaves, outLeaves, inPortPlists, outPortPlists, root };
      return { ...compiled, ...promotePorts(compiled) };
    } catch (err) {
      if (err && err[BAIL]) {
        if (process.env.KTVM_OPT_DEBUG) {
          console.error(`[fuse-kernel bail] ${proc.name}: ${err.message} (stack: ${err.stack?.split("\n")[2]?.trim()})`);
        }
        return null;
      }
      throw err;
    }
  }

  /**
   * Input leaves that a loop kernel does not keep as streams:
   *   - `regPorts`: p -> enum info, held in a register
   *   - `unshiftAccPorts` / `unshiftOutToPort`: p -> q and q -> p, prepended directly onto output `q`
   *   - `stackPort`: { p, info, outIdx } or null, held in a virtual bit-stack that an exit
   *     flushes to output `outIdx` (-1: every exit discards it)
   */
  function promotePorts({ isLoop, inLeaves, outLeaves, root }) {
    const regPorts = new Map();
    const unshiftAccPorts = new Map();
    const unshiftOutToPort = new Map();
    let stackPort = null;
    if (!isLoop) return { regPorts, unshiftAccPorts, unshiftOutToPort, stackPort };

    // Actually reachable decision nodes
    const reachable = new Set([root]);
    for (const n of reachable) {
      if (n.kind === "peek") for (const c of Object.values(n.cases)) reachable.add(c.node);
    }
    const nodesOf = (kind) => [...reachable].filter((n) => n.kind === kind);
    const loops = nodesOf("loop");
    const emits = nodesOf("emit");
    const peeks = nodesOf("peek");
    const isToken = (e) => e.kind === "const" && e.tokens.length === 1;
    const isUnread = (e) => e.kind === "splice" && e.consumeCount === 0;
    /** The outputs that port `p` is spliced to at the exits (-1: none). */
    const exitOutputs = (p) =>
      [...new Set(emits.map((n) => n.outExprs.findIndex((e) => e.kind === "splice" && e.p === p)))];

    for (const [p, { plist }] of inLeaves.entries()) {
      const updates = loops.map((n) => n.nextExprs[p]);

      // Identify finite-enum register ports (e.g. `c`, `b`, `mode`, `ord`)!
      const enumInfo = getUnitEnumInfo(plist);
      const isKept = (e) => isUnread(e) && e.prefix.length === 0;
      if (enumInfo && updates.every((e) => isToken(e) || isKept(e)) && updates.some(isToken)) {
        regPorts.set(p, enumInfo);
        continue;
      }

      // Identify write-only prepend accumulators -> `unshift_bits` directly onto output `q`!
      // (Handles `rev_bits`, `half_max_tally`, `f64_rev_step`, `f64_lsb_inc_step`, `f64_prepend_zeros`
      // with ZERO virtual stack overhead and full multi-input `chunk_table` + SWAR support!)
      if (peeks.some((n) => n.p === p) || !updates.every(isUnread) || !updates.some((e) => e.prefix.length > 0)) continue;
      // Every reachable `emit` leaf must splice `p` to the SAME output `q` with matching schema!
      const [q = -1, ...others] = exitOutputs(p);
      if (q < 0 || others.length > 0 || unshiftOutToPort.has(q)) continue;
      if (!schemasEquivalent(plist, 0, outLeaves[q].plist, 0)) continue;
      // Output `q` must NOT also emit forward TMC `push_bits` in any loop leaf!
      if (loops.some((n) => n.outEmitPrefixes[q].length > 0)) continue;
      unshiftAccPorts.set(p, q);
      unshiftOutToPort.set(q, p);
    }

    // Identify a read/write virtual LIFO bit-stack port (e.g. `_lsb_trim`'s `z`)!
    // At most 1 virtual stack per kernel (matches stack_table_step!)
    for (const [p, { plist }] of enableVirtualStack ? inLeaves.entries() : []) {
      const info = regPorts.has(p) || unshiftAccPorts.has(p) ? null : getBitStackSchemaInfo(plist);
      if (!info) continue;
      // Check loop updates: ONLY LIFO push of recTags, LIFO pop, identity, or clear/const(termTag)!
      const updates = loops.map((n) => n.nextExprs[p]);
      const isPush = (e) => isUnread(e) && e.prefix.length > 0 && e.prefix.every((tok) => info.recTagToBit.has(tok.tag));
      const isPopOrKeep = (e) => e.kind === "splice" && e.prefix.length === 0;
      const isClear = (e) => isToken(e) && e.tokens[0].tag === info.termTag;
      if (!updates.every((e) => isPush(e) || isPopOrKeep(e) || isClear(e)) || !updates.some(isPush)) continue;
      // Check exit leaves: must either discard (`drain`) OR splice cleanly to one output!
      const outputs = exitOutputs(p);
      if (outputs.length !== 1) continue;
      stackPort = { p, info, outIdx: outputs[0] };
      break;
    }

    // Validate loop-step invariants for all non-promoted ports & dropped drains!
    for (const n of loops) {
      const makesProgress = n.nextExprs.map((e, p) => {
        const isStack = stackPort?.p === p;
        if (n.droppedDrainFull[p] && !regPorts.has(p) && !isStack) bail("dropped-drain-in-loop");
        if (regPorts.has(p)) return e.kind === "const";
        if (unshiftAccPorts.has(p)) return false;
        if (isStack) return e.kind === "const" || e.consumeCount > 0;
        if (e.kind === "const") bail("const-stream-in-loop");
        if (e.prefix.length > 0) bail("prepend-stream-in-loop");
        return n.shiftTokens[p].some((t) => t.width > 0);
      });
      if (!makesProgress.includes(true)) bail("zero-progress-loop");
    }

    // Must only have single-level peek (`depth === 0`) on stack ports, and every non-empty
    // branch of a `peek(sp)` MUST consume `sp` (since `stack_pop` pops 1 bit eagerly!).
    if (stackPort) {
      const { p: sp, info } = stackPort;
      const verifyConsumes = (node, seen) => {
        if (seen.has(node)) return;
        seen.add(node);
        if (node.kind === "loop" && isUnread(node.nextExprs[sp])) bail("unconsumed-stack-pop");
        if (node.kind !== "peek") return;
        if (node.p === sp) bail("nested-stack-peek");
        for (const c of Object.values(node.cases)) verifyConsumes(c.node, seen);
      };
      for (const n of peeks.filter((peek) => peek.p === sp)) {
        if (n.depth > 0) bail("deep-stack-peek");
        for (const [tag, c] of Object.entries(n.cases)) {
          if (tag !== info.termTag) verifyConsumes(c.node, new Set());
        }
      }
    }
    return { regPorts, unshiftAccPorts, unshiftOutToPort, stackPort };
  }

  // --- Emit Concrete `kTVM` `kernel` Basic-Block CFG from Decision DAG ---

  /**
   * Statements that split products into leaves and build them again, in fresh channels
   * `%<prefix>_<hint>_<n>`.
   */
  function newLeafWiring(prefix) {
    const stmts = [];
    let seq = 0;
    const declare = (hint, plist, schemaHint) => {
      const name = `%${prefix}_${hint}_${seq++}`;
      stmts.push({ op: "chan", name, schema: internSchemaExpr(plist, schemaHint) });
      return name;
    };
    /** Demux `src` down to its leaves and pass the channel of each one to `onLeaf`. */
    const split = (src, plist, nodeId, schemaHint, onLeaf) => {
      const edges = productEdges(plist, nodeId);
      if (!edges) {
        onLeaf(src);
        return;
      }
      const fields = edges.map(([label, target]) => ({ label, name: declare(label, subPlist(plist, target), label) }));
      stmts.push({ op: "demux", src, schema: internSchemaExpr(subPlist(plist, nodeId), schemaHint), fields });
      edges.forEach(([, target], i) => split(fields[i].name, plist, target, schemaHint, onLeaf));
    };
    /** Mux the next channels of `leaves` into a value of node `nodeId`, in `dst` if given; returns its channel. */
    const build = (leaves, plist, nodeId, schemaHint, dst = null) => {
      const edges = productEdges(plist, nodeId);
      if (!edges) {
        const leaf = leaves.shift();
        if (dst && leaf !== dst) stmts.push({ op: "splice", src: leaf, dst });
        return dst || leaf;
      }
      const fields = edges.map(([label, target]) => ({ label, name: build(leaves, plist, target, schemaHint) }));
      const plistHere = subPlist(plist, nodeId);
      const out = dst || declare("mux", plistHere, schemaHint);
      stmts.push({ op: "mux", fields, dst: out, schema: internSchemaExpr(plistHere, schemaHint) });
      return out;
    };
    return { stmts, declare, split, build };
  }

  /**
   * Proc on flat leaf ports that runs a copy of the original `proc`: `entry` hands off to it
   * if the initial value of a stack port is not empty at runtime!
   */
  function addFallbackProc(proc, { inPortPlists, outPortPlists }, kInputs, kOutputs) {
    const fbName = `@${sanitize(proc.name)}_fb_${helperSeq++}`;
    const origCopy = { ...cloneAst(proc), name: `@${sanitize(proc.name)}_orig_${helperSeq++}` };
    walkStmts(origCopy.body, (s) => {
      if (s.op === "spawn" && s.target === proc.name) s.target = origCopy.name;
    });

    const { stmts, declare, split, build } = newLeafWiring("fb");
    const leaves = kInputs.map((port) => port.name);
    const inputs = inPortPlists.map((plist) => build(leaves, plist, 0, "fb"));
    const outputs = outPortPlists.map((plist, i) => declare(`out${i}`, plist, "fbo"));
    stmts.push({ op: "spawn", target: origCopy.name, schemaArgs: [], inputs, outputs, after: null, token: null });
    const outNames = kOutputs.map((port) => port.name);
    outputs.forEach((out, i) => {
      split(out, outPortPlists[i], 0, "fb", (leaf) => stmts.push({ op: "splice", src: leaf, dst: outNames.shift() }));
    });

    helperProcs.push(origCopy);
    return {
      name: fbName,
      params: [],
      inputs: cloneAst(kInputs),
      outputs: cloneAst(kOutputs),
      attrs: [],
      body: stmts
    };
  }

  /** Add the kernel of `proc` to `emittedKernels`; returns the wrapper proc that takes the place of `proc`. */
  function emitKernelFromDecisionDag(proc, compiled) {
    const { inLeaves, outLeaves, root, regPorts, unshiftAccPorts, unshiftOutToPort, stackPort, isLoop, hasTmcEmit } =
      compiled;

    let kName = `@${sanitize(proc.name)}_k`;
    while (existingKernelNames.has(kName)) kName = `@${sanitize(proc.name)}_k${helperSeq++}`;
    existingKernelNames.add(kName);

    const portsOf = (leaves, prefix) =>
      leaves.map((l, i) => ({
        name: `%${prefix}${i}_${sanitize(l.pathKey || (prefix === "i" ? "in" : "out"))}`,
        schema: internSchemaExpr(l.plist, `k${prefix}${i}`)
      }));
    const kInputs = portsOf(inLeaves, "i");
    const kOutputs = portsOf(outLeaves, "o");
    const kInNames = kInputs.map((port) => port.name);
    const kOutNames = kOutputs.map((port) => port.name);
    const streamPorts = [...inLeaves.keys()].filter(
      (p) => !regPorts.has(p) && !unshiftAccPorts.has(p) && stackPort?.p !== p
    );
    const regName = (p) => `r${p}`;
    const stackName = stackPort && `s${stackPort.p}`;

    const blocks = [];
    let blkSeq = 0;
    const freshLbl = (p) => `${p}_${blkSeq++}`;
    const emitBlock = (label, stmts, term) => blocks.push({ label, stmts, term });
    const goto = (target) => ({ op: "goto", target });
    const switchBits = (src, cases, defaultTarget = "err") => ({ op: "switch_bits", src, cases, defaultTarget });
    const peekBits = (dst, p, offset, width) =>
      ({ op: "peek_bits", dst, src: kInNames[p], offset, width, onEof: "err" });
    const popStack = (dst, onEmpty) => ({ op: "stack_pop", dst, stack: stackName, width: 1, onEmpty });
    const dropLastTag = (p, width) => [
      { op: "shift_tag", src: kInNames[p], width, nextSchema: S.unit() },
      { op: "drain_guard", src: kInNames[p], schema: S.unit() }
    ];
    const shiftStreams = (dnode) => streamPorts.flatMap((p) =>
      dnode.shiftTokens[p].map((tok) => ({
        op: "shift_tag",
        src: kInNames[p],
        width: tok.width,
        nextSchema: internSchemaExpr(tok.nextPlist, `st${p}`)
      }))
    );

    const fallbackProc = stackPort ? addFallbackProc(proc, compiled, kInputs, kOutputs) : null;
    const loopHeaderLabel = regPorts.size > 0 || stackPort ? "loop_hdr" : "entry";
    const slowStepLabel = "slow_step";

    // Preamble `entry` initializing promoted `reg`s and checking the stack: every step
    // ends in the entry label of the next one.
    let curLbl = "entry";
    // Read initial enum values from promoted register ports & drain them to unit!
    [...regPorts].forEach(([p, info], idx) => {
      const isLast = idx === regPorts.size - 1 && !stackPort;
      const nextLbl = isLast ? loopHeaderLabel : freshLbl("init");
      const tmp = `%ir_${p}`;
      const cases = [];
      for (let ord = 0; ord < info.states; ord++) {
        const setLbl = freshLbl(`set_r${p}_${ord}`);
        cases.push({ bits: toBitsLit(ord, info.width), target: setLbl });
        const setReg = { op: "set_reg", reg: regName(p), value: ord };
        emitBlock(setLbl, [...dropLastTag(p, info.width), setReg], goto(nextLbl));
      }
      emitBlock(curLbl, [peekBits(tmp, p, 0, info.width)], switchBits(tmp, cases));
      curLbl = nextLbl;
    });
    if (stackPort?.outIdx >= 0) {
      // Don't even need `%in_p` to be empty: stack accumulates new prepended tags,
      // and on exit we pop stack then `splice %in_p -> %out`!
      emitBlock(curLbl, [], goto(loopHeaderLabel));
    } else if (stackPort) {
      // Stack discarded on exit (e.g. `_lsb_trim`): verify initial `%z` starts with `termTag`,
      // shift + drain it, otherwise handoff to fallbackProc!
      const { p, info } = stackPort;
      const tmp = `%iz_${p}`;
      const emptyOkLbl = freshLbl("stack_init_ok");
      const fbLbl = freshLbl("stack_init_fb");
      const cases = [{ bits: toBitsLit(info.termOrd, info.tagWidth), target: emptyOkLbl }];
      emitBlock(curLbl, [peekBits(tmp, p, 0, info.tagWidth)], switchBits(tmp, cases, fbLbl));
      emitBlock(emptyOkLbl, dropLastTag(p, info.tagWidth), goto(loopHeaderLabel));
      emitBlock(fbLbl, [], { op: "handoff", target: fallbackProc.name, inputs: [...kInNames], outputs: [...kOutNames] });
    }

    // Loop header block (with cooperative `yield` ONLY for forward-push TMC outputs!)
    const needsYield = isLoop && hasTmcEmit && !unshiftOutToPort.has(0);
    emitBlock(
      loopHeaderLabel,
      needsYield ? [{ op: "yield", dst: kOutNames[0], threshold: 64 }] : [],
      goto(slowStepLabel)
    );

    // Lower Decision DAG nodes -> kernel basic blocks!
    const emittedDNodes = new Map(); // dnode -> blockLabel
    const exitBlocks = []; // labels, tracked for table synthesis metadata!

    function lowerDNode(dnode, preferredLabel = null) {
      if (dnode.kind === "fail") return "err";
      if (emittedDNodes.has(dnode)) return emittedDNodes.get(dnode);
      const lbl = preferredLabel || freshLbl(`d${dnode.id}`);
      emittedDNodes.set(dnode, lbl);
      if (dnode.kind === "peek") lowerPeek(dnode, lbl);
      else if (dnode.kind === "loop") lowerLoop(dnode, lbl);
      else lowerEmit(dnode, lbl);
      return lbl;
    }

    function lowerPeek(dnode, lbl) {
      const { p } = dnode;
      const dnodeCases = Object.values(dnode.cases);
      // Case 1: Promoted finite-enum register!
      if (regPorts.has(p)) {
        const cases = dnodeCases.map((c) => ({ value: c.ord, target: lowerDNode(c.node) }));
        emitBlock(lbl, [], { op: "switch_reg", reg: regName(p), cases });
        return;
      }
      // Case 2: Promoted virtual LIFO bit-stack! Pop top bit (on empty -> branch to `termTag` case!)
      if (stackPort?.p === p) {
        const tmp = `%sp_${dnode.id}`;
        const emptyTarget = lowerDNode(dnode.cases[stackPort.info.termTag].node);
        const cases = stackPort.info.recTags.map(({ tag }, bit) => ({
          bits: toBitsLit(bit, 1),
          target: lowerDNode(dnode.cases[tag].node)
        }));
        emitBlock(lbl, [popStack(tmp, emptyTarget)], switchBits(tmp, cases));
        return;
      }
      // Case 3: Normal stream input `peek_bits`!
      const tmp = `%t_${dnode.id}`;
      const cases = dnodeCases.map((c) => ({ bits: c.bits, target: lowerDNode(c.node) }));
      emitBlock(lbl, [peekBits(tmp, p, dnode.offsetBits, dnode.width)], switchBits(tmp, cases));
    }

    function lowerLoop(dnode, lbl) {
      // 1. Shift consumed input tags on stream ports
      const stmts = shiftStreams(dnode);
      // 2. Push TMC forward output bits
      dnode.outEmitPrefixes.forEach((prefix, q) => stmts.push(...bitsStmts("push_bits", kOutNames[q], prefix)));
      // 2b. Unshift write-only prepend accumulator tags directly onto output `q`!
      for (const [p, q] of unshiftAccPorts) stmts.push(...unshiftPrefix(q, dnode.nextExprs[p].prefix));
      // 3. Update promoted registers
      for (const p of regPorts.keys()) {
        const next = dnode.nextExprs[p];
        if (next.kind === "const") stmts.push({ op: "set_reg", reg: regName(p), value: next.tokens[0].ord });
      }
      // 4. Update promoted virtual stack (push / clear)
      const next = stackPort && dnode.nextExprs[stackPort.p];
      if (next?.kind === "const") {
        stmts.push({ op: "stack_clear", stack: stackName });
      } else if (next) {
        // Push in reverse so first tag in `prefix` ends up on TOP of LIFO stack!
        for (const { tag } of [...next.prefix].reverse()) {
          const bits = toBitsLit(stackPort.info.recTagToBit.get(tag), 1);
          stmts.push({ op: "stack_push", stack: stackName, bits, width: 1 });
        }
      }
      emitBlock(lbl, stmts, goto(loopHeaderLabel));
    }

    /** Prepend `prefix` onto output `q`, in reverse order. */
    const unshiftPrefix = (q, prefix) => bitsStmts("unshift_bits", kOutNames[q], [...prefix].reverse());

    /** Statements that emit output `q` from `expr`, unless that needs a register (see `chainRegOutputs`). */
    function emitOutput(q, expr) {
      const dst = kOutNames[q];
      if (expr.kind === "const") return [...bitsStmts("push_bits", dst, expr.tokens), { op: "close", dst }];
      const prefix = unshiftOutToPort.has(q) ? unshiftPrefix(q, expr.prefix) : bitsStmts("push_bits", dst, expr.prefix);
      return [...prefix, { op: "splice", src: kInNames[expr.p], dst }];
    }

    /**
     * Block `startLbl` with `startStmts` that ends in `finalTerm`, after a chain of `switch_reg`
     * blocks that emit the outputs `regOuts` (`[q, expr]`) of promoted registers.
     */
    function chainRegOutputs(regOuts, startLbl, startStmts, finalTerm) {
      let label = startLbl;
      let stmts = startStmts;
      regOuts.forEach(([q, expr], i) => {
        const { states, width } = regPorts.get(expr.p);
        const nextLbl = i === regOuts.length - 1 ? null : freshLbl("reg_out_next");
        const cases = [];
        for (let ord = 0; ord < states; ord++) {
          const target = freshLbl(`emit_r${expr.p}_${ord}`);
          const value = { kind: "const", tokens: [...expr.prefix, { ord, width }] };
          emitBlock(target, emitOutput(q, value), nextLbl ? goto(nextLbl) : finalTerm);
          cases.push({ value: ord, target });
        }
        emitBlock(label, stmts, { op: "switch_reg", reg: regName(expr.p), cases });
        label = nextLbl;
        stmts = [];
      });
      if (label) emitBlock(label, stmts, finalTerm);
    }

    function lowerEmit(dnode, lbl) {
      // Split emit into: (a) shift block (runs on `slow_step`), jumping to
      // (b) clean exit handler block `exit_N` (which BOTH `slow_step` AND `table_step`
      // can jump to — running `drain_guard`s, final emits, `splice`/`close`, `retire`!)
      const exitLbl = freshLbl("exit");
      exitBlocks.push(exitLbl);
      emitBlock(lbl, shiftStreams(dnode), goto(exitLbl));

      const { outExprs, shiftTokens, drainGuards } = dnode;
      const stmts = [];
      // Re-align `consSchema` on any spliced stream port whose post-shift schema differs from its
      // entry schema (so `table_step`/`fsm_table_step` raw `shiftBits` transitions align cleanly!).
      for (const p of streamPorts) {
        const last = shiftTokens[p][shiftTokens[p].length - 1];
        if (!last || !outExprs.some((e) => e.kind === "splice" && e.p === p)) continue;
        if (schemasEquivalent(last.nextPlist, 0, inLeaves[p].plist, 0)) continue;
        const nextSchema = internSchemaExpr(last.nextPlist, `re${p}`);
        stmts.push({ op: "shift_tag", src: kInNames[p], width: 0, nextSchema });
      }
      for (const p of inLeaves.keys()) {
        if (stackPort?.p === p && stackPort.outIdx < 0) stmts.push({ op: "stack_clear", stack: stackName });
        if (!streamPorts.includes(p) || !drainGuards[p]) continue;
        stmts.push({ op: "drain_guard", src: kInNames[p], schema: internSchemaExpr(drainGuards[p], `dg${p}`) });
      }

      // Emit every output cleanly, those of promoted registers last, and the one that the stack
      // port flushes to after all others, so no output is ever left open!
      const flushQ = stackPort ? stackPort.outIdx : -1;
      const others = [...outExprs.entries()].filter(([q]) => q !== flushQ);
      const isRegOut = ([, expr]) => expr.kind === "splice" && regPorts.has(expr.p);
      for (const [q, expr] of others) if (!isRegOut([q, expr])) stmts.push(...emitOutput(q, expr));
      const regOuts = others.filter(isRegOut);
      if (flushQ < 0) {
        chainRegOutputs(regOuts, exitLbl, stmts, { op: "retire" });
        return;
      }

      const dst = kOutNames[flushQ];
      stmts.push(...bitsStmts("push_bits", dst, outExprs[flushQ].prefix));
      const flushLoopLbl = freshLbl("flush_stack");
      const flushDoneLbl = freshLbl("flush_done");
      chainRegOutputs(regOuts, exitLbl, stmts, goto(flushLoopLbl));
      const tmp = freshLbl("%fl");
      const cases = stackPort.info.recTags.map(({ ord }, bit) => {
        const target = freshLbl(`emit_s${bit}`);
        emitBlock(target, bitsStmts("push_bits", dst, [{ ord, width: stackPort.info.tagWidth }]), goto(flushLoopLbl));
        return { bits: toBitsLit(bit, 1), target };
      });
      emitBlock(flushLoopLbl, [popStack(tmp, flushDoneLbl)], switchBits(tmp, cases));
      emitBlock(flushDoneLbl, [{ op: "splice", src: kInNames[stackPort.p], dst }], { op: "retire" });
    }

    lowerDNode(root, slowStepLabel);
    emitBlock("err", [], { op: "fail" });

    const attrs = [];
    if (!compiled.hasFail) attrs.push("total");
    if (isLoop && hasTmcEmit) attrs.push("tmc");

    emittedKernels.push({
      name: kName,
      inputs: kInputs,
      outputs: kOutputs,
      attrs,
      regs: [...regPorts].map(([p, info]) => ({ name: regName(p), states: info.states, init: 0 })),
      stacks: stackPort ? [{ name: stackName }] : [],
      blocks,
      // Internal metadata consumed by `synthesize-tables.mjs` (stripped before JSON/DSL export)
      _optMeta: {
        isLoop,
        hasTmcEmit,
        loopHeaderLabel,
        slowStepLabel,
        exitBlocks,
        streamPortIndices: streamPorts,
        regPortIndices: [...regPorts.keys()],
        unshiftAccPortIndices: [...unshiftAccPorts.keys()],
        stackPortIndices: stackPort ? [stackPort.p] : [],
        outputModes: outLeaves.map((_, q) => (unshiftOutToPort.has(q) ? "unshift" : "push")),
        inLeaves,
        outLeaves
      }
    });
    if (fallbackProc) helperProcs.push(fallbackProc);

    // Wrapper proc: `demux` product inputs -> `exec @kernel` -> `mux` product outputs
    const { stmts, declare, split, build } = newLeafWiring("w");
    const inputs = [];
    proc.inputs.forEach((port, i) => {
      split(port.name, compiled.inPortPlists[i], 0, "wd", (leaf) => inputs.push(leaf));
    });
    const isDirectOut = proc.outputs.length === 1 && outLeaves.length === 1;
    const outputs = isDirectOut
      ? [proc.outputs[0].name]
      : outLeaves.map((l, q) => declare(`o${q}`, l.plist, `wo${q}`));
    stmts.push({ op: "exec", target: kName, inputs, outputs });
    if (!isDirectOut) {
      const leaves = [...outputs];
      proc.outputs.forEach((port, i) => build(leaves, compiled.outPortPlists[i], 0, "wm", port.name));
    }
    return {
      name: proc.name,
      params: [],
      inputs: cloneAst(proc.inputs),
      outputs: cloneAst(proc.outputs),
      attrs: [...(proc.attrs || [])],
      body: stmts
    };
  }

  const outMod = createModule({
    version: mod.version || "0.1",
    layer: "mono",
    entry: mod.entry,
    schemas: emittedSchemas,
    procs: [...newProcs, ...helperProcs],
    kernels: emittedKernels,
    tables: cloneAst(mod.tables || [])
  });

  return { module: outMod, stats };
}
