/**
 * Verified `proc -> proc` Simplification Pass for `kTVM` (`kTVM -> kTVM`).
 *
 * Runs on validated concrete `mono` modules BEFORE `fuseKernels`:
 *   1. Acyclic helper proc inlining (`@is_nil`, `@car`, `@cdr`, `@cons`,
 *      `@pop_lsb_bit`, `@full_add_bit`, `@full_sub_bit`, `@push_bit_acc`, ...).
 *   2. Fixpoint SPSC channel-graph deforestation:
 *      - `splice` copy propagation
 *      - `mux -> demux` identity elimination
 *      - `wrap -> match` / `wrap -> switch` / `wrap -> drain` folding
 *      - Trivial `const_unit -> drain` & empty `barrier`/`gate` removal
 *      - `tee` common `match /T` factoring
 *      - Total/prefix-atomic `tee -> demux` disjoint-projection collapse
 *        (eliminating O(N^2) tail duplication + draining in list/bit loops)
 *      - Known-tag nested `switch` pruning
 *   3. Multi-column deterministic `spec -> switch` decision-table compilation
 *      using bottom-up greatest-fixed-point totality analysis and exact
 *      uncovered-tuple wildcard compression.
 *   4. Dead unreachable procedure elimination.
 */

import {
  childBodies,
  cloneAst,
  collectSwitchOuterIO,
  createModule,
  forEachRead,
  forEachRef,
  forEachWrite,
  mapChildBodies,
  renameStmtRefs,
  someStmt,
  walkStmts
} from "../ast.mjs";
import { acyclicProcs, callGraph, calleesFirst, isNonCyclicProc, reachableFrom } from "../call-graph.mjs";
import { choiceWidth } from "../../codecs/runtime/prefix-codec.mjs";
import {
  compileSchemaExprToPlist,
  isUnitSchema,
  productFields,
  schemasEquivalent,
  subPlist,
  unionTagInfo
} from "../schema.mjs";

// ---------------------------------------------------------------------------
// Generic AST helpers
// ---------------------------------------------------------------------------

function countStmts(stmts, test = () => true) {
  let n = 0;
  walkStmts(stmts, (s) => {
    if (test(s)) n += 1;
  });
  return n;
}

function hasSpecialOps(stmts, { allowExec = false } = {}) {
  return someStmt(stmts, (s) => (s.op === "exec" && !allowExec) || (s.op === "spawn" && (s.after || s.token)));
}

const hasSpecOp = (stmts) => someStmt(stmts, (s) => s.op === "spec");

function computeModuleStrictFailure(mod) {
  const checkBlock = (stmts) => {
    const localBars = new Set();
    const gatedBars = new Set();
    for (const s of stmts || []) {
      if (s.op === "barrier") localBars.add(s.name);
      else if (s.op === "drain" && !s.barrier) return false;
    }
    // Gates may be nested in child switches of the block that declares the barrier
    const collectGates = (list) => {
      for (const s of list || []) {
        if (s.op === "gate" && s.barrier) gatedBars.add(s.barrier);
        else if (s.op === "switch") childBodies(s).forEach(collectGates);
      }
    };
    collectGates(stmts);
    for (const b of localBars) {
      if (!gatedBars.has(b)) return false;
    }
    return (stmts || []).every((s) => childBodies(s).every(checkBlock));
  };
  return (mod.procs || []).every((p) => (p.outputs || []).length === 1 && checkBlock(p.body));
}

function collectLocalDeclsDeep(stmts) {
  const chanSet = new Set();
  const barSet = new Set();
  const tokSet = new Set();
  walkStmts(stmts, (s) => {
    if (s.op === "chan") chanSet.add(s.name);
    else if (s.op === "barrier") barSet.add(s.name);
    else if (s.op === "spawn" && s.token) tokSet.add(s.token);
  });
  return { chanSet, barSet, tokSet };
}

function countChanRefsDeep(stmts, chanName) {
  let count = 0;
  const visit = (v) => {
    if (v === chanName) count++;
  };
  walkStmts(stmts, (s) => forEachRef(s, visit));
  return count;
}

function replaceBarrierGatesDeep(stmts, deadBarriers) {
  return (stmts || []).map((s) => {
    if (s.op === "gate" && deadBarriers.has(s.barrier)) {
      return { op: "splice", src: s.src, dst: s.dst };
    }
    return mapChildBodies(s, (body) => replaceBarrierGatesDeep(body, deadBarriers));
  });
}

/**
 * Copy of `stmts` where every name declared in it is replaced by `fresh(kind)` and every
 * channel in `bindings` (`[name, channel]` pairs) by the channel it is bound to.
 */
function renameLocals(stmts, fresh, bindings = []) {
  const { chanSet, barSet, tokSet } = collectLocalDeclsDeep(stmts);
  const freshNames = (names, kind) => [...names].map((name) => [name, fresh(kind)]);
  const chanMap = new Map([...bindings, ...freshNames(chanSet, "")]);
  const barMap = new Map(freshNames(barSet, "b"));
  const tokMap = new Map(freshNames(tokSet, "t"));
  return renameStmtRefs(cloneAst(stmts), chanMap, barMap, tokMap);
}

/** Body of `callee` with its ports bound to the channels of the `spawn` statement `call`. */
function instantiateCall(callee, call, prefix, seqBox) {
  const seq = seqBox.seq++;
  let idx = 0;
  return renameLocals(callee.body, (kind) => `%${prefix}${kind}${seq}_${idx++}`, [
    ...callee.inputs.map((p, i) => [p.name, call.inputs[i]]),
    ...callee.outputs.map((p, i) => [p.name, call.outputs[i]])
  ]);
}

// ---------------------------------------------------------------------------
// Schema & Totality Analysis
// ---------------------------------------------------------------------------

function makeSchemaResolver(mod) {
  const schemaMap = new Map();
  for (const s of mod.schemas || []) schemaMap.set(s.name, s);
  const cache = new Map();
  const unitPlist = [["closed-product", []]];
  return function resolvePlist(expr) {
    if (!expr) return null;
    if (expr.kind === "unit") return unitPlist;
    let key;
    if (expr.kind === "ref" && (!expr.args || expr.args.length === 0)) {
      key = expr.name;
    } else {
      key = JSON.stringify(expr);
    }
    if (cache.has(key)) return cache.get(key);
    try {
      const pl = compileSchemaExprToPlist(expr, schemaMap, { allowOpen: false });
      cache.set(key, pl);
      return pl;
    } catch {
      cache.set(key, null);
      return null;
    }
  };
}

/** Largest number of tag combinations that is enumerated. */
const MAX_GRID = 256;

/** Number of tuples with one element of each list. */
const gridSize = (lists) => lists.reduce((size, list) => size * list.length, 1);

/** Every tuple with one element of each list, in lexicographic order. */
function cartesian(lists) {
  return lists.reduce((tuples, list) => tuples.flatMap((t) => list.map((x) => [...t, x])), [[]]);
}

/** Index in `childBodies(sw)` of the body that runs for the tags in `tuple`, or -1 if there is none. */
function caseOf(sw, tuple) {
  const arm = sw.arms.findIndex((a) => a.patterns.every((p, j) => p.kind !== "tag" || p.tag === tuple[j]));
  return arm < 0 && sw.defaultBody ? sw.arms.length : arm;
}

/** Map from the names of the ports of `proc` to their schema expressions. */
function portExprs(proc) {
  return new Map([...proc.inputs, ...proc.outputs].map((p) => [p.name, p.schema]));
}

/** `exprs` (chan -> schema expression) extended with the channels that `stmts` declares at its top level. */
function withChans(exprs, stmts) {
  const all = new Map(exprs);
  for (const s of stmts || []) if (s.op === "chan") all.set(s.name, s.schema);
  return all;
}

/** The entries of `map` for `keys`. */
function pick(map, keys) {
  return new Map([...keys].filter((k) => map.has(k)).map((k) => [k, map.get(k)]));
}

/** Whether two property lists are known and have the same packed wire. */
const sameWire = (a, b) => Boolean(a && b && schemasEquivalent(a, 0, b, 0));

const isTotalKernel = (kernel) => (kernel?.attrs || []).includes("total");

function unionTagsOf(plist) {
  if (!plist || !plist[0]) return null;
  const [kind, edges] = plist[0];
  if (kind !== "closed-union") return null;
  return edges.map(([tag]) => tag);
}

/**
 * Greatest-fixed-point totality analysis across all procs in `mod`.
 * A proc is in `totalProcs` iff no reachable execution on a valid closed
 * input can ever return `FAIL`. Returns what `isBlockTotal` needs to know of a module.
 */
function computeTotality(mod, resolvePlist) {
  const totalKernels = new Set((mod.kernels || []).filter(isTotalKernel).map((k) => k.name));
  const totalProcs = new Set((mod.procs || []).map((p) => p.name));
  const totality = { resolvePlist, totalKernels, totalProcs };
  let before;
  do {
    before = totalProcs.size;
    for (const proc of mod.procs || []) {
      if (!totalProcs.has(proc.name)) continue;
      if (!isBlockTotal(proc.body, portExprs(proc), new Map(), totality)) totalProcs.delete(proc.name);
    }
  } while (totalProcs.size < before);
  return totality;
}

/**
 * Check if `stmts` cannot originate `FAIL` given `allowedTags` (`chan -> Set<tag>`).
 */
function isBlockTotal(stmts, outerExprs, allowedTags, totality) {
  const { resolvePlist, totalKernels, totalProcs } = totality;
  const exprs = withChans(outerExprs, stmts);
  const allowed = new Map(allowedTags);
  const tagsOf = (chan) => unionTagsOf(resolvePlist(exprs.get(chan)));

  const isStmtTotal = (s) => {
    switch (s.op) {
      case "gate":
      case "splice":
      case "tee":
        // Propagate allowed tag constraints across trivial aliases!
        if (allowed.has(s.src)) forEachWrite(s, (d) => allowed.set(d, allowed.get(s.src)));
        return true;
      case "wrap":
        allowed.set(s.dst, new Set([s.tag]));
        return true;
      case "match": {
        const tags = allowed.get(s.src);
        const allTags = tagsOf(s.src);
        return (allTags?.length === 1 && allTags[0] === s.tag) || (tags?.size === 1 && tags.has(s.tag));
      }
      case "coerce":
        return sameWire(resolvePlist(s.srcSchema), resolvePlist(s.dstSchema));
      case "spawn":
        return totalProcs.has(s.target);
      case "exec":
        return totalKernels.has(s.target);
      case "switch":
        return isSwitchTotal(s);
      case "spec":
        // A `spec` is total if ANY branch (in particular the last) is unconditionally total under `allowed`
        return s.branches.some((br) =>
          isBlockTotal(br.body, pick(exprs, [...s.inputs, ...s.outputs]), pick(allowed, s.inputs), totality)
        );
      default:
        return true;
    }
  };

  const isSwitchTotal = (s) => {
    // `tagSets` narrows the tags of the inputs inside `body`; null leaves an input as it is
    const isArmTotal = (body, tagSets) => {
      const narrowed = tagSets.map((tags, j) => [s.inputs[j], tags]).filter(([, tags]) => tags);
      return isBlockTotal(body, exprs, new Map([...allowed, ...narrowed]), totality);
    };

    // All reachable tags of each input under `allowed`
    const columns = s.inputs.map((v) => (tagsOf(v) || []).filter((t) => !allowed.has(v) || allowed.get(v).has(t)));
    if (columns.some((tags) => tags.length === 0)) return false;
    if (gridSize(columns) > MAX_GRID) {
      // Wide alphabet: require `defaultBody` and all bodies total
      return Boolean(s.defaultBody) &&
        s.arms.every((arm) =>
          isArmTotal(arm.body, arm.patterns.map((p) => (p.kind === "tag" ? new Set([p.tag]) : null)))
        ) &&
        isArmTotal(s.defaultBody, []);
    }

    // Exact tuple coverage check!
    const bodies = childBodies(s);
    const reached = bodies.map(() => null);
    for (const tuple of cartesian(columns)) {
      const at = caseOf(s, tuple);
      if (at < 0) return false;
      reached[at] ??= s.inputs.map(() => new Set());
      tuple.forEach((tag, j) => reached[at][j].add(tag));
    }
    return bodies.every((body, at) => !reached[at] || isArmTotal(body, reached[at]));
  };

  return (stmts || []).every(isStmtTotal);
}

// ---------------------------------------------------------------------------
// Pass 1: Acyclic Helper Proc Inlining
// ---------------------------------------------------------------------------

function inlineSmallAcyclicProcs(
  mod,
  {
    maxInlineStmts = 48,
    maxSingleUseStmts = 160,
    maxProcStmts = 800,
    allowExec = false,
    allowSpecCallee = true,
    onlyInSpec = false,
    noInline = new Set(),
    seqBox = { seq: 0 }
  } = {}
) {
  const calls = callGraph(mod.procs);
  const callCounts = new Map();
  for (const p of mod.procs || []) {
    walkStmts(p.body, (s) => {
      if (s.op === "spawn") callCounts.set(s.target, (callCounts.get(s.target) || 0) + 1);
    });
  }

  // A proc `P` is safe to inline iff `P` cannot reach `P` (it is not part of any
  // recursive SCC cycle, even if it calls a separate recursive loop such as
  // `@dj_string_loop_19` or `@trim_bits`).
  const nonCyclic = new Set([...calls.keys()].filter((name) => isNonCyclicProc(calls, name)));

  // Topological order of non-cyclic procs (callees before callers), then the others
  const topo = calleesFirst(calls, (name) => nonCyclic.has(name));
  topo.push(...[...calls.keys()].filter((name) => !nonCyclic.has(name)));

  let inlinedCalls = 0;

  const updatedProcs = new Map((mod.procs || []).map((p) => [p.name, cloneAst(p)]));

  const canInline = (calleeName) => {
    if (calleeName === mod.entry || noInline.has(calleeName)) return false;
    if (!nonCyclic.has(calleeName)) return false;
    const callee = updatedProcs.get(calleeName);
    if (!callee || hasSpecialOps(callee.body, { allowExec })) return false;
    if (!allowSpecCallee && hasSpecOp(callee.body)) return false;
    const sz = countStmts(callee.body);
    if (sz <= maxInlineStmts) return true;
    if ((callCounts.get(calleeName) || 0) === 1 && sz <= maxSingleUseStmts) return true;
    return false;
  };

  const inlineInBlock = (stmts, budgetBox, insideSpec = false) => (stmts || []).flatMap((s) => {
    if (
      s.op === "spawn" &&
      !s.after &&
      !s.token &&
      (!onlyInSpec || insideSpec) &&
      canInline(s.target)
    ) {
      const callee = updatedProcs.get(s.target);
      const calleeSz = countStmts(callee.body);
      if (budgetBox.cur + calleeSz <= maxProcStmts) {
        budgetBox.cur += calleeSz - 1;
        inlinedCalls += 1;
        return instantiateCall(callee, s, "il", seqBox);
      }
    }
    return mapChildBodies(s, (body) => inlineInBlock(body, budgetBox, insideSpec || s.op === "spec"));
  });

  for (const name of topo) {
    const proc = updatedProcs.get(name);
    const budgetBox = { cur: countStmts(proc.body) };
    proc.body = inlineInBlock(proc.body, budgetBox, false);
  }

  return {
    module: { ...mod, procs: (mod.procs || []).map((p) => updatedProcs.get(p.name)) },
    inlinedCalls
  };
}

// ---------------------------------------------------------------------------
// Pass 2: Fixpoint SPSC Channel-Graph Deforestation
// ---------------------------------------------------------------------------

const newDeforestStats = () => ({
  splicesEliminated: 0,
  muxDemuxEliminated: 0,
  wrapFolds: 0,
  trivialDrainsEliminated: 0,
  teeMatchFactors: 0,
  teeDemuxCollapses: 0,
  knownSwitchFolds: 0,
  knownMatchWrapFolds: 0
});

/** Copy of `stmts` without the statements at the indices `dropped`. */
function withoutStmts(stmts, dropped) {
  return stmts.filter((_, k) => !dropped.includes(k));
}

/** Copy of `stmts` with `inserted` in place of the statement at `at`, and without those at `dropped`. */
function replaceStmt(stmts, at, inserted, dropped = []) {
  return stmts.flatMap((s, k) => {
    if (k === at) return inserted;
    return dropped.includes(k) ? [] : [s];
  });
}

const chanDecl = (name, schema) => ({ op: "chan", name, schema: cloneAst(schema) });

/** Whether a block nested in `stmts` declares one of `names`, so that a rename to it would be captured. */
function isDeclaredInside(stmts, names) {
  return stmts.some((s) => childBodies(s).some((body) =>
    someStmt(body, (t) => t.op === "chan" && names.includes(t.name))
  ));
}

/**
 * The only use of `chan` in `body`, if it is a `match` on `tag` into a channel that `body` declares:
 * the indices of both statements, and the name and schema of the payload.
 */
function findMatch(body, chan, tag) {
  if (countChanRefsDeep(body, chan) !== 1) return null;
  const at = body.findIndex((s) => s.op === "match" && s.src === chan && s.tag === tag);
  if (at < 0) return null;
  const { dst } = body[at];
  const declAt = body.findIndex((s) => s.op === "chan" && s.name === dst);
  return declAt < 0 ? null : { at, declAt, dst, schema: body[declAt].schema };
}

/**
 * Statements that `sw` leaves once input `col` is known to carry `tag`, or null when no arm tests it.
 * `copyBody` is applied to every statement list that is kept.
 */
function foldSwitchColumn(sw, col, tag, copyBody = (body) => body) {
  if (sw.arms.every((arm) => arm.patterns[col].kind !== "tag")) return null;
  const otherColumns = (list) => list.filter((_, j) => j !== col);
  const arms = sw.arms
    .filter(({ patterns }) => patterns[col].kind !== "tag" || patterns[col].tag === tag)
    .map((arm) => ({ ...arm, patterns: otherColumns(arm.patterns) }));
  // Never emit a 0-arm switch without defaultBody (would lose SPSC IO signature)
  if (arms.length === 0) return sw.defaultBody ? copyBody(sw.defaultBody) : null;
  // If the first surviving arm has ALL wildcards, inline it directly!
  if (arms[0].patterns.every((p) => p.kind === "wild")) return copyBody(arms[0].body);
  return [mapChildBodies({ ...sw, inputs: otherColumns(sw.inputs), arms }, copyBody)];
}

/** `outerKnownTags` (chan -> union tag) carried on through the `splice` and `tee` statements of a block. */
function propagateKnownTags(stmts, outerKnownTags) {
  const knownTags = new Map(outerKnownTags);
  let before;
  do {
    before = knownTags.size;
    for (const s of stmts) {
      if ((s.op !== "splice" && s.op !== "tee") || !knownTags.has(s.src)) continue;
      forEachWrite(s, (d) => {
        if (!knownTags.has(d)) knownTags.set(d, knownTags.get(s.src));
      });
    }
  } while (knownTags.size > before);
  return knownTags;
}

/**
 * Simplify the blocks of every proc (or only of `targetProcNames`) and add what was done to `stats`.
 */
function deforestModule(mod, totality, freshBox, stats, targetProcNames = null) {
  const { resolvePlist, totalKernels, totalProcs } = totality;
  const moduleStrictFailure = computeModuleStrictFailure(mod);
  const nextFresh = (prefix) => `%${prefix}_${freshBox.seq++}`;
  const counted = (stat, stmts, n = 1) => {
    stats[stat] += n;
    return stmts;
  };

  /** Whether the outputs of `s` cannot fail, given the channels in `total` that cannot. */
  function keepsTotal(s, total, knownTags) {
    switch (s.op) {
      case "const_unit":
        return true;
      case "splice":
      case "wrap":
      case "tee":
      case "demux":
        return total.has(s.src);
      case "match":
        return total.has(s.src) && knownTags.get(s.src) === s.tag;
      case "mux":
        return s.fields.every((f) => total.has(f.name));
      case "spawn":
        return totalProcs.has(s.target) && s.inputs.every((v) => total.has(v));
      case "exec":
        return totalKernels.has(s.target) && s.inputs.every((v) => total.has(v));
      default:
        return false;
    }
  }

  /**
   * Channel metadata of a block. `total` channels never fail. A channel is `prefixAtomic` if once it
   * starts producing (no bit-0 match failure), it can never fail mid-stream (so draining one of its
   * product fields can never fail!).
   */
  function indexBlock(stmts, outer) {
    const decls = new Map(); // name -> { idx, stmt }
    const barriers = new Map(); // name -> idx
    const prodAt = new Map();
    const consAt = new Map();
    const exprs = withChans(outer.exprs, stmts);
    stmts.forEach((s, idx) => {
      if (s.op === "chan") decls.set(s.name, { idx, stmt: s });
      else if (s.op === "barrier") barriers.set(s.name, idx);
      else if (s.op === "switch") {
        const { cons, prod } = collectSwitchOuterIO(childBodies(s)[0], exprs);
        for (const v of cons) consAt.set(v, idx);
        for (const v of prod) prodAt.set(v, idx);
      } else {
        forEachRead(s, (v) => consAt.set(v, idx));
        forEachWrite(s, (v) => prodAt.set(v, idx));
      }
    });

    const total = new Set(outer.total);
    const prefixAtomic = new Set(outer.total);
    let before;
    do {
      before = total.size + prefixAtomic.size;
      for (const s of stmts) {
        const isTotal = keepsTotal(s, total, outer.knownTags);
        // If src is prefix-atomic, `match /T src -> dst` either fails at bit 0 (failing all of dst)
        // or succeeds and streams a guaranteed-EOF payload!
        const isAtomic = isTotal || (s.op !== "gate" && s.op !== "coerce" && prefixAtomic.has(s.src));
        forEachWrite(s, (d) => {
          if (isTotal) total.add(d);
          if (isAtomic) prefixAtomic.add(d);
        });
      }
    } while (total.size + prefixAtomic.size > before);

    const knownTags = propagateKnownTags(stmts, outer.knownTags);
    return { stmts, decls, barriers, prodAt, consAt, exprs, total, prefixAtomic, knownTags };
  }

  /** Index of the `op` statement that consumes the local channel `chan`, or -1. */
  function consumedBy({ stmts, decls, consAt }, chan, op) {
    const idx = decls.has(chan) ? consAt.get(chan) : undefined;
    return stmts[idx]?.op === op ? idx : -1;
  }

  /** Declarations of `chans` that come after index `at`: their statements and their indices. */
  function lateDecls({ decls }, chans, at) {
    const late = [...new Set(chans)].map((c) => decls.get(c)).filter((d) => d?.idx > at);
    return { stmts: late.map((d) => d.stmt), idxs: late.map((d) => d.idx) };
  }

  const drainOf = ({ exprs }, chan, barrier) => ({ op: "drain", src: chan, schema: cloneAst(exprs.get(chan)), barrier });

  // Every rule below gets the metadata of a block, one of its statements and the index of that
  // statement, and returns the statements of the rewritten block, or null when it does not apply.

  // --- Rule 1: `splice %a -> %b` elimination ---
  function foldSplice({ stmts, decls, prodAt, consAt }, s, i) {
    if (s.op !== "splice") return null;
    const { src, dst } = s;
    if (src === dst) return counted("splicesEliminated", withoutStmts(stmts, [i]));
    const srcDecl = decls.get(src);
    const dstDecl = decls.get(dst);
    // Case 1a: `src` is a local chan (produced & consumed in this block) and `dst` doesn't shadow nested locals
    if (srcDecl && !isDeclaredInside(stmts, [dst])) {
      const srcProd = prodAt.get(src);
      const toDst = new Map([[src, dst]]);
      // Ensure `dst` is declared before `prodAt.get(src)` if `dst` is local!
      if (!dstDecl || dstDecl.idx < srcProd) {
        return counted("splicesEliminated", renameStmtRefs(withoutStmts(stmts, [i, srcDecl.idx]), toDst));
      }
      // If `dst` is local and declared after `srcProd`, hoist `chan dst` to the place of `chan src`!
      if (srcProd !== undefined) {
        const next = replaceStmt(stmts, srcDecl.idx, [dstDecl.stmt], [i, dstDecl.idx]);
        return counted("splicesEliminated", renameStmtRefs(next, toDst));
      }
    }
    // Case 1b: `dst` is a local chan and `src` doesn't shadow nested locals
    if (dstDecl && !isDeclaredInside(stmts, [src]) && (!srcDecl || srcDecl.idx < consAt.get(dst))) {
      return counted("splicesEliminated", renameStmtRefs(withoutStmts(stmts, [i, dstDecl.idx]), new Map([[dst, src]])));
    }
    return null;
  }

  // --- Rule 2: `mux -> demux` elimination ---
  function foldMuxDemux(block, s, i) {
    const { stmts, decls } = block;
    const at = s.op === "mux" ? consumedBy(block, s.dst, "demux") : -1;
    if (at < 0) return null;
    // Match fields 1-to-1 by label
    const srcByLabel = new Map(s.fields.map((f) => [f.label, f.name]));
    const { fields } = stmts[at];
    if (fields.length !== srcByLabel.size || !fields.every((f) => srcByLabel.has(f.label))) return null;
    const splices = fields.map((f) => ({ op: "splice", src: srcByLabel.get(f.label), dst: f.name }));
    return counted("muxDemuxEliminated", replaceStmt(stmts, at, splices, [decls.get(s.dst).idx, i]));
  }

  // --- Rule 3: `wrap -> match` / `wrap -> drain` / `wrap -> switch` folding ---
  function foldWrap(block, s, i) {
    const { stmts, decls, consAt, exprs } = block;
    if (s.op !== "wrap" || !decls.has(s.dst) || !consAt.has(s.dst)) return null;
    const at = consAt.get(s.dst);
    const consumer = stmts[at];
    const dropped = [decls.get(s.dst).idx, i];
    if (consumer.op === "match" && consumer.tag === s.tag) {
      const splice = { op: "splice", src: s.src, dst: consumer.dst };
      return counted("wrapFolds", replaceStmt(stmts, at, [splice], dropped));
    }
    if (consumer.op === "drain" && exprs.has(s.src)) {
      return counted("wrapFolds", replaceStmt(stmts, at, [drainOf(block, s.src, consumer.barrier)], dropped));
    }
    if (consumer.op === "switch" && consumer.inputs.includes(s.dst)) {
      const folded = foldSwitchColumn(consumer, consumer.inputs.indexOf(s.dst), s.tag);
      if (folded) return counted("wrapFolds", replaceStmt(stmts, at, folded));
    }
    return null;
  }

  // --- Rule 4: Trivial `const_unit -> drain` and `mux -> drain` splitting ---
  function foldDrained(block, s, i) {
    const { stmts, decls, exprs } = block;
    const at = s.op === "const_unit" || s.op === "mux" ? consumedBy(block, s.dst, "drain") : -1;
    if (at < 0) return null;
    const dropped = [decls.get(s.dst).idx, i];
    if (s.op === "const_unit") {
      return counted("trivialDrainsEliminated", replaceStmt(stmts, at, [], dropped));
    }
    if (!s.fields.every((f) => exprs.has(f.name))) return null;
    const fieldDrains = s.fields.map((f) => drainOf(block, f.name, stmts[at].barrier));
    return counted("muxDemuxEliminated", replaceStmt(stmts, at, fieldDrains, dropped));
  }

  // Remove empty local barriers & convert their `gate`s to `splice`s
  function dropEmptyBarriers({ stmts, barriers }, s) {
    if (s.op !== "barrier") return null;
    const dead = new Set(barriers.keys());
    walkStmts(stmts, (t) => {
      if (t.op === "drain") dead.delete(t.barrier);
    });
    if (dead.size === 0) return null;
    const kept = stmts.filter((t) => !(t.op === "barrier" && dead.has(t.name)));
    return counted("trivialDrainsEliminated", replaceBarrierGatesDeep(kept, dead), dead.size);
  }

  // --- Rule 5: `tee` Normalization, `match` Factoring, and Disjoint `demux` Collapse ---
  function rewriteTee(block, s, i) {
    if (s.op !== "tee") return null;
    // 5a: Single-output tee -> splice
    if (s.dsts.length === 1) {
      const splice = { op: "splice", src: s.src, dst: s.dsts[0] };
      return counted("splicesEliminated", replaceStmt(block.stmts, i, [splice]));
    }
    return (
      splitUnitTee(block, s, i) ||
      flattenTee(block, s, i) ||
      dropDrainedCopy(block, s, i) ||
      pushTeeIntoSwitch(block, s, i) ||
      factorTeeMatch(block, s, i) ||
      splitTeeProduct(block, s, i)
    );
  }

  // 5b: `const_unit` -> `tee` => independent `const_unit`s
  function splitUnitTee({ stmts, decls, prodAt }, s, i) {
    const producer = prodAt.get(s.src);
    if (!decls.has(s.src) || stmts[producer]?.op !== "const_unit") return null;
    const units = s.dsts.map((d) => ({ op: "const_unit", dst: d }));
    return counted("splicesEliminated", replaceStmt(stmts, i, units, [decls.get(s.src).idx, producer]));
  }

  // 5b2: Chained `tee` flattening (`tee %x -> (..., %d, ...); tee %d -> (%e0, ...)`)
  function flattenTee(block, s, i) {
    const { stmts, decls } = block;
    const inner = s.dsts.find((d) => consumedBy(block, d, "tee") >= 0);
    if (inner === undefined) return null;
    const at = consumedBy(block, inner, "tee");
    const late = lateDecls(block, stmts[at].dsts, i);
    const dsts = s.dsts.flatMap((d) => (d === inner ? stmts[at].dsts : [d]));
    const dropped = [decls.get(inner).idx, at, ...late.idxs];
    return counted("splicesEliminated", replaceStmt(stmts, i, [...late.stmts, { ...s, dsts }], dropped));
  }

  // 5e: Eliminate redundant direct `drain` output of a `tee` on a total stream
  // or in a strict-failure module (where the remaining kept copy still propagates any failure)!
  function dropDrainedCopy(block, s, i) {
    const { stmts, decls, total } = block;
    if (!total.has(s.src) && !moduleStrictFailure) return null;
    const drained = s.dsts.find((d) => consumedBy(block, d, "drain") >= 0);
    if (drained === undefined) return null;
    const tee = { ...s, dsts: s.dsts.filter((d) => d !== drained) };
    const dropped = [decls.get(drained).idx, consumedBy(block, drained, "drain")];
    return counted("trivialDrainsEliminated", replaceStmt(stmts, i, [tee], dropped));
  }

  // 5f: Push `tee %src -> (%chk, %keep)` into a 1-col `switch (%chk)` on lookahead identity filters
  // (so `case (/cons): demux + drain %cdr` exposes the product rule below and avoids copying/draining %cdr!).
  function pushTeeIntoSwitch(block, s, i) {
    const { stmts, decls, prefixAtomic } = block;
    if (s.dsts.length !== 2 || (!prefixAtomic.has(s.src) && !moduleStrictFailure)) return null;
    for (const [chk, keep] of [s.dsts, [...s.dsts].reverse()]) {
      const at = consumedBy(block, chk, "switch");
      const sw = stmts[at];
      if (!sw || sw.inputs.length !== 1 || sw.inputs[0] !== chk || sw.defaultBody || sw.arms.length === 0) continue;
      if (decls.get(s.src)?.idx > at) continue;
      if (countChanRefsDeep([sw], keep) !== 0 || isDeclaredInside([sw], [s.src, keep])) continue;

      const matches = sw.arms.map((arm) => findMatch(arm.body, chk, arm.patterns[0].tag));
      if (!matches.every(Boolean)) continue;
      const isUnit = matches.map((m) => {
        const plist = resolvePlist(m.schema);
        return Boolean(plist && isUnitSchema(plist));
      });
      const hasBenefit = matches.some((m, a) => {
        // A `demux` of the payload exposes the product rule and inner bit switches; a directly
        // drained non-unit payload exposes Rule 5e to delete the tee+drain!
        const use = resolvePlist(m.schema)?.[0]?.[0] === "closed-product" ? "demux" : "drain";
        return isUnit[a] || sw.arms[a].body.some((t) => t.op === use && t.src === m.dst);
      });
      if (!hasBenefit) continue;

      const arms = sw.arms.map((arm, a) => {
        const { tag } = arm.patterns[0];
        const { at: matchAt, dst, schema } = matches[a];
        if (isUnit[a]) {
          const unit = nextFresh("tsu");
          return {
            ...arm,
            body: replaceStmt(arm.body, matchAt, [
              { op: "match", tag, src: s.src, dst },
              chanDecl(unit, schema),
              { op: "const_unit", dst: unit },
              { op: "wrap", tag, src: unit, dst: keep }
            ])
          };
        }
        const raw = nextFresh("tsm");
        const kept = nextFresh("tsk");
        return {
          ...arm,
          body: replaceStmt(arm.body, matchAt, [
            chanDecl(raw, schema),
            { op: "match", tag, src: s.src, dst: raw },
            chanDecl(kept, schema),
            { op: "tee", src: raw, dsts: [dst, kept] },
            { op: "wrap", tag, src: kept, dst: keep }
          ])
        };
      });

      const late = lateDecls(block, [keep], at);
      const inserted = [...late.stmts, { ...sw, inputs: [s.src], arms }];
      return counted("teeMatchFactors", replaceStmt(stmts, at, inserted, [i, decls.get(chk).idx, ...late.idxs]));
    }
    return null;
  }

  // 5c: Common `match /T` factoring across ALL tee outputs!
  function factorTeeMatch(block, s, i) {
    const { stmts, decls, exprs } = block;
    const matchAt = s.dsts.map((d) => consumedBy(block, d, "match"));
    if (matchAt.includes(-1)) return null;
    const payloads = matchAt.map((at) => stmts[at].dst);
    const { tag } = stmts[matchAt[0]];
    const payloadExpr = exprs.get(payloads[0]);
    if (!payloadExpr || matchAt.some((at) => stmts[at].tag !== tag)) return null;
    const shared = nextFresh("tm");
    const late = lateDecls(block, payloads, i);
    const inserted = [
      ...late.stmts,
      chanDecl(shared, payloadExpr),
      { op: "match", tag, src: s.src, dst: shared },
      { op: "tee", src: shared, dsts: payloads }
    ];
    const dropped = [...s.dsts.map((d) => decls.get(d).idx), ...matchAt, ...late.idxs];
    return counted("teeMatchFactors", replaceStmt(stmts, i, inserted, dropped));
  }

  // 5d: Prefix-atomic or strict-failure `tee -> all demux` collapse (O(N^2) -> O(N)!), and partial
  // `tee -> (demux+drain, passthrough)` product reconstruction (avoids tee+draining untouched product
  // fields like `cdr` in lookahead filters!): one `demux`, and a `tee` only for fields used more than once.
  function splitTeeProduct(block, s, i) {
    const { stmts, decls, barriers, exprs, prefixAtomic } = block;
    if (!prefixAtomic.has(s.src) && !moduleStrictFailure) return null;
    const isDemuxed = (d) => consumedBy(block, d, "demux") >= 0;
    const demuxAt = s.dsts.filter(isDemuxed).map((d) => consumedBy(block, d, "demux"));
    const passSides = s.dsts.filter((d) => !isDemuxed(d));
    if (demuxAt.length === 0) return null;
    if (passSides.length > 0 && resolvePlist(exprs.get(s.src))?.[0]?.[0] !== "closed-product") return null;

    const { schema, fields } = stmts[demuxAt[0]];
    const sameShape = demuxAt.every((at) =>
      stmts[at].fields.length === fields.length && stmts[at].fields.every((f, j) => f.label === fields[j].label)
    );
    if (!sameShape) return null;
    // Channels of each field, one per demux, and the statement that directly drains it in this block
    const sides = fields.map((_, j) => demuxAt.map((at) => {
      const chan = stmts[at].fields[j].name;
      return { chan, drainAt: consumedBy(block, chan, "drain") };
    }));
    const hasDrainedField = sides.flat().some(({ drainAt }) => drainAt >= 0);
    // Also distribute `tee -> (demux, passthrough)` when all fields are small closed-unions
    // (e.g. 7-bit `ascii[]`) inspected by a `switch`, exposing top-level `demux` + bit guards to `spec -> switch`!
    const exposesBitSwitch =
      fields.length >= 2 &&
      fields.length <= 8 &&
      demuxAt.length === 1 &&
      fields.every((f) => unionTagsOf(resolvePlist(exprs.get(f.name)))?.length <= 4) &&
      stmts.some((t) => t.op === "switch" && t.inputs.some((v) => fields.some((f) => f.name === v)));
    if (!hasDrainedField && !exposesBitSwitch) return null;

    const dropped = [...s.dsts.filter(isDemuxed).map((d) => decls.get(d).idx), ...demuxAt];
    const keptChans = [...passSides];
    const lateBarriers = new Set();
    const fieldDecls = [];
    const demuxFields = [];
    const postStmts = [];
    const passFields = passSides.map(() => []);
    fields.forEach(({ label, name }, j) => {
      const freshField = (prefix) => {
        const fresh = nextFresh(prefix);
        fieldDecls.push(chanDecl(fresh, exprs.get(name)));
        return fresh;
      };
      const targets = [];
      for (const { chan, drainAt } of sides[j]) {
        if (drainAt >= 0) dropped.push(decls.get(chan).idx, drainAt);
        else targets.push(chan);
      }
      keptChans.push(...targets);
      for (const pass of passFields) {
        const copy = freshField("tp");
        pass.push({ label, name: copy });
        targets.push(copy);
      }
      if (targets.length === 1) {
        // Used on ONLY ONE side -> ZERO tee, ZERO drain!
        demuxFields.push({ label, name: targets[0] });
        return;
      }
      const field = freshField(targets.length === 0 ? "td" : "tf");
      demuxFields.push({ label, name: field });
      if (targets.length > 0) {
        postStmts.push({ op: "tee", src: field, dsts: targets });
        return;
      }
      const drain = stmts[sides[j][0].drainAt];
      if (barriers.get(drain.barrier) > i) lateBarriers.add(barriers.get(drain.barrier));
      postStmts.push({ op: "drain", src: field, schema: cloneAst(drain.schema), barrier: drain.barrier });
    });
    passSides.forEach((dst, p) => {
      postStmts.push({ op: "mux", fields: passFields[p], dst, schema: cloneAst(schema) });
    });

    // Make sure all kept `chan` and `barrier` declarations precede the new `demux`!
    const late = lateDecls(block, keptChans, i);
    const inserted = [
      ...[...lateBarriers].map((at) => stmts[at]),
      ...late.stmts,
      ...fieldDecls,
      { op: "demux", src: s.src, schema: cloneAst(schema), fields: demuxFields },
      ...postStmts
    ];
    return counted("teeDemuxCollapses", replaceStmt(stmts, i, inserted, [...dropped, ...lateBarriers, ...late.idxs]));
  }

  // --- Rule 6: Fold nested `switch` whose input tag is already statically known ---
  function foldKnownSwitch({ stmts, knownTags }, s, i) {
    if (s.op !== "switch") return null;
    for (let j = 0; j < s.inputs.length; j++) {
      const folded = knownTags.has(s.inputs[j]) && foldSwitchColumn(s, j, knownTags.get(s.inputs[j]));
      if (folded) return counted("knownSwitchFolds", replaceStmt(stmts, i, folded));
    }
    return null;
  }

  // --- Rule 6b: Fold `match /T %src -> %m; wrap |T %m -> %dst` when `%src` tag is statically known `T` ---
  function foldKnownMatch(block, s, i) {
    const { stmts, decls, exprs, knownTags } = block;
    if (s.op !== "match" || knownTags.get(s.src) !== s.tag) return null;
    const at = consumedBy(block, s.dst, "wrap");
    if (at < 0 || stmts[at].tag !== s.tag) return null;
    const { dst } = stmts[at];
    if (!sameWire(resolvePlist(exprs.get(s.src)), resolvePlist(exprs.get(dst)))) return null;
    const splice = { op: "splice", src: s.src, dst };
    return counted("knownMatchWrapFolds", replaceStmt(stmts, Math.max(i, at), [splice], [i, at, decls.get(s.dst).idx]));
  }

  const RULES = [
    foldSplice,
    foldMuxDemux,
    foldWrap,
    foldDrained,
    dropEmptyBarriers,
    rewriteTee,
    foldKnownSwitch,
    foldKnownMatch
  ];

  /** The block after the first rule that applies to one of its statements, or null. */
  function rewriteOnce(block) {
    for (const rule of RULES) {
      for (let i = 0; i < block.stmts.length; i++) {
        const next = rule(block, block.stmts[i], i);
        if (next) return next;
      }
    }
    return null;
  }

  /** `outer` has the schemas of the channels around the block, and which are total or have a known tag. */
  function deforestBlock(stmts, outer) {
    let cur = stmts;
    // Keep iterating block-level simplifications until fixpoint
    for (let iter = 0; iter < 32; iter++) {
      const next = rewriteOnce(indexBlock(cur, outer));
      if (!next) break;
      cur = next;
    }

    // Recurse into `switch` and `spec` child blocks ONCE after outer block settles
    const exprs = withChans(outer.exprs, cur);
    const knownTags = propagateKnownTags(cur, outer.knownTags);
    const total = new Set(outer.total);
    for (const s of cur) {
      if (s.op !== "exec" && keepsTotal(s, total, knownTags)) forEachWrite(s, (d) => total.add(d));
    }

    return cur.map((s) => {
      if (s.op === "switch") {
        const arms = s.arms.map((arm) => {
          const armTags = new Map(knownTags);
          arm.patterns.forEach((p, j) => {
            if (p.kind === "tag") armTags.set(s.inputs[j], p.tag);
          });
          return { ...arm, body: deforestBlock(arm.body, { exprs, total, knownTags: armTags }) };
        });
        const defaultBody = s.defaultBody ? deforestBlock(s.defaultBody, { exprs, total, knownTags }) : null;
        return { ...s, arms, defaultBody };
      }
      const ports = s.op === "spec" && {
        exprs: pick(exprs, [...s.inputs, ...s.outputs]),
        total: new Set(s.inputs.filter((v) => total.has(v))),
        knownTags: pick(knownTags, s.inputs)
      };
      return mapChildBodies(s, (body) => deforestBlock(body, ports));
    });
  }

  const procs = (mod.procs || []).map((proc) => {
    if (targetProcNames && !targetProcNames.has(proc.name)) return proc;
    const total = new Set(proc.inputs.map((p) => p.name));
    const body = deforestBlock(cloneAst(proc.body), { exprs: portExprs(proc), total, knownTags: new Map() });
    return { ...proc, body };
  });

  return { ...mod, procs };
}

// ---------------------------------------------------------------------------
// Pass 3: Multi-Column Deterministic `spec -> switch` Compilation
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Sound Backward Entry-Guard Analysis (Interprocedural, Non-Cyclic & Cyclic)
// ---------------------------------------------------------------------------

// A guard says what a proc or block needs from a channel before it can succeed:
//   { kind: "top" }, { kind: "empty" }
//   { kind: "union", tags: Map<tag, Guard>, mustInspect }
//   { kind: "product", fields: Map<label, Guard> }
//   { kind: "bitprod", labels, allTags, grid, allowed: Set<tuple key>, mustInspect }
const GUARD_TOP = Object.freeze({ kind: "top" });
const GUARD_EMPTY = Object.freeze({ kind: "empty" });
const unionGuard = (tags, mustInspect) => ({ kind: "union", tags, mustInspect });

const tupleKey = (tags) => tags.join("\x00");
const splitKey = (key) => key.split("\x00");

const bitprodCache = new WeakMap();

function bitprodInfoOf(pl) {
  if (!pl) return null;
  if (!bitprodCache.has(pl)) bitprodCache.set(pl, computeBitprodInfo(pl));
  return bitprodCache.get(pl);
}

function computeBitprodInfo(pl) {
  if (pl[0]?.[0] !== "closed-product") return null;
  const fields = productFields(pl, 0);
  if (fields.length < 2 || fields.length > 8) return null;
  const allTags = [];
  for (const { targetId } of fields) {
    const [kind, edges] = pl[targetId] || [];
    if (kind !== "closed-union" || edges.length === 0 || edges.length > 16) return null;
    // ONLY represent a closed product as flat `bitprod` when every field is a
    // pure unit-payload enum (e.g. `bit`), so nested payload guards (like `cons.car.ascii`)
    // are NEVER flattened away!
    if (!edges.every(([, tid]) => isUnitSchema(pl, tid))) return null;
    allTags.push(edges.map(([tag]) => tag));
  }
  const grid = gridSize(allTags);
  return grid > MAX_GRID ? null : { labels: fields.map((f) => f.label), allTags, grid };
}

function guardMapsEqual(a, b) {
  return a.size === b.size && [...a].every(([k, g]) => b.has(k) && guardEqual(g, b.get(k)));
}

const sameLabels = (a, b) => tupleKey(a.labels) === tupleKey(b.labels);

function guardEqual(a, b) {
  if (a === b) return true;
  if (a.kind !== b.kind || a.mustInspect !== b.mustInspect) return false;
  switch (a.kind) {
    case "union":
      return guardMapsEqual(a.tags, b.tags);
    case "product":
      return guardMapsEqual(a.fields, b.fields);
    case "bitprod":
      return sameLabels(a, b) && a.allowed.size === b.allowed.size && [...a.allowed].every((k) => b.allowed.has(k));
    default:
      return true;
  }
}

function downgradeMustInspect(g) {
  if (!g?.mustInspect) return g;
  if (g.kind === "bitprod" && g.allowed.size >= g.grid) return GUARD_TOP;
  return { ...g, mustInspect: false };
}

function bitprodGuard({ labels, allTags, grid }, allowed, mustInspect) {
  if (allowed.size === 0) return GUARD_EMPTY;
  if (allowed.size >= grid && !mustInspect) return GUARD_TOP;
  return { kind: "bitprod", labels, allTags, grid, allowed, mustInspect };
}

/** The product guard with the guards `fields` (label -> Guard) as a `bitprod` guard. */
function promoteToBitprod(fields, bpInfo) {
  const guards = bpInfo.labels.map((label) => fields.get(label));
  if (guards.some((g) => g?.kind === "empty")) return GUARD_EMPTY;
  const columns = bpInfo.allTags.map((tags, i) =>
    guards[i]?.kind === "union" ? tags.filter((t) => guards[i].tags.has(t)) : tags
  );
  const mustInspect = guards.some((g) => g?.kind === "union" && g.mustInspect);
  return bitprodGuard(bpInfo, new Set(cartesian(columns).map(tupleKey)), mustInspect);
}

/** Two guards on one channel; a product guard next to a `bitprod` guard becomes one itself. */
function alignGuards(g1 = GUARD_TOP, g2 = GUARD_TOP) {
  if (g1.kind === "bitprod" && g2.kind === "product") return [g1, promoteToBitprod(g2.fields, g1)];
  if (g1.kind === "product" && g2.kind === "bitprod") return [g2, promoteToBitprod(g1.fields, g2)];
  return [g1, g2];
}

function guardAnd(a, b) {
  const [g1, g2] = alignGuards(a, b);
  if (g1.kind === "top") return g2;
  if (g2.kind === "top") return g1;
  if (g1.kind === "empty" || g2.kind === "empty") return GUARD_EMPTY;
  if (g1.kind === "union" && g2.kind === "union") {
    const tags = new Map();
    for (const [t, s1] of g1.tags) {
      const sub = g2.tags.has(t) ? guardAnd(s1, g2.tags.get(t)) : GUARD_EMPTY;
      if (sub.kind !== "empty") tags.set(t, sub);
    }
    return tags.size === 0 ? GUARD_EMPTY : unionGuard(tags, g1.mustInspect || g2.mustInspect);
  }
  if (g1.kind === "product" && g2.kind === "product") {
    const fields = new Map(g1.fields);
    for (const [label, f2] of g2.fields) {
      const sub = guardAnd(fields.get(label), f2);
      if (sub.kind === "empty") return GUARD_EMPTY;
      fields.set(label, sub);
    }
    return { kind: "product", fields };
  }
  if (g1.kind === "bitprod" && g2.kind === "bitprod" && sameLabels(g1, g2)) {
    const allowed = new Set([...g1.allowed].filter((k) => g2.allowed.has(k)));
    return allowed.size === 0 ? GUARD_EMPTY : { ...g1, allowed, mustInspect: g1.mustInspect || g2.mustInspect };
  }
  return g1;
}

function guardOr(a, b) {
  const [g1, g2] = alignGuards(a, b);
  if (g1.kind === "empty") return g2;
  if (g2.kind === "empty") return g1;
  if (g1.kind === "union" && g2.kind === "union") {
    const tags = new Map(g1.tags);
    for (const [t, s2] of g2.tags) tags.set(t, tags.has(t) ? guardOr(tags.get(t), s2) : s2);
    return unionGuard(tags, g1.mustInspect && g2.mustInspect);
  }
  if (g1.kind === "product" && g2.kind === "product") {
    const fields = new Map();
    for (const [label, f1] of g1.fields) {
      const sub = guardOr(f1, g2.fields.get(label));
      if (sub.kind !== "top") fields.set(label, sub);
    }
    return fields.size === 0 ? GUARD_TOP : { kind: "product", fields };
  }
  if (g1.kind === "bitprod" && g2.kind === "bitprod" && sameLabels(g1, g2)) {
    return bitprodGuard(g1, new Set([...g1.allowed, ...g2.allowed]), g1.mustInspect && g2.mustInspect);
  }
  return GUARD_TOP;
}

/** Test for tag tuples over `chans`: whether `tc` allows a tuple with the same tags on the channels they share. */
function tupleTest(tc, chans) {
  const columns = tc.chans.map((c) => chans.indexOf(c));
  const shared = columns.filter((j) => j >= 0);
  const allowed = new Set([...tc.allowed].map((key) => tupleKey(splitKey(key).filter((_, k) => columns[k] >= 0))));
  return (tuple) => allowed.has(tupleKey(shared.map((j) => tuple[j])));
}

/**
 * Guards that `stmts` puts on the channels around it (`req`), and joint constraints on the tags of
 * several channels (`tupleConstraints`: { chans, allTags, grid, allowed, mustInspect }), when its
 * outputs have to meet `postReq`. `dead` means that the block cannot succeed.
 */
function analyzeBlockReq(stmts, postReq, outerExprs, procGuards, resolvePlist, depth = 0) {
  if (depth > 8) return { dead: false, req: new Map(postReq), tupleConstraints: [] };

  const exprs = withChans(outerExprs, stmts);
  const localChans = new Set([...exprs.keys()].filter((c) => !outerExprs.has(c)));
  const plistOf = (chan) => resolvePlist(exprs.get(chan));
  const analyzeBody = (body, post) => analyzeBlockReq(body, post, exprs, procGuards, resolvePlist, depth + 1);

  const req = new Map(postReq); // never holds a "top" or "empty" guard
  const tcByKey = new Map(); // tupleKey(chans) -> tuple constraint
  let changed = false;
  let dead = false; // once set, `req` and `tcByKey` stay as they are

  const tighten = (ch, g = GUARD_TOP) => {
    if (dead || g.kind === "top") return;
    const prev = req.get(ch);
    const next = guardAnd(prev, g);
    if (next.kind === "empty") {
      dead = true;
    } else if (!prev || !guardEqual(prev, next)) {
      req.set(ch, next);
      changed = true;
    }
  };

  const addTupleConstraint = ({ chans, allTags, grid, allowed, mustInspect }) => {
    if (dead) return;
    const key = tupleKey(chans);
    const prev = tcByKey.get(key);
    const next = { chans, allTags, grid, allowed, mustInspect };
    if (prev) {
      next.allowed = new Set([...prev.allowed].filter((t) => allowed.has(t)));
      next.mustInspect = prev.mustInspect || mustInspect;
    }
    if (next.allowed.size === 0) {
      dead = true;
      return;
    }
    if (next.allowed.size === prev?.allowed.size && next.mustInspect === prev.mustInspect) return;
    tcByKey.set(key, next);
    changed = true;
    // Also project marginals onto `req[chans[j]]`
    const tuples = [...next.allowed].map(splitKey);
    chans.forEach((ch, j) => {
      tighten(ch, unionGuard(new Map(tuples.map((t) => [t[j], GUARD_TOP])), next.mustInspect));
    });
  };

  const remapTupleConstraints = (fromCh, toCh) => {
    for (const tc of [...tcByKey.values()]) {
      if (!tc.chans.includes(fromCh)) continue;
      const chans = tc.chans.map((c) => (c === fromCh ? toCh : c));
      // Only remap if all mapped channels remain distinct
      if (new Set(chans).size === chans.length) addTupleConstraint({ ...tc, chans });
    }
  };

  /** Join of the guards that the surviving alternatives in `results` put on `chan`. */
  const tightenJoined = (results, chan) => {
    tighten(chan, results.map((r) => r.req.get(chan)).reduce((g1, g2) => guardOr(g1, g2)));
  };

  const lastControlPost = new Map(); // control statement -> Map<chan, Guard>
  /** Whether the control statement `s` was already analyzed with the same guards on its outputs. */
  const isSettled = (s, post) => {
    const last = lastControlPost.get(s);
    lastControlPost.set(s, post);
    return Boolean(last) && guardMapsEqual(post, last);
  };

  const visitDemux = (s) => {
    const fieldGuards = new Map(s.fields.filter((f) => req.has(f.name)).map((f) => [f.label, req.get(f.name)]));
    const bpInfo = bitprodInfoOf(plistOf(s.src));
    if (!bpInfo) {
      if (fieldGuards.size > 0) tighten(s.src, { kind: "product", fields: fieldGuards });
      return;
    }
    let guard = fieldGuards.size > 0 ? promoteToBitprod(fieldGuards, bpInfo) : GUARD_TOP;
    // Check if any tupleConstraint constrains a subset/all of `demux`'s outputs!
    // This handles switches that mix a sibling channel (e.g. `cdr`) with the product's fields (e.g. 7 ASCII bits).
    const nameByLabel = new Map(s.fields.map((f) => [f.label, f.name]));
    const chans = bpInfo.labels.map((l) => nameByLabel.get(l));
    for (const tc of tcByKey.values()) {
      if (tc.chans.filter((c) => chans.includes(c)).length < 2) continue;
      const allowed = new Set(cartesian(bpInfo.allTags).filter(tupleTest(tc, chans)).map(tupleKey));
      guard = guardAnd(guard, allowed.size === 0 ? GUARD_EMPTY : { ...bpInfo, kind: "bitprod", allowed, mustInspect: tc.mustInspect });
    }
    tighten(s.src, guard);
  };

  const visitMux = (s) => {
    const guard = req.get(s.dst);
    if (guard?.kind === "product") {
      for (const f of s.fields) tighten(f.name, guard.fields.get(f.label));
    } else if (guard?.kind === "bitprod") {
      const byLabel = new Map(s.fields.map((f) => [f.label, f.name]));
      const chans = guard.labels.map((l) => byLabel.get(l));
      if (chans.every(Boolean) && new Set(chans).size === chans.length) addTupleConstraint({ ...guard, chans });
    }
  };

  const visitSpec = (s) => {
    const post = pick(req, s.outputs);
    if (isSettled(s, post)) return;
    const surv = s.branches.map((br) => analyzeBody(br.body, post)).filter((r) => !r.dead);
    if (surv.length === 0) {
      dead = true;
      return;
    }
    for (const v of s.inputs) tightenJoined(surv, v);
    // Intersect/join shared tuple constraints on `s.inputs` across all surviving branches
    for (const tc of surv[0].tupleConstraints) {
      if (!tc.chans.every((c) => s.inputs.includes(c))) continue;
      const key = tupleKey(tc.chans);
      const shared = surv.map((r) => r.tupleConstraints.find((x) => tupleKey(x.chans) === key));
      if (!shared.every(Boolean)) continue;
      const allowed = new Set(shared.flatMap((x) => [...x.allowed]));
      const mustInspect = shared.every((x) => x.mustInspect);
      if (allowed.size < tc.grid || mustInspect) addTupleConstraint({ ...tc, allowed, mustInspect });
    }
  };

  const visitSwitch = (s) => {
    const columns = s.inputs.map((v) => unionTagsOf(plistOf(v)) || []);
    if (columns.some((tags) => tags.length === 0)) return;
    const bodies = childBodies(s);
    // Only pass `req` entries for channels actually PRODUCED inside this `switch`!
    const post = pick(req, collectSwitchOuterIO(bodies[0], req).prod);
    if (isSettled(s, post)) return;

    if (s.inputs.length >= 2 && gridSize(columns) > MAX_GRID) {
      // Wide multi-column switch: conservative per-column union
      s.inputs.forEach((v, j) => {
        const isAnyTag = s.defaultBody || s.arms.some((a) => a.patterns[j].kind !== "tag");
        const tags = isAnyTag ? columns[j] : s.arms.map((a) => a.patterns[j].tag);
        tighten(v, unionGuard(new Map(tags.map((t) => [t, GUARD_TOP])), true));
      });
      return;
    }

    // Exact grid evaluation: the tag tuples for which the body that runs can succeed
    const results = new Map();
    const resultOf = (at) => {
      if (!results.has(at)) {
        const r = analyzeBody(bodies[at], post);
        results.set(at, { ...r, tests: r.tupleConstraints.map((tc) => tupleTest(tc, s.inputs)) });
      }
      return results.get(at);
    };
    const cases = cartesian(columns).map((tuple) => ({ tuple, at: caseOf(s, tuple) })).filter(({ at }) => at >= 0);
    // The order of the cases is the order of the tags in the guards, and so of the rows that
    // `tryCompileSpec` emits: for a single column that is the order of the arms.
    if (s.inputs.length === 1) cases.sort((x, y) => x.at - y.at);
    const surv = cases.filter(({ tuple, at }) => {
      const r = resultOf(at);
      if (r.dead) return false;
      const isRefused = s.inputs.some((v, j) => r.req.get(v)?.kind === "union" && !r.req.get(v).tags.has(tuple[j]));
      return !isRefused && r.tests.every((test) => test(tuple));
    });
    if (surv.length === 0) {
      dead = true;
      return;
    }
    if (s.inputs.length >= 2) {
      const allowed = new Set(surv.map(({ tuple }) => tupleKey(tuple)));
      addTupleConstraint({ chans: s.inputs, allTags: columns, grid: gridSize(columns), allowed, mustInspect: true });
    }
    s.inputs.forEach((v, j) => {
      const tags = new Map();
      for (const { tuple, at } of surv) {
        const guard = resultOf(at).req.get(v);
        const sub = (guard?.kind === "union" && guard.tags.get(tuple[j])) || GUARD_TOP;
        tags.set(tuple[j], tags.has(tuple[j]) ? guardOr(tags.get(tuple[j]), sub) : sub);
      }
      tighten(v, unionGuard(tags, true));
    });

    // Join outer channel constraints across all surviving arms
    const survResults = [...new Set(surv.map(({ at }) => at))].map(resultOf);
    const outerKeys = new Set(survResults.flatMap((r) => [...r.req.keys()]));
    for (const k of outerKeys) {
      if (exprs.has(k) && !s.inputs.includes(k) && !post.has(k)) tightenJoined(survResults, k);
    }
  };

  const visit = (s) => {
    switch (s.op) {
      case "gate":
      case "splice":
      case "tee":
        forEachWrite(s, (d) => {
          tighten(s.src, req.get(d));
          remapTupleConstraints(d, s.src);
        });
        break;
      case "match":
        tighten(s.src, unionGuard(new Map([[s.tag, req.get(s.dst) || GUARD_TOP]]), true));
        break;
      case "wrap": {
        const guard = req.get(s.dst);
        if (guard?.kind === "union") tighten(s.src, guard.tags.has(s.tag) ? guard.tags.get(s.tag) : GUARD_EMPTY);
        break;
      }
      case "demux":
        visitDemux(s);
        break;
      case "mux":
        visitMux(s);
        break;
      case "spawn": {
        const guards = procGuards.get(s.target) || [];
        s.inputs.forEach((v, k) => tighten(v, s.after ? downgradeMustInspect(guards[k]) : guards[k]));
        break;
      }
      case "spec":
        visitSpec(s);
        break;
      case "switch":
        visitSwitch(s);
        break;
    }
  };

  // Detect whether any statement consumes a local channel before its producer appears in `stmts`.
  // When strictly def-before-use (>99% of blocks), 1 backward pass is already the exact fixpoint!
  const produced = new Set();
  const isDefBeforeUse = (stmts || []).every((s) => {
    const cons = new Set();
    const markProduced = (c) => produced.add(c);
    if (s.op === "switch") {
      const io = collectSwitchOuterIO(childBodies(s)[0], localChans);
      for (const c of [...s.inputs, ...io.cons]) cons.add(c);
      io.prod.forEach(markProduced);
    } else {
      forEachRead(s, (c) => cons.add(c));
      forEachWrite(s, markProduced);
    }
    return [...cons].every((c) => !localChans.has(c) || produced.has(c));
  });

  for (let iter = 0; iter < (isDefBeforeUse ? 1 : 3); iter++) {
    changed = false;
    for (let i = (stmts || []).length - 1; i >= 0 && !dead; i--) visit(stmts[i]);
    if (dead) return { dead, req, tupleConstraints: [] };
    if (!changed) break;
  }

  // Strip local channels declared inside this block so they never leak to outer scopes
  return {
    dead,
    req: new Map([...req].filter(([c]) => !localChans.has(c))),
    tupleConstraints: [...tcByKey.values()].filter((tc) => !tc.chans.some((c) => localChans.has(c)))
  };
}

function analyzeProcEntryGuards(proc, procGuards, resolvePlist) {
  const { dead, req } = analyzeBlockReq(proc.body, new Map(), portExprs(proc), procGuards, resolvePlist);
  return proc.inputs.map((p) => (dead ? GUARD_EMPTY : req.get(p.name) || GUARD_TOP));
}

/**
 * What `stmts` needs of the channels `inputs`: `guards` (chan -> allowed tags), the channels in
 * `mustInspect` that it always inspects, and the tuple constraints on them.
 */
function extractBranchGuards(stmts, inputs, exprs, procGuards, resolvePlist) {
  const { dead, req, tupleConstraints } = analyzeBlockReq(stmts, new Map(), exprs, procGuards, resolvePlist);
  const guards = new Map();
  const mustInspect = new Set();
  for (const v of inputs) {
    const guard = req.get(v);
    const allTags = unionTagsOf(resolvePlist(exprs.get(v)));
    if (guard?.kind !== "union" || !allTags) continue;
    guards.set(v, new Set([...guard.tags.keys()].filter((t) => allTags.includes(t))));
    if (guard.mustInspect) mustInspect.add(v);
  }
  return {
    dead,
    guards,
    mustInspect,
    tupleConstraints: tupleConstraints.filter((tc) => tc.chans.some((c) => inputs.includes(c)))
  };
}

function hasUngatedDrainOf(stmts, chanName) {
  const aliases = new Set([chanName]);
  for (const s of stmts || []) {
    if ((s.op === "gate" || s.op === "splice") && aliases.has(s.src)) aliases.add(s.dst);
    else if (s.op === "drain" && aliases.has(s.src) && !s.barrier) return true;
    else if (childBodies(s).some((body) => hasUngatedDrainOf(body, chanName))) return true;
  }
  return false;
}

// Limits of the `switch` statements that are compiled from a `spec`
const MAX_COLS = 8;
const MAX_SWITCH_ARMS = 32;
const MAX_SPEC_DEPTH = 10;

const specOf = (inputs, outputs, bodies) => ({
  op: "spec",
  inputs: [...inputs],
  outputs: [...outputs],
  branches: bodies.map((body, index) => ({ index, body }))
});

/** A `switch` on those of the columns `names` that some arm tests, or null when no arm tests any. */
function switchOn(names, arms, defaultBody) {
  const tested = [...names.keys()].filter((j) => arms.some((a) => a.patterns[j].kind === "tag"));
  if (tested.length === 0) return null;
  return {
    op: "switch",
    inputs: tested.map((j) => names[j]),
    arms: arms.map((a) => ({ patterns: tested.map((j) => a.patterns[j]), body: a.body })),
    defaultBody
  };
}

/**
 * The only use of `chan` in `body`, if it is a `demux` with two or more fields into channels that
 * `body` declares: its index and schema, and the name, schema and declaration index of each field.
 */
function findDemux(body, chan) {
  if (countChanRefsDeep(body, chan) !== 1) return null;
  const at = body.findIndex((s) => s.op === "demux" && s.src === chan);
  if (at < 0 || body[at].fields.length < 2) return null;
  const fields = body[at].fields.map(({ label, name }) => {
    const declAt = body.findIndex((s) => s.op === "chan" && s.name === name);
    return { label, name, declAt, schema: body[declAt]?.schema };
  });
  return fields.some((f) => f.declAt < 0) ? null : { at, schema: body[at].schema, fields };
}

function compileSpecsToSwitches(mod, totality, freshBox) {
  const { resolvePlist } = totality;
  const strictFailure = computeModuleStrictFailure(mod);
  const procGuards = new Map(); // procName -> Guard[], only filled for a strict-failure module
  let converted = 0;
  const nextFresh = (prefix) => `%${prefix}_${freshBox.seq++}`;
  const freshenBodyLocals = (stmts) => renameLocals(stmts, (kind) => nextFresh(`sp${kind}`));

  const branchInfosOf = (spec, exprs) =>
    spec.branches.map((br) => extractBranchGuards(br.body, spec.inputs, exprs, procGuards, resolvePlist));

  const hasUngatedDrain = (spec, chan) => spec.branches.some((br) => hasUngatedDrainOf(br.body, chan));

  /** The inputs of `spec` that a `switch` can dispatch on, with all their tags. */
  const unionColumns = (spec, exprs) =>
    spec.inputs
      .map((name) => ({ name, allTags: unionTagsOf(resolvePlist(exprs.get(name))) || [] }))
      .filter(({ allTags }) => allTags.length > 0 && allTags.length <= 16);

  function specializeBranchForTag(body, chanName, tag) {
    // Also track simple `tee`/`gate`/`splice` aliases of `chanName` inside `body`
    // so `tee %b -> (%b_chk, %b_keep); switch (%b_chk)` specializes cleanly too!
    const aliases = new Set([chanName]);
    return body.flatMap((s) => {
      if ((s.op === "gate" || s.op === "splice" || s.op === "tee") && aliases.has(s.src)) {
        forEachWrite(s, (d) => aliases.add(d));
      }
      const col = s.op === "switch" ? s.inputs.findIndex((inp) => aliases.has(inp)) : -1;
      return (col >= 0 && foldSwitchColumn(s, col, tag, freshenBodyLocals)) || cloneAst(s);
    });
  }

  /**
   * Move the `demux` of `src` that `demuxes` holds for each body (null: none) in front of all `bodies`;
   * a body without it gets `src` back through a `mux`. Null when the demuxes differ in shape.
   * Returns the statements in front, the channels (`inputs`) they feed and the stripped bodies.
   */
  function shareDemux(bodies, demuxes, src, srcSchema, fieldPrefix, rebuiltPrefix) {
    const { schema, fields } = demuxes.find(Boolean);
    const labels = fields.map((f) => f.label);
    const sameShape = demuxes.every((d) =>
      !d || (d.fields.length === labels.length && d.fields.every((f) => labels.includes(f.label)))
    );
    if (!sameShape) return null;

    const inputs = fields.map((f) => ({ label: f.label, name: nextFresh(fieldPrefix), schema: cloneAst(f.schema) }));
    const nameByLabel = new Map(inputs.map((f) => [f.label, f.name]));
    const sharedFields = () => labels.map((label) => ({ label, name: nameByLabel.get(label) }));
    const stripped = bodies.map((body, b) => {
      const demux = demuxes[b];
      if (demux) {
        const rest = withoutStmts(body, [demux.at, ...demux.fields.map((f) => f.declAt)]);
        return renameStmtRefs(rest, new Map(demux.fields.map((f) => [f.name, nameByLabel.get(f.label)])));
      }
      const rebuilt = nextFresh(rebuiltPrefix);
      return [
        chanDecl(rebuilt, srcSchema),
        { op: "mux", fields: sharedFields(), dst: rebuilt, schema: cloneAst(schema) },
        ...renameStmtRefs(body, new Map([[src, rebuilt]]))
      ];
    });
    const stmts = [
      ...inputs.map((f) => chanDecl(f.name, f.schema)),
      { op: "demux", src, schema: cloneAst(schema), fields: sharedFields() }
    ];
    return { stmts, inputs, bodies: stripped };
  }

  /**
   * Move the common leading `match /tag chan` (+ optional `demux`) of `bodies` in front of them.
   * With `allowReconstruct`, a body without it gets the channel back through a `wrap` or `mux`.
   */
  function peelMatchDemux(bodies, chan, tag, exprs, allowReconstruct) {
    const matches = bodies.map((body) => findMatch(body, chan, tag));
    const isShared = (found) => found.every(Boolean) || (allowReconstruct && found.some(Boolean));
    if (!isShared(matches)) return null;

    const payload = nextFresh("pm");
    const schema = cloneAst(matches.find(Boolean).schema);
    const stmts = [chanDecl(payload, schema), { op: "match", tag, src: chan, dst: payload }];
    const stripped = bodies.map((body, b) => {
      const m = matches[b];
      if (m) return renameStmtRefs(withoutStmts(body, [m.at, m.declAt]), new Map([[m.dst, payload]]));
      const rebuilt = nextFresh("pr");
      return [
        chanDecl(rebuilt, exprs.get(chan)),
        { op: "wrap", tag, src: payload, dst: rebuilt },
        ...renameStmtRefs(body, new Map([[chan, rebuilt]]))
      ];
    });

    // Optionally peel a leading `demux payload : S -> (...)`!
    if (resolvePlist(schema)?.[0]?.[0] === "closed-product") {
      const demuxes = stripped.map((body) => findDemux(body, payload));
      const shared = isShared(demuxes) && shareDemux(stripped, demuxes, payload, schema, "pf", "prm");
      if (shared) return { ...shared, stmts: [...stmts, ...shared.stmts] };
    }
    return { stmts, inputs: [{ name: payload, schema }], bodies: stripped };
  }

  /** `spec` with `column` replaced by the channels that were `peeled` from it, compiled if possible. */
  function compilePeeled(spec, column, peeled, exprs, depth, demuxDepth) {
    const inputs = [...spec.inputs.filter((v) => v !== column), ...peeled.inputs.map((p) => p.name)];
    const inner = specOf(inputs, spec.outputs, peeled.bodies);
    const innerExprs = new Map([...exprs, ...peeled.inputs.map((p) => [p.name, p.schema])]);
    const compiled = compileSpecToStmts(inner, innerExprs, depth, demuxDepth);
    return { stmts: [...peeled.stmts, ...(compiled || [inner])], isCompiled: Boolean(compiled) };
  }

  /**
   * The branches `bodies` of `spec` for `column` = `tag` with the common leading match peeled off.
   * With reconstruction, ONLY if the inner `spec` actually compiles/splits!
   */
  function peelColumn(spec, bodies, column, tag, exprs, depth, allowReconstruct) {
    const peeled = peelMatchDemux(bodies, column, tag, exprs, allowReconstruct);
    if (!peeled) return null;
    const inner = compilePeeled(spec, column, peeled, exprs, depth + 1, 0);
    return inner.isCompiled || !allowReconstruct ? inner : null;
  }

  function tryHoistProductDemuxFromSpec(spec, exprs, depth, demuxDepth) {
    if (demuxDepth >= 4 || spec.branches.length < 2) return null;
    const bodies = spec.branches.map((br) => br.body);

    for (const inp of spec.inputs) {
      if (resolvePlist(exprs.get(inp))?.[0]?.[0] !== "closed-product" || hasUngatedDrain(spec, inp)) continue;
      const demuxes = bodies.map((body) => findDemux(body, inp));
      if (!demuxes[0]) continue;

      // For partial hoisting (some branch doesn't demux `inp`), require `br0` to inspect
      // at least one demuxed field (either via union guard or nested demux) so hoisting can split!
      const allDemux = demuxes.every(Boolean);
      if (!allDemux) {
        const fieldExprs = new Map(demuxes[0].fields.map((f) => [f.name, f.schema]));
        const fieldNames = [...fieldExprs.keys()];
        const { guards } = extractBranchGuards(bodies[0], fieldNames, fieldExprs, procGuards, resolvePlist);
        if (guards.size === 0 && !fieldNames.some((name) => findDemux(bodies[0], name))) continue;
      }

      const shared = shareDemux(bodies, demuxes, inp, exprs.get(inp), "hf", "hr");
      if (!shared) continue;
      const inner = compilePeeled(spec, inp, shared, exprs, depth, demuxDepth + 1);
      // Hoisting an all-branch product demux out of `spec` is ALWAYS strictly better:
      // avoids tapping untouched sibling fields (e.g. `acc` in `split_by_loop`) and unlocks MUX->DEMUX fusion!
      if (inner.isCompiled || allDemux) return inner.stmts;
    }
    return null;
  }

  function tryPartitionSpecByMultiCols(spec, exprs, depth, branchInfos) {
    if (depth >= MAX_SPEC_DEPTH || spec.branches.length < 2 || branchInfos[0].dead) return null;
    const bodies = spec.branches.map((br) => br.body);

    // Only include columns unconditionally inspected by branch 0 (preserves exact demand order).
    // Note: do NOT require each single column to be individually constrained (`g.size < allTags.length`),
    // because multi-column switches (e.g. 5-bit whitespace dispatch in `@dj_ws_4`) constrain joint tuples!
    const cols = unionColumns(spec, exprs)
      .filter(({ name }) => branchInfos[0].mustInspect.has(name) && !hasUngatedDrain(spec, name));
    const names = cols.map((c) => c.name);
    const columns = cols.map((c) => c.allTags);
    if (cols.length < 2 || cols.length > MAX_COLS || gridSize(columns) > MAX_GRID) return null;

    // Checks whether branch `b` can actually match a tuple across multi-column switches & interprocedural tuple constraints!
    const accepts = bodies.map((body, b) => {
      const { guards, tupleConstraints } = branchInfos[b];
      const tests = tupleConstraints.map((tc) => tupleTest(tc, names));
      const aliasOf = new Map(spec.inputs.map((v) => [v, v]));
      for (const s of body) {
        if ((s.op === "gate" || s.op === "splice" || s.op === "tee") && aliasOf.has(s.src)) {
          forEachWrite(s, (d) => aliasOf.set(d, aliasOf.get(s.src)));
        } else if (s.op === "switch" && !s.defaultBody && s.arms.length > 0) {
          // Index in `names` of each switch input (or -1)
          const colMap = s.inputs.map((inp) => names.indexOf(aliasOf.get(inp)));
          tests.push((tuple) =>
            s.arms.some((arm) =>
              arm.patterns.every((p, j) => colMap[j] < 0 || p.kind !== "tag" || p.tag === tuple[colMap[j]])
            )
          );
        }
      }
      return (tuple) =>
        names.every((name, j) => !guards.has(name) || guards.get(name).has(tuple[j])) &&
        tests.every((test) => test(tuple));
    });

    const groups = new Map(); // survKey -> { survIndices, tuples }
    const deadTuples = [];
    let madeProgress = false;

    for (const t of cartesian(columns)) {
      const tupleAllowed = new Map(names.map((name, j) => [name, new Set([t[j]])]));
      const surv = [];
      for (let b = 0; b < bodies.length; b++) {
        if (branchInfos[b].dead || !accepts[b](t)) continue;
        surv.push(b);
        // CRITICAL: check totality using ONLY `tupleAllowed` (the tested columns),
        // NEVER untested columns from the guards of branch `b`!
        if (isBlockTotal(bodies[b], exprs, tupleAllowed, totality)) break;
      }
      if (surv.length < bodies.length) madeProgress = true;
      if (surv.length === 0) {
        deadTuples.push(t);
        continue;
      }
      const key = surv.join(",");
      if (!groups.has(key)) groups.set(key, { survIndices: surv, tuples: [] });
      groups.get(key).tuples.push(t);
    }

    if (!madeProgress || groups.size === 0) return null;
    if (groups.size === 1 && deadTuples.length === 0) return null;

    // Sort groups ascending by tuple count; if no dead tuples, largest group becomes `defaultBody`!
    const groupList = [...groups.values()].sort((a, b) => a.tuples.length - b.tuples.length);
    const defaultGroup = deadTuples.length === 0 ? groupList.pop() : null;

    const cubeMatches = (cube, tuple) => cube.every((tag, j) => tag === null || tag === tuple[j]);
    const stmtsIn = (survIndices) => survIndices.reduce((acc, b) => acc + countStmts(bodies[b]), 0);

    const armSpecs = []; // { cube, survIndices }
    const maxExtraStmts = Math.max(600, stmtsIn([...bodies.keys()]) * 3);
    let estExtraStmts = 0;

    for (let gi = 0; gi < groupList.length; gi++) {
      const grp = groupList[gi];
      // Forbidden tuples = all later groups + defaultGroup + deadTuples
      const forbidden = [
        ...deadTuples,
        ...groupList.slice(gi + 1).flatMap((g) => g.tuples),
        ...(defaultGroup?.tuples || [])
      ];

      let rem = grp.tuples;
      let grpRows = 0;
      while (rem.length > 0) {
        const cube = [...rem[0]];
        for (let j = 0; j < cube.length; j++) {
          const saved = cube[j];
          cube[j] = null;
          if (forbidden.some((ft) => cubeMatches(cube, ft))) cube[j] = saved;
        }
        armSpecs.push({ cube, survIndices: grp.survIndices });
        grpRows += 1;
        if (armSpecs.length > MAX_SWITCH_ARMS) return null;
        rem = rem.filter((t) => !cubeMatches(cube, t));
      }
      if (grpRows > 1) {
        estExtraStmts += (grpRows - 1) * stmtsIn(grp.survIndices);
        if (estExtraStmts > maxExtraStmts) return null;
      }
    }

    const buildGroupBody = (survIndices, cube) => {
      // Fixed columns of the cube, by index
      const fixed = [...names.keys()].filter((j) => cube[j] !== null);
      const specialized = survIndices.map((b) =>
        freshenBodyLocals(
          fixed.reduce((body, j) => specializeBranchForTag(body, names[j], cube[j]), cloneAst(bodies[b]))
        )
      );
      if (specialized.length === 1) return rewriteBlock(specialized[0], exprs);
      // Try peeling any single fixed column (first exact, then with reconstruction if inner compiles!)
      for (const allowReconstruct of [false, true]) {
        for (const j of fixed) {
          const peeled = peelColumn(spec, specialized, names[j], cube[j], exprs, depth, allowReconstruct);
          if (peeled) return peeled.stmts;
        }
      }
      const innerSpec = specOf(spec.inputs, spec.outputs, specialized);
      const compiled = survIndices.length < bodies.length ? compileSpecToStmts(innerSpec, exprs, depth + 1, 0) : null;
      return compiled || [innerSpec];
    };

    const arms = armSpecs.map(({ cube, survIndices }) => ({
      patterns: cube.map((t) => (t === null ? { kind: "wild" } : { kind: "tag", tag: t })),
      body: buildGroupBody(survIndices, cube)
    }));
    const anyTuple = names.map(() => null);
    const defaultBody = defaultGroup ? buildGroupBody(defaultGroup.survIndices, anyTuple) : null;
    return switchOn(names, arms, defaultBody);
  }

  function trySplitSpecByUnionInput(spec, exprs, depth, branchInfos) {
    if (depth >= MAX_SPEC_DEPTH || spec.branches.length < 2 || branchInfos[0].dead) return null;

    // Only split on a closed-union input unconditionally inspected by branch 0
    // (guarantees peeking the tag preserves exact demand/termination order).
    // Prefer inputs that strictly constrain branch 0, then inputs constrained by any branch
    // or dispatched via top-level `switch` in branch 0 (e.g. `@dj_ws_4`, `@dj_scan_digits_54`).
    let chosen = null;
    let bestScore = 0;
    for (const col of unionColumns(spec, exprs)) {
      const { name, allTags } = col;
      if (!branchInfos[0].mustInspect.has(name) || hasUngatedDrain(spec, name)) continue;
      // Score: count total eliminated branch-tag pairs + bonus for constraining br0
      const eliminated = branchInfos.map(({ guards }) => (guards.has(name) ? allTags.length - guards.get(name).size : 0));
      const br0HasSwitch = spec.branches[0].body.some((s) => s.op === "switch" && s.inputs.includes(name));
      const score = eliminated.reduce((sum, n) => sum + n, 0) * 4 + (eliminated[0] > 0 ? 2 : 0) + (br0HasSwitch ? 1 : 0);
      if (score > bestScore) {
        bestScore = score;
        chosen = col;
      }
    }
    if (!chosen) return null;

    const arms = [];
    let madeProgress = false;

    /** Statements for the branches `bodies` that can match when the chosen input has `tag`. */
    const compileArm = (bodies, tag) => {
      if (bodies.length === 1) {
        madeProgress = true;
        return rewriteBlock(bodies[0], exprs);
      }
      const isFewer = bodies.length < spec.branches.length;
      if (isFewer) madeProgress = true;

      // Try peeling common leading `match /tag %c` (+ optional `demux`) out of surviving branches, then a
      // partial peel with reconstruction (e.g. `br0` matches `/cons`+`demux`, `br1` is fallback)
      const peeled =
        peelColumn(spec, bodies, chosen.name, tag, exprs, depth, false) ||
        peelColumn(spec, bodies, chosen.name, tag, exprs, depth, true);
      if (peeled) {
        if (peeled.isCompiled) madeProgress = true;
        return peeled.stmts;
      }

      const innerSpec = specOf(spec.inputs, spec.outputs, bodies);
      const sw = tryCompileSpec(innerSpec, exprs, branchInfosOf(innerSpec, exprs));
      const compiled = sw ? [sw] : isFewer && compileSpecToStmts(innerSpec, exprs, depth + 1, 0);
      if (compiled) madeProgress = true;
      return compiled || [innerSpec];
    };

    for (const tag of chosen.allTags) {
      const surv = spec.branches.filter((_, b) => {
        const { dead, guards } = branchInfos[b];
        return !dead && (!guards.has(chosen.name) || guards.get(chosen.name).has(tag));
      });
      if (surv.length === 0) {
        madeProgress = true;
        continue;
      }
      const bodies = surv.map((br) => specializeBranchForTag(br.body, chosen.name, tag));
      arms.push({ patterns: [{ kind: "tag", tag }], body: compileArm(bodies, tag) });
    }

    if (!madeProgress || arms.length === 0) return null;
    return { op: "switch", inputs: [chosen.name], arms, defaultBody: null };
  }

  function compileSpecToStmts(spec, exprs, depth, demuxDepth) {
    const hoisted = tryHoistProductDemuxFromSpec(spec, exprs, depth, demuxDepth);
    if (hoisted) return hoisted;
    const branchInfos = branchInfosOf(spec, exprs);
    const sw =
      tryCompileSpec(spec, exprs, branchInfos) ||
      tryPartitionSpecByMultiCols(spec, exprs, depth, branchInfos) ||
      trySplitSpecByUnionInput(spec, exprs, depth, branchInfos);
    return sw ? [sw] : null;
  }

  function rewriteBlock(stmts, outerExprs) {
    const exprs = withChans(outerExprs, stmts);
    return stmts.flatMap((s) => {
      if (s.op !== "spec") return mapChildBodies(s, (body) => rewriteBlock(body, exprs));
      // Recurse into branches first
      const specExprs = pick(exprs, [...s.inputs, ...s.outputs]);
      const spec = mapChildBodies(s, (body) => rewriteBlock(body, specExprs));
      const compiled = compileSpecToStmts(spec, specExprs, 0, 0);
      if (compiled) converted += 1;
      return compiled || spec;
    });
  }

  function tryCompileSpec(spec, exprs, branchInfos) {
    const bodies = spec.branches.map((br) => br.body);
    if (bodies.length === 0 || branchInfos.some((bi) => bi.dead)) return null;

    // Check every non-final branch is post-guard total (final branch can fail freely!)
    const isTotal = (body, b) => isBlockTotal(body, exprs, branchInfos[b].guards, totality);
    if (!bodies.slice(0, -1).every(isTotal)) return null;

    // Collect candidate inspected columns (only closed-union inputs constrained by at least one branch)
    const cols = unionColumns(spec, exprs).filter(({ name, allTags }) =>
      branchInfos.some(({ guards }) => guards.has(name) && guards.get(name).size < allTags.length)
    );
    const names = cols.map((c) => c.name);
    const columns = cols.map((c) => c.allTags);
    // Safety check: no branch has an ungated drain of a column before inspecting it
    if (names.some((name) => hasUngatedDrain(spec, name))) return null;
    if (cols.length === 0 || cols.length > MAX_COLS || gridSize(columns) > MAX_GRID) return null;

    // Defer non-Cartesian joint tuple constraints over the columns to `tryPartitionSpecByMultiCols`
    const isNonCartesian = ({ chans, allowed }) => {
      if (chans.filter((c) => names.includes(c)).length < 2) return false;
      const tuples = [...allowed].map(splitKey);
      return allowed.size < gridSize(chans.map((_, j) => [...new Set(tuples.map((t) => t[j]))]));
    };
    if (branchInfos.some((bi) => bi.tupleConstraints.some(isNonCartesian))) return null;

    // Remaining uncovered tuples as we process the branches in priority order
    let uncovered = cartesian(columns);
    const arms = [];
    let defaultBody = null;

    for (let b = 0; b < bodies.length; b++) {
      // Tags that the branch allows in each column (null: any)
      const colSets = cols.map(({ name, allTags }) => {
        const tags = branchInfos[b].guards.get(name);
        return !tags || tags.size === allTags.length ? null : [...tags];
      });
      const isAllowed = (tuple, skipped) =>
        colSets.every((tags, j) => j === skipped || tags === null || tags.includes(tuple[j]));
      const stillUncovered = uncovered.filter((t) => !isAllowed(t));
      if (stillUncovered.length === uncovered.length) continue; // dead branch!

      // If this branch matches ALL remaining uncovered tuples, emit as `defaultBody`!
      if (stillUncovered.length === 0) {
        defaultBody = bodies[b];
        break;
      }

      // Compute minimal wildcard-compressed pattern rows for branch `b` over current `uncovered`!
      // Iteratively try relaxing any constrained column `j` to `wild` iff doing so
      // does NOT accidentally match any tuple in `stillUncovered`!
      for (let j = 0; j < colSets.length; j++) {
        if (!stillUncovered.some((t) => isAllowed(t, j))) colSets[j] = null;
      }
      const rows = cartesian(colSets.map((tags) => tags?.map((tag) => ({ kind: "tag", tag })) || [{ kind: "wild" }]));
      if (arms.length + rows.length > MAX_SWITCH_ARMS) return null;
      arms.push(...rows.map((patterns) => ({ patterns, body: cloneAst(bodies[b]) })));
      uncovered = stillUncovered;
    }
    return switchOn(names, arms, defaultBody);
  }

  // Process procedures in bottom-up call-graph post-order (callees before callers)
  // so every callee's compiled `switch` decision tree immediately yields exact
  // interprocedural entry guards for its callers in a single pass!
  const allProcs = mod.procs || [];
  const rewrittenByName = new Map(allProcs.map((p) => [p.name, p]));
  for (const name of calleesFirst(callGraph(allProcs))) {
    const proc = rewrittenByName.get(name);
    const newProc = { ...proc, body: rewriteBlock(proc.body, portExprs(proc)) };
    rewrittenByName.set(name, newProc);
    if (strictFailure) procGuards.set(name, analyzeProcEntryGuards(newProc, procGuards, resolvePlist));
  }

  return { module: { ...mod, procs: allProcs.map((p) => rewrittenByName.get(p.name)) }, converted };
}

// ---------------------------------------------------------------------------
// Pass 4: Loop-Kernel Extraction & Entry-Guard Peeling
// ---------------------------------------------------------------------------

/**
 * Extract pure self-recursive loop kernels from procs whose exit arms contain
 * external recursive calls (`@lsb_add`, `@lsb_sub`) OR peel entry-only checks
 * on write-only prepend accumulators (`@lsb_shl`) so `fuseKernels` and
 * `synthesizeTables` can turn the hot loop into a verified `chunk_table` kernel!
 */
function extractLoopKernels(mod, resolvePlist) {
  const existingNames = new Set((mod.procs || []).map((p) => p.name));
  const calls = callGraph(mod.procs);
  const acyclic = acyclicProcs(calls); // to distinguish acyclic helpers from external recursive calls

  function analyzeBranch(stmts, selfName, outChan) {
    let selfCalls = 0;
    let strictTailSelf = false;
    let hasSpec = false;
    let hasExternalRec = false;
    walkStmts(stmts, (s) => {
      if (s.op === "spec") hasSpec = true;
      if (s.op !== "spawn") return;
      if (s.target === selfName) {
        selfCalls += 1;
        if (!s.after && !s.token && s.outputs.length === 1 && s.outputs[0] === outChan) strictTailSelf = true;
      } else if (!acyclic.has(s.target)) {
        hasExternalRec = true;
      }
    });
    return {
      isExit: selfCalls === 0,
      isLoop: selfCalls === 1 && strictTailSelf && !hasSpec && !hasExternalRec,
      isRecursiveExit: selfCalls === 0 && (hasExternalRec || hasSpec)
    };
  }

  /** Copy of `stmts` where the self call of `name` calls `newName` and writes `newOut`. */
  function redirectSelfCall(stmts, name, newName, newOut) {
    return stmts.map((s) => {
      if (s.op === "spawn" && s.target === name) return { ...s, target: newName, outputs: [newOut] };
      return mapChildBodies(s, (body) => redirectSelfCall(body, name, newName, newOut));
    });
  }

  /**
   * Check whether in `loopBody`, field `fieldLabel` (input channel `fieldVar`) is
   * NEVER peeked/matched/switched, and is passed to `spawn @P` strictly as
   * `wrap |T_rec <fieldVar>` with `T_rec !== forbiddenTag`.
   */
  function isPurePrependInLoop(loopBody, fieldLabel, fieldVar, selfName, forbiddenTag) {
    let peeked = false;
    let wrap = null;
    let spawnNextIn = null;
    const muxMap = new Map();
    walkStmts(loopBody, (s) => {
      if (
        s.op === "spec" ||
        ((s.op === "match" || s.op === "drain") && s.src === fieldVar) ||
        (s.op === "switch" && s.inputs.includes(fieldVar))
      ) {
        peeked = true;
      } else if (s.op === "wrap" && s.src === fieldVar) {
        wrap = s;
      } else if (s.op === "mux") {
        muxMap.set(s.dst, s.fields);
      } else if (s.op === "spawn" && s.target === selfName) {
        spawnNextIn = s.inputs[0];
      }
    });
    if (peeked || !wrap || wrap.tag === forbiddenTag) return false;
    return Boolean(muxMap.get(spawnNextIn)?.some((f) => f.label === fieldLabel && f.name === wrap.dst));
  }

  function newLoopName(procName) {
    let loopName = `${procName}_loop`;
    for (let seq = 0; existingNames.has(loopName); seq++) loopName = `${procName}_loop${seq}`;
    existingNames.add(loopName);
    return loopName;
  }

  const callOnce = (target, input, output) =>
    ({ op: "spawn", target, schemaArgs: [], inputs: [input], outputs: [output], after: null, token: null });

  /** The proc and the loop split off from it, or null when `proc` does not have the shape for it. */
  function splitLoop(proc) {
    // Only single-input, single-output self-recursive procs with `[chan*, demux?, switch]` body
    if (proc.inputs.length !== 1 || proc.outputs.length !== 1 || !calls.get(proc.name).has(proc.name)) return null;
    const [inPort] = proc.inputs;
    const [outPort] = proc.outputs;
    const body = proc.body || [];
    const prefix = body.slice(0, -1);
    const sw = body[body.length - 1];
    if (sw?.op !== "switch") return null;

    // Check preceding statements: ONLY `chan` decls and at most ONE `demux` of `inPort.name`!
    const [demuxStmt, ...others] = prefix.filter((s) => s.op !== "chan");
    if (others.length > 0 || (demuxStmt && (demuxStmt.op !== "demux" || demuxStmt.src !== inPort.name))) return null;

    // Ensure every leaf input is flat (not a nested closed-product) so `P <= 4` and `Q <= 4`
    const inPl = resolvePlist(inPort.schema);
    if (!inPl) return null;
    if (demuxStmt) {
      if (demuxStmt.fields.length > 4) return null;
      const pf = productFields(inPl, 0);
      if (pf?.length !== demuxStmt.fields.length) return null;
      const isNestedProduct = ({ targetId }) => {
        const [kind, edges] = subPlist(inPl, targetId)[0];
        return kind === "closed-product" && edges.length > 0;
      };
      if (pf.some(isNestedProduct)) return null;
    }

    const infos = childBodies(sw).map((b) => analyzeBranch(b, proc.name, outPort.name));
    if (!infos.every((info) => info.isExit || info.isLoop)) return null;
    if (!infos.some((info) => info.isLoop) || !infos.some((info) => info.isExit)) return null;

    const remux = (dst) => ({
      op: "mux",
      fields: demuxStmt.fields.map((f) => ({ label: f.label, name: f.name })),
      dst,
      schema: cloneAst(demuxStmt.schema)
    });

    // --- Case B: Entry-peeked write-only prepend accumulator peeling (e.g. `@lsb_shl_32`)! ---
    if (!infos.some((info) => info.isRecursiveExit)) {
      const isOnlyDefaultLooping = sw.defaultBody && infos.slice(0, -1).every((info) => info.isExit);
      if (!demuxStmt || sw.arms.length < 2 || !isOnlyDefaultLooping) return null;
      // Look for an exit arm that tests ONE column `col` (all other cols wild) where NO other arm
      // tests `col`, and the default loop arm strictly prepends a non-matching tag onto `col`!
      const col = sw.inputs.findIndex((fieldVar, c) => {
        const [peelArm, ...otherArms] = sw.arms.filter((a) => a.patterns[c].kind === "tag");
        if (sw.inputs.length < 2 || !peelArm || otherArms.length > 0) return false;
        if (!peelArm.patterns.every((p, j) => j === c || p.kind === "wild")) return false;
        const field = demuxStmt.fields.find((f) => f.name === fieldVar);
        return field && isPurePrependInLoop(sw.defaultBody, field.label, fieldVar, proc.name, peelArm.patterns[c].tag);
      });
      if (col < 0) return null;

      // Peel `peelArm` outside! Emit `@P_loop` without `col` and without `peelArm`!
      const peelArm = sw.arms.find((a) => a.patterns[col].kind === "tag");
      const otherColumns = (list) => list.filter((_, j) => j !== col);
      const loopName = newLoopName(proc.name);
      const loopSwitch = {
        op: "switch",
        inputs: otherColumns(sw.inputs),
        arms: sw.arms
          .filter((a) => a !== peelArm)
          .map((a) => ({ patterns: otherColumns(a.patterns), body: cloneAst(a.body) })),
        defaultBody: redirectSelfCall(cloneAst(sw.defaultBody), proc.name, loopName, outPort.name)
      };
      // Outer proc checks the peeled tag ONCE at entry, else hands off to `@P_loop`!
      const remuxName = "%peel_in";
      const outerSwitch = {
        op: "switch",
        inputs: [sw.inputs[col]],
        arms: [{ patterns: [cloneAst(peelArm.patterns[col])], body: cloneAst(peelArm.body) }],
        defaultBody: [
          chanDecl(remuxName, inPort.schema),
          remux(remuxName),
          callOnce(loopName, remuxName, outPort.name)
        ]
      };
      return {
        outer: { ...proc, body: [...cloneAst(prefix), outerSwitch] },
        loop: {
          name: loopName,
          params: [],
          inputs: [cloneAst(inPort)],
          outputs: [cloneAst(outPort)],
          attrs: [...(proc.attrs || [])],
          body: [...cloneAst(prefix), loopSwitch]
        }
      };
    }

    // --- Case A: External-exit loop extraction (e.g. `@lsb_add_18`, `@lsb_sub_30`)! ---
    const loopName = newLoopName(proc.name);
    const loopOutName = "%loop_state";
    const loopBody = (b, info) => {
      if (info.isLoop) return redirectSelfCall(cloneAst(b), proc.name, loopName, loopOutName);
      return [demuxStmt ? remux(loopOutName) : { op: "splice", src: inPort.name, dst: loopOutName }];
    };
    const loopSwitch = {
      op: "switch",
      inputs: [...sw.inputs],
      arms: sw.arms.map((a, idx) => ({ patterns: cloneAst(a.patterns), body: loopBody(a.body, infos[idx]) })),
      defaultBody: sw.defaultBody ? loopBody(sw.defaultBody, infos[infos.length - 1]) : null
    };
    // Outer proc calls `@P_loop(%in) -> (%ls_done)` ONCE, then runs original exit switch on `%ls_done`!
    const doneVar = "%ls_done";
    return {
      outer: {
        ...proc,
        body: [
          chanDecl(doneVar, inPort.schema),
          callOnce(loopName, inPort.name, doneVar),
          ...renameStmtRefs(cloneAst(body), new Map([[inPort.name, doneVar]]))
        ]
      },
      loop: {
        name: loopName,
        params: [],
        inputs: [cloneAst(inPort)],
        outputs: [{ name: loopOutName, schema: cloneAst(inPort.schema) }],
        attrs: [],
        body: [...cloneAst(prefix), loopSwitch]
      }
    };
  }

  const loops = [];
  const procs = (mod.procs || []).map((proc) => {
    const split = splitLoop(proc);
    if (split) loops.push(split.loop);
    return split ? split.outer : proc;
  });
  return { module: { ...mod, procs: [...procs, ...loops] }, loopsExtracted: loops.length };
}

// ---------------------------------------------------------------------------
// Pass 5: Dead Unreachable Proc Elimination
// ---------------------------------------------------------------------------

function eliminateDeadProcs(mod) {
  if (!mod.entry) return { module: mod, removed: 0 };
  // Every kernel is retained, and so are the procs it hands off to
  const handoffs = (mod.kernels || [])
    .flatMap((k) => k.blocks || [])
    .filter((b) => b.term?.op === "handoff")
    .map((b) => b.term.target);
  const live = reachableFrom(callGraph(mod.procs), [mod.entry, ...handoffs]);
  const kept = (mod.procs || []).filter((p) => live.has(p.name));
  return {
    module: createModule({
      version: mod.version || "0.1",
      layer: mod.layer || "mono",
      entry: mod.entry,
      schemas: cloneAst(mod.schemas || []),
      procs: kept,
      kernels: cloneAst(mod.kernels || []),
      tables: cloneAst(mod.tables || [])
    }),
    removed: (mod.procs || []).length - kept.length
  };
}

// ---------------------------------------------------------------------------
// Pass 5: Strict Accumulator Forcing for Self-Recursive Tail Loops
// ---------------------------------------------------------------------------
//
// In a demand-driven dataflow VM, a tail-recursive loop whose accumulator
// channel (`%acc`) is NOT inspected by the loop's `switch` (e.g. `poly.length`:
// `{ .xs cdr xs, .acc inc acc } length_loop`) builds an O(L) chain of suspended
// `inc` pipeline stages until the base case demands `%acc` (the lazy `foldl`
// space leak).
//
// When a self-recursive tail arm updates an uninspected loop parameter via a
// helper `spawn @H(...%acc...) -> (%acc_next)` where:
//   1. `@H` is total (cannot originate spurious FAIL / divergence), AND
//   2. `@H` actively inspects/transforms `%acc` (reaches switch/match/demux/exec
//      rather than blindly wrapping `%acc` as an opaque tail like `cons`),
// attaching `token: %tok` to `spawn @H` and `after: %tok` to the recursive tail
// `spawn` forces `@H` to settle on the compact closed accumulator before the
// next iteration spawns — collapsing O(L) live pipeline nodes to O(1) while
// keeping structural accumulators like `reverse` lazy and O(L)!

function isProcInspectingInput(procName, inIdx, procMap, trackedFields = null, visited = new Set()) {
  const key = JSON.stringify([procName, inIdx, trackedFields ? [...trackedFields].sort() : null]);
  if (visited.has(key)) return false;
  visited.add(key);
  const proc = procMap.get(procName);
  if (!proc || inIdx < 0 || inIdx >= proc.inputs.length) return false;

  // Map chanName -> null (whole channel tracked) | Set<label> (specific product fields tracked)
  const tracked = new Map([[proc.inputs[inIdx].name, trackedFields]]);
  const isWholeTracked = (c) => tracked.get(c) === null;

  return someStmt(proc.body, (s) => {
    switch (s.op) {
      case "splice":
      case "gate":
      case "coerce":
      case "tee":
        if (tracked.has(s.src)) forEachWrite(s, (d) => tracked.set(d, tracked.get(s.src)));
        return false;
      case "mux": {
        const hitLabels = s.fields.filter((f) => tracked.has(f.name)).map((f) => f.label);
        if (hitLabels.length > 0) tracked.set(s.dst, new Set(hitLabels));
        return false;
      }
      case "demux":
        for (const f of s.fields) {
          if (isWholeTracked(s.src) || tracked.get(s.src)?.has(f.label)) tracked.set(f.name, null);
        }
        return false;
      case "match":
        return isWholeTracked(s.src);
      case "exec":
      case "switch":
        return s.inputs.some(isWholeTracked);
      case "spawn":
        return s.inputs.some((c, i) =>
          tracked.has(c) && isProcInspectingInput(s.target, i, procMap, tracked.get(c), visited)
        );
      default:
        return false;
    }
  });
}

/**
 * Verify that `rootProc`'s entire reachable call graph is spec-free and every
 * recursive proc consumes at least one union tag (`match`) before recursing
 * (structural termination on finite closed k-wire streams).
 */
function isSafeStrictHelper(rootProc, procMap) {
  const reachable = [...reachableFrom(callGraph([...procMap.values()]), [rootProc])].filter((nm) => procMap.has(nm));
  if (reachable.some((nm) => hasSpecOp(procMap.get(nm).body))) return false;

  // Compute procs in `reachable` that consume at least one union tag (`match` / `exec`)
  const consumingProcs = new Set();
  const consumes = (s, self) =>
    s.op === "match" || s.op === "exec" ||
    (s.op === "spawn" && s.target !== self && consumingProcs.has(s.target));
  let before;
  do {
    before = consumingProcs.size;
    for (const nm of reachable) {
      if (someStmt(procMap.get(nm).body, (s) => consumes(s, nm))) consumingProcs.add(nm);
    }
  } while (consumingProcs.size > before);

  // Check every recursive proc in the reachable subgraph structurally consumes input
  // (`match`, `exec`, consuming helper, or an exhaustive inner `switch` whose arms all consume)
  // in every arm that recurses.
  return reachable.every((nm) => {
    const blockAlwaysConsumes = (stmts) => (stmts || []).some((s) => {
      const bodies = childBodies(s);
      return consumes(s, nm) || (bodies.length > 0 && bodies.every(blockAlwaysConsumes));
    });
    const checkBlock = (stmts, ancestorConsumed) => {
      const consumed = ancestorConsumed || blockAlwaysConsumes(stmts);
      return (stmts || []).every((s) => {
        if (s.op === "spawn" && s.target === nm) return consumed;
        return childBodies(s).every((body) => checkBlock(body, consumed));
      });
    };
    return checkBlock(procMap.get(nm).body, false);
  });
}

/** Attach the tokens in place; returns how many helper calls were forced. */
function forceStrictLoopAccumulators(mod, totalProcs, freshBox) {
  const procMap = new Map((mod.procs || []).map((p) => [p.name, p]));
  let forcedCount = 0;

  for (const proc of mod.procs || []) {
    const swIdx = (proc.body || []).findIndex((s) => s.op === "switch");
    if (swIdx < 0) continue;
    const sw = proc.body[swIdx];

    // Loop parameters, as [key, channel]: the fields of a demuxed single product input (Pattern A)
    // or direct multi-input proc parameters (Pattern B).
    const isProduct = proc.inputs.length === 1;
    const inDemux = isProduct && proc.body.slice(0, swIdx).find((s) => s.op === "demux" && s.src === proc.inputs[0].name);
    const params = isProduct
      ? (inDemux?.fields || []).map((f) => [f.label, f.name])
      : proc.inputs.map((p, i) => [i, p.name]);
    const uninspected = params.filter(([, chan]) => !sw.inputs.includes(chan));
    if (params.length < 2 || uninspected.length === 0) continue;

    for (const body of childBodies(sw)) {
      const tailSpawn = body[body.length - 1];
      if (
        tailSpawn?.op !== "spawn" ||
        tailSpawn.target !== proc.name ||
        tailSpawn.after ||
        tailSpawn.token ||
        !tailSpawn.outputs.every((o, i) => o === proc.outputs[i].name)
      ) {
        continue;
      }
      const helpers = body.slice(0, -1);

      // Map each uninspected parameter to the channel passed into the recursive tail call
      const muxOf = (chan) => body.find((s) => s.op === "mux" && s.dst === chan);
      const tailArgs = new Map(
        isProduct
          ? muxOf(tailSpawn.inputs[0])?.fields.map((f) => [f.label, f.name])
          : tailSpawn.inputs.map((v, i) => [i, v])
      );
      const updated = uninspected
        .map(([key, chan]) => ({ chan, next: tailArgs.get(key) }))
        .filter(({ chan, next }) => next && next !== chan);

      // How helper `call` receives `chan`: as input `idx`, whole (`fields` null) or as fields of a
      // product wrapped via a local `mux` (such as `{ x: %acc, y: 1 } -> spawn @plus`)
      const inputWith = (call, chan) => {
        const direct = call.inputs.indexOf(chan);
        if (direct >= 0) return { idx: direct, fields: null };
        for (const [idx, input] of call.inputs.entries()) {
          const labels = (muxOf(input)?.fields || []).filter((f) => f.name === chan).map((f) => f.label);
          if (labels.length > 0) return { idx, fields: new Set(labels) };
        }
        return null;
      };

      // Qualifying helper `spawn` statements that produce the next value of a parameter from the current one
      const forcedSpawns = helpers.filter((st) => {
        if (st.op !== "spawn" || st.target === proc.name || st.token || st.outputs.length !== 1) return false;
        const use = updated
          .filter(({ next }) => next === st.outputs[0])
          .map(({ chan }) => inputWith(st, chan))
          .find(Boolean);
        return (
          use &&
          (totalProcs.has(st.target) || isSafeStrictHelper(st.target, procMap)) &&
          isProcInspectingInput(st.target, use.idx, procMap, use.fields)
        );
      });

      // Chain tokens onto the qualifying accumulator spawns and gate `tailSpawn` on the last token
      let prevTok = null;
      for (const accSp of forcedSpawns) {
        if (prevTok && !accSp.after) accSp.after = prevTok;
        prevTok = `%sacc_tok_${freshBox.seq++}`;
        accSp.token = prevTok;
      }
      if (prevTok) tailSpawn.after = prevTok;
      forcedCount += forcedSpawns.length;
    }
  }

  return forcedCount;
}

// ---------------------------------------------------------------------------
// Main Entrypoint
// ---------------------------------------------------------------------------

export function simplifyProcs(
  monoMod,
  {
    inline = true,
    deforest = true,
    specToSwitch = true,
    extractLoops = true,
    strictAccumulators = true,
    dce = true,
    noInline = new Set(),
    maxInlineStmts = 48,
    maxSingleUseStmts = 160,
    maxProcStmts = 800
  } = {}
) {
  let cur = cloneAst(monoMod);
  const resolvePlist = makeSchemaResolver(cur);
  const seqBox = { seq: 0 };
  const freshBox = { seq: 0 };

  let inlinedCalls = 0;
  const deforestStats = newDeforestStats();
  let specsConverted = 0;
  let loopsExtracted = 0;
  let strictAccumulatorsForced = 0;
  let deadProcsRemoved = 0;

  /** Whether any call was inlined. */
  const runInline = (options) => {
    const r = inlineSmallAcyclicProcs(cur, { noInline, seqBox, ...options });
    cur = r.module;
    inlinedCalls += r.inlinedCalls;
    return r.inlinedCalls > 0;
  };
  const runDeforest = () => {
    if (deforest) cur = deforestModule(cur, computeTotality(cur, resolvePlist), freshBox, deforestStats);
  };
  const runSpecToSwitch = () => {
    const sw = compileSpecsToSwitches(cur, computeTotality(cur, resolvePlist), freshBox);
    cur = sw.module;
    specsConverted += sw.converted;
    // Second deforestation pass to fold newly exposed `switch` arms & known tags!
    if (sw.converted > 0) runDeforest();
  };

  if (inline) runInline({ maxInlineStmts, maxSingleUseStmts, maxProcStmts });
  runDeforest();
  if (specToSwitch) {
    runSpecToSwitch();
    // Rounds 2-3: if any `spec`s remain, inline newly spec-free non-cyclic helpers inside
    // `spec` branches (e.g. `@dj_not_ws_`, `@dj_not_digit_`, `@dj_ws_char`, `@dj_digit_nibble`,
    // `@dj_json_string`, `@dj_json_number`, `@dj_parse_atom`) and re-run deforest + specToSwitch!
    for (let round = 0; round < 2; round++) {
      if (!inline || !(cur.procs || []).some((p) => hasSpecOp(p.body))) break;
      const isChanged = runInline({
        maxInlineStmts: 160,
        maxSingleUseStmts: 320,
        maxProcStmts: 1100,
        allowSpecCallee: false,
        onlyInSpec: true
      });
      if (!isChanged) break;
      runDeforest();
      runSpecToSwitch();
    }
  }

  if (extractLoops) {
    const el = extractLoopKernels(cur, resolvePlist);
    cur = el.module;
    loopsExtracted = el.loopsExtracted;
  }

  if (dce) {
    const dc = eliminateDeadProcs(cur);
    cur = dc.module;
    deadProcsRemoved = dc.removed;
  }

  if (strictAccumulators) {
    const { totalProcs } = computeTotality(cur, resolvePlist);
    strictAccumulatorsForced = forceStrictLoopAccumulators(cur, totalProcs, freshBox);
  }

  return {
    module: cur,
    stats: {
      inlinedCalls,
      ...deforestStats,
      specsConverted,
      loopsExtracted,
      strictAccumulatorsForced,
      deadProcsRemoved
    }
  };
}

/**
 * Post-fusion wrapper inlining: after `fuseKernels` turns recursive bit-loops
 * (`trim_bits`, `_rev_bits`, `_lsb_add_loop`, `_lsb_cmp`, ...) into tiny acyclic
 * `exec @kernel` procs, inline small acyclic wrappers (including `exec` calls)
 * and deforest the exposed `mux -> demux` / `wrap -> match` pairs!
 */
export function inlinePostFusionWrappers(
  monoMod,
  { maxInlineStmts = 28, maxSingleUseStmts = 64, maxProcStmts = 480 } = {}
) {
  let cur = cloneAst(monoMod);
  const { module, inlinedCalls } = inlineSmallAcyclicProcs(cur, {
    maxInlineStmts,
    maxSingleUseStmts,
    maxProcStmts,
    allowExec: true,
    allowSpecCallee: false,
    seqBox: { seq: 10000 }
  });
  cur = module;
  let deforestStats = null;
  let deadProcsRemoved = 0;
  if (inlinedCalls > 0) {
    deforestStats = newDeforestStats();
    const totality = computeTotality(cur, makeSchemaResolver(cur));
    const dc = eliminateDeadProcs(deforestModule(cur, totality, { seq: 100000 }, deforestStats));
    cur = dc.module;
    deadProcsRemoved = dc.removed;
  }
  return { module: cur, stats: { inlinedCalls, deforest: deforestStats, deadProcsRemoved } };
}

// ---------------------------------------------------------------------------
// Pass 6: Min-Bit-Consumption Bounded Recursion Unfolding
// ---------------------------------------------------------------------------

function unionTagWidth(pl) {
  if (!pl || !pl[0] || pl[0][0] !== "closed-union") return 0;
  return choiceWidth((pl[0][1] || []).length);
}

/**
 * Compute the guaranteed minimum number of union tag bits stripped from proc
 * inputs along the dataflow chain leading into every self-recursive `spawn`.
 * Also reports `maxSelfCallsPerPath` so linear recursion (even across multiple
 * mutually exclusive `switch` arms) is distinguished from branching/divide-and-
 * conquer recursion (e.g. Karatsuba).
 */
export function computeProcMinBitConsumption(proc, resolvePlist) {
  const initChanBits = new Map();
  const initTypes = new Map();
  for (const p of proc.inputs || []) {
    initChanBits.set(p.name, 0);
    initTypes.set(p.name, resolvePlist(p.schema));
  }
  for (const o of proc.outputs || []) {
    initTypes.set(o.name, resolvePlist(o.schema));
  }

  const selfCallBits = [];
  let totalSelfCalls = 0;
  let unfoldableSelfCalls = 0;

  const walk = (stmts, chanBits, barBits, types) => {
    let seqCalls = 0;
    for (const s of stmts || []) {
      if (s.op === "chan") types.set(s.name, resolvePlist(s.schema));
      if (s.op === "switch" || s.op === "spec") {
        const perPath = childBodies(s).map((body) => walk(body, new Map(chanBits), new Map(barBits), new Map(types)));
        seqCalls += Math.max(0, ...perPath);
        continue;
      }
      let bits = 0;
      forEachRead(s, (c) => { bits = Math.max(bits, chanBits.get(c) || 0); });
      if (s.op === "match") bits += unionTagWidth(types.get(s.src));
      if (s.op === "gate") bits = Math.max(bits, barBits.get(s.barrier) || 0);
      if (s.op === "drain" && s.barrier) {
        barBits.set(s.barrier, Math.max(barBits.get(s.barrier) || 0, bits));
      }
      if (s.op === "spawn" && s.target === proc.name) {
        totalSelfCalls += 1;
        seqCalls += 1;
        if (!s.after && !s.token) unfoldableSelfCalls += 1;
        selfCallBits.push(bits);
      }
      forEachWrite(s, (c) => chanBits.set(c, bits));
    }
    return seqCalls;
  };

  const maxSelfCallsPerPath = walk(proc.body, initChanBits, new Map(), initTypes);
  return {
    isSelfRec: totalSelfCalls > 0,
    minBits: selfCallBits.length > 0 ? Math.min(...selfCallBits) : Infinity,
    totalSelfCalls,
    unfoldableSelfCalls,
    maxSelfCallsPerPath
  };
}

/**
 * Bounded recursion unfolding for non-fusible short-bit self-recursive procs.
 *
 * Runs AFTER `fuseKernels` + `synthesizeTables` + `inlinePostFusionWrappers`
 * so table-eligible loops are already compiled to verified `chunk_table` /
 * `stack_table` kernels. Remaining linear self-recursive procs whose minimum
 * tag-bit consumption per recursive call is below `minBitsThreshold` (default 4)
 * are unfolded iteratively up to `ceil(minBitsThreshold / minBits) - 1` rounds,
 * running `deforestModule` on the unfolded proc after each round to collapse
 * newly exposed `mux -> demux`, known-tag `switch`, and `match/wrap` chains.
 */
export function unfoldShortBitRecProcs(
  monoMod,
  {
    minBitsThreshold = 4,
    maxBaseStmts = 120,
    maxProcStmts = 450,
    maxRounds = 3,
    maxUnfoldCallsPerRound = 6
  } = {}
) {
  let cur = cloneAst(monoMod);
  const resolvePlist = makeSchemaResolver(cur);
  const totality = computeTotality(cur, resolvePlist);
  const seqBox = { seq: 50000 };
  const freshBox = { seq: 500000 };

  let unfoldedProcs = 0;
  let unfoldRounds = 0;
  let unfoldedCalls = 0;
  const unfolded = [];
  const deforestStats = newDeforestStats();

  const isUnfoldable = (s, target) => s.op === "spawn" && s.target === target && !s.after && !s.token;

  const substituteSelfCalls = (stmts, origProc) => stmts.flatMap((s) => {
    if (isUnfoldable(s, origProc.name)) return instantiateCall(origProc, s, "uf", seqBox);
    return mapChildBodies(s, (body) => substituteSelfCalls(body, origProc));
  });

  for (let pIdx = 0; pIdx < (cur.procs || []).length; pIdx++) {
    const proc = cur.procs[pIdx];
    if (hasSpecOp(proc.body)) continue;
    const info = computeProcMinBitConsumption(proc, resolvePlist);
    if (!info.isSelfRec || info.unfoldableSelfCalls === 0) continue;
    if (info.maxSelfCallsPerPath > 1) continue;
    if (info.minBits < 1 || info.minBits >= minBitsThreshold) continue;
    const baseStmts = countStmts(proc.body);
    if (baseStmts > maxBaseStmts) continue;

    const targetRounds = Math.min(maxRounds, Math.ceil(minBitsThreshold / info.minBits) - 1);
    if (targetRounds <= 0) continue;

    const origProc = cloneAst(proc);
    const targetSet = new Set([origProc.name]);
    let curProc = proc;
    let roundsDone = 0;

    for (let round = 0; round < targetRounds; round++) {
      const uCalls = countStmts(curProc.body, (s) => isUnfoldable(s, origProc.name));
      if (uCalls === 0 || uCalls > maxUnfoldCallsPerRound) break;
      const curStmts = countStmts(curProc.body);
      if (curStmts + uCalls * (baseStmts - 1) > maxProcStmts) break;

      curProc = { ...curProc, body: substituteSelfCalls(curProc.body, origProc) };
      cur.procs[pIdx] = curProc;

      // Immediately deforest this proc so exposed mux->demux / known-tag switches collapse
      cur = deforestModule(cur, totality, freshBox, deforestStats, targetSet);
      curProc = cur.procs[pIdx];

      roundsDone += 1;
      unfoldRounds += 1;
      unfoldedCalls += uCalls;
    }

    if (roundsDone > 0) {
      unfoldedProcs += 1;
      unfolded.push({
        name: origProc.name,
        minBits: info.minBits,
        rounds: roundsDone,
        beforeStmts: baseStmts,
        afterStmts: countStmts(curProc.body)
      });
    }
  }

  return {
    module: cur,
    stats: {
      unfoldedProcs,
      unfoldRounds,
      unfoldedCalls,
      unfolded,
      deforest: deforestStats
    }
  };
}
