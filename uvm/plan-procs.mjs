/**
 * UVM Procedure Planner (`uvm/plan-procs.mjs`).
 *
 * Transforms `mod.procs` from a validated `mono` kTVM module into an execution-ready
 * UVM IR with:
 *   1. Closed-product `proc` port unboxing (up to 8 fields) + thin `@__uvm_entry` wrapper
 *   2. Exact producer-before-consumer topological sorting on every DAG block
 *   3. Peephole optimizations:
 *        - `mux -> [gate/splice] -> demux` tuple elimination
 *        - `mux + wrap |tag` -> `wrap_mux` (`UTAG_FUSED_PROD`)
 *        - `match /tag + demux` -> `match_demux`
 *        - `drain` -> Perceus `drop` (strictness already enforced by topological order)
 *   4. SCC call-graph classification (`ACYCLIC`, `SELF_TAIL`, `SELF_TMC`, `CONT_STACK`)
 *   5. Exact backward Perceus liveness analysis (`dup`, `move`, `unusedOuts`,
 *      `armEntryDrops`, `switchPostPeekDrops`)
 */

import {
  cloneAst,
  childBodies,
  forEachRead,
  forEachRef,
  forEachWrite,
  mapChildBodies,
  renameStmtRefs,
  someStmt,
  walkStmts
} from "../ktvm/ast.mjs";
import { callGraph, reachableFrom } from "../ktvm/call-graph.mjs";
import { compareLabels } from "../ktvm/schema.mjs";
import { hasSplitFields } from "./schema-analyze.mjs";

const MAX_UNBOX_FIELDS = 8;
const MAX_UNBOXED_INPUTS = 16;

export function sanitizeCIdent(raw) {
  const s = String(raw || "").replace(/^[@$%&]/, "").replace(/[^A-Za-z0-9_]/g, "_");
  return /^[A-Za-z_]/.test(s) ? s : `u_${s}`;
}

const sortFields = (fields) => [...fields].sort((a, b) => compareLabels(a.label, b.label));

/** The distinct `names` that are not in `live`. */
const deadNames = (names, live) => [...new Set(names)].filter((name) => !live.has(name));

// Each UVM frame uses one schema and slot per channel name. Give sibling
// declarations distinct names before building the procedure-wide schema map.
function uniquifyProcChannels(proc) {
  const declared = new Set([...proc.inputs, ...proc.outputs].map(port => port.name));
  const reserved = new Set(declared);
  let hasDuplicates = false;
  walkStmts(proc.body, (s) => {
    if (s.op !== "chan") return;
    if (reserved.has(s.name)) hasDuplicates = true;
    reserved.add(s.name);
  });
  if (!hasDuplicates) return;

  let nextLocal = 0;
  function renameBlock(stmts, inherited) {
    const names = new Map(inherited);
    for (const s of stmts) {
      if (s.op !== "chan") continue;
      if (declared.has(s.name)) {
        let fresh;
        do {
          fresh = `%uvm_local_${nextLocal++}`;
        } while (reserved.has(fresh));
        names.set(s.name, fresh);
      }
      declared.add(s.name);
    }
    return renameStmtRefs(stmts, names, null, null, body => renameBlock(body, names));
  }
  proc.body = renameBlock(proc.body, new Map());
}

/**
 * Step 1: Unbox non-IMM closed-product input ports (1..8 fields) of internal procedures into
 * register arguments; every proc still returns one value.
 * Keeps a 1-in, 1-out entry procedure by wrapping the original entry if unboxed.
 */
function unboxProductPorts(procs, entryName, { schemaNodes, internSchemaExpr }, noUnboxSet) {
  const cloned = procs.map((p) => cloneAst(p));
  for (const p of cloned) uniquifyProcChannels(p);
  let gensym = 0;
  const freshFields = (prefix, edges) =>
    edges.map(({ label }) => ({ label, name: `%ub_${prefix}_${gensym++}` }));

  /** Schema id of `port`, and the edges to unbox it into, if any. */
  const planPort = (port) => {
    const sid = internSchemaExpr(port.schema);
    const { kind, reprClass, edges } = schemaNodes[sid];
    const canUnbox = kind === "product" && reprClass !== "IMM" && edges.length >= 1 && edges.length <= MAX_UNBOX_FIELDS;
    return { sid, edges: canUnbox ? edges : null };
  };

  // Never unbox the top-level entry directly; if it is called and has a product port, wrap it!
  let actualEntryName = entryName;
  const entryProc = cloned.find((p) => p.name === entryName);
  const isEntryCall = (s) => s.op === "spawn" && s.target === entryName;
  if (entryProc && planPort(entryProc.inputs[0]).edges && cloned.some((p) => someStmt(p.body, isEntryCall))) {
    actualEntryName = "@__uvm_entry_wrap";
    const inName = "%ew_in";
    const outName = "%ew_out";
    cloned.push({
      name: actualEntryName,
      inputs: [{ name: inName, schema: cloneAst(entryProc.inputs[0].schema) }],
      outputs: [{ name: outName, schema: cloneAst(entryProc.outputs[0].schema) }],
      body: [{ op: "spawn", target: entryName, inputs: [inName], outputs: [outName], after: null, token: null }]
    });
  }

  // We attach `_sid` directly to every new port/chan descriptor so downstream passes never re-parse ASTs!
  const unboxPlans = new Map();
  for (const p of cloned) {
    if (p.name === actualEntryName || noUnboxSet.has(p.name)) continue;
    const plan = p.inputs.map(planPort);
    const totalIn = plan.reduce((sum, { edges }) => sum + (edges ? edges.length : 1), 0);
    if (plan.some(({ edges }) => edges) && totalIn <= MAX_UNBOXED_INPUTS) unboxPlans.set(p.name, plan);
  }

  // Rewrite call sites in all blocks first
  const rewriteCalls = (stmts) => (stmts || []).flatMap((s) => {
    const plan = s.op === "spawn" && unboxPlans.get(s.target);
    if (!plan) return [mapChildBodies(s, rewriteCalls)];
    const demuxes = [];
    const inputs = s.inputs.flatMap((src, i) => {
      const { sid, edges } = plan[i];
      if (!edges) return [src];
      const fields = freshFields("in", edges);
      demuxes.push(...fields.map(({ name }, k) => ({ op: "chan", name, _sid: edges[k].target })));
      demuxes.push({ op: "demux", src, _sid: sid, fields });
      return fields.map((f) => f.name);
    });
    return [...demuxes, { ...s, inputs }];
  });
  for (const p of cloned) p.body = rewriteCalls(p.body);

  // Rewrite procedure headers & bodies for unboxed procs
  for (const p of cloned) {
    const plan = unboxPlans.get(p.name);
    if (!plan) continue;
    const muxes = [];
    p.inputs = p.inputs.flatMap(({ name: dst }, i) => {
      const { sid, edges } = plan[i];
      if (!edges) return [{ name: dst, _sid: sid }];
      const fields = freshFields("pin", edges);
      muxes.push({ op: "chan", name: dst, _sid: sid }, { op: "mux", fields, dst, _sid: sid });
      return fields.map(({ name }, k) => ({ name, _sid: edges[k].target }));
    });
    p.body = [...muxes, ...p.body];
  }

  return { procs: cloned, entryName: actualEntryName };
}

/**
 * Resolve and attach numeric `_sid` schema IDs on every port, chan, and statement, and
 * collect the schemas of all channels of the proc: `Map<chanName, schemaId>`.
 */
function resolveProcChannelSchemas(proc, { internSchemaExpr }) {
  const chanSchemas = new Map();
  const resolve = (item) => {
    item._sid ??= internSchemaExpr(item.schema);
  };
  const declare = (item) => {
    resolve(item);
    chanSchemas.set(item.name, item._sid);
  };
  for (const port of [...proc.inputs, ...proc.outputs]) declare(port);
  walkStmts(proc.body, (s) => {
    if (s.op === "chan") {
      declare(s);
    } else if (s.op === "demux" || s.op === "mux" || s.op === "drain") {
      resolve(s);
    } else if (s.op === "coerce") {
      s._srcSid = internSchemaExpr(s.srcSchema);
      s._dstSid = internSchemaExpr(s.dstSchema);
    }
  });
  return chanSchemas;
}

const NETWORK_OPS = new Set([
  "chan", "barrier", "const_unit", "drain", "gate", "splice", "coerce", "wrap", "match", "tee", "demux", "mux",
  "spawn", "exec", "switch", "spec"
]);
const BARRIER = "BAR:";
const TOKEN = "TOK:";
const isChanName = (name) => !name.startsWith(BARRIER) && !name.startsWith(TOKEN);

/**
 * Compute external I/O dependencies of a statement (treating `switch` and `spec`
 * as compound nodes) for topological sorting.
 */
function computeStmtDeps(s) {
  if (!NETWORK_OPS.has(s.op)) throw new Error(`UVM planner: unsupported statement op '${s.op}'`);
  const ins = new Set(s.op === "switch" ? s.inputs : []);
  const outs = new Set();
  forEachRead(s, (name) => ins.add(name));
  forEachWrite(s, (name) => outs.add(name));
  if (s.op === "gate" && s.barrier) ins.add(BARRIER + s.barrier);
  if (s.op === "drain" && s.barrier) outs.add(BARRIER + s.barrier);
  if (s.after) ins.add(TOKEN + s.after);
  if (s.token) outs.add(TOKEN + s.token);

  for (const body of s.op === "switch" ? childBodies(s) : []) {
    const locals = new Set(body.map((st) => {
      if (st.op === "chan") return st.name;
      return st.op === "barrier" ? BARRIER + st.name : TOKEN + st.token;
    }));
    for (const st of body) {
      const nested = computeStmtDeps(st);
      for (const name of nested.ins) if (!locals.has(name)) ins.add(name);
      for (const name of nested.outs) if (!locals.has(name)) outs.add(name);
    }
  }
  return { ins, outs };
}

/**
 * Step 2: Topologically sort every block so producers always execute before consumers,
 * preserving original lexical order as tie-breaker (for deterministic failure ordering).
 */
function topoSortBlock(stmts, availIn, where) {
  const execStmts = stmts.filter((s) => s.op !== "chan" && s.op !== "barrier");
  const deps = execStmts.map(computeStmtDeps);
  const ready = new Set(availIn);
  const barrierWriters = new Map();
  deps.forEach(({ outs }, i) => {
    for (const name of outs) {
      if (!name.startsWith(BARRIER)) continue;
      if (!barrierWriters.has(name)) barrierWriters.set(name, []);
      barrierWriters.get(name).push(i);
    }
  });
  for (const s of stmts) {
    // A declared barrier with no drain guards passes immediately.
    if (s.op === "barrier" && !barrierWriters.has(BARRIER + s.name)) ready.add(BARRIER + s.name);
  }

  const pending = new Set(execStmts.keys());
  const isReady = (i) => {
    for (const name of deps[i].ins) {
      const writers = barrierWriters.get(name);
      const isSettled = writers ? writers.every((w) => w === i || !pending.has(w)) : ready.has(name);
      if (!isSettled) return false;
    }
    return true;
  };
  const pickNext = () => {
    for (const i of pending) if (isReady(i)) return i;
    const stuck = [...pending].map((i) => execStmts[i].op).join(", ");
    throw new Error(`UVM topological sort stuck in ${where}: [${stuck}]`);
  };

  const sorted = [];
  while (pending.size > 0) {
    const picked = pickNext();
    pending.delete(picked);
    const s = execStmts[picked];
    const { ins, outs } = deps[picked];

    if (s.op === "switch") {
      // Other statements' guards have settled. Each arm still schedules its own
      // drains, and an arm without drains needs only the enclosing readiness.
      const armReady = new Set(ready);
      for (const name of ins) if (barrierWriters.has(name)) armReady.add(name);
      sorted.push({
        ...s,
        arms: s.arms.map((arm, i) => ({ ...arm, body: topoSortBlock(arm.body, armReady, `${where}/sw${i}`) })),
        defaultBody: s.defaultBody ? topoSortBlock(s.defaultBody, armReady, `${where}/swdef`) : null,
        _producedChans: [...outs].filter(isChanName)
      });
    } else if (s.op === "spec") {
      sorted.push({
        ...s,
        branches: s.branches.map((br, i) => ({ ...br, body: topoSortBlock(br.body, s.inputs, `${where}/sp${i}`) }))
      });
    } else {
      sorted.push(s);
    }
    for (const name of outs) {
      const writers = barrierWriters.get(name);
      if (!writers || writers.every((w) => !pending.has(w))) ready.add(name);
    }
  }

  return sorted;
}

/**
 * Count total occurrences of each channel across a block (used to check whether an
 * intermediate channel has strictly 1 producer and 1 consumer). `ports` have uses outside.
 */
function countChanOccurrences(stmts, ports) {
  const counts = new Map();
  const bump = (name, by) => counts.set(name, (counts.get(name) || 0) + by);
  walkStmts(stmts, (s) => forEachRef(s, (name) => bump(name, 1)));
  for (const name of ports) bump(name, 2);
  return counts;
}

/**
 * Step 3: Peephole optimizations on topologically sorted blocks:
 *   - Eliminate `gate %bar, %src -> %dst` into `splice %src -> %dst` (topological sort
 *     has already placed all `drain -> %bar` statements ahead of `gate`!)
 *   - Propagate single-use local `splice %a -> %b` within the same block so adjacent
 *     `mux -> gate -> demux` and `mux -> wrap` expose direct connections
 *   - Eliminate single-use `mux (...) -> %p` + `demux %p -> (...)` in the same block
 *   - Fuse single-use `mux (...) -> %p` + `wrap |tag %p -> %u` (`STRUCT`) into `wrap_mux`
 *   - Fuse `match /tag %u -> %p` + single-use `demux %p -> (...)` (`STRUCT`) into `match_demux`
 */
function optimizeBlockPeepholes(stmts, procPortSet, occCounts, chanSchemas, schemaNodes) {
  // Recurse into nested blocks first
  let list = stmts.map((s) => {
    if (s.op === "gate") {
      return { op: "splice", src: s.src, dst: s.dst };
    }
    const specPorts = s.op === "spec" ? new Set([...s.inputs, ...s.outputs]) : null;
    return mapChildBodies(s, (body) => {
      const ports = specPorts ?? procPortSet;
      const counts = specPorts ? countChanOccurrences(body, specPorts) : occCounts;
      return optimizeBlockPeepholes(body, ports, counts, chanSchemas, schemaNodes);
    });
  });

  const isSingleUseTemp = (ch) => !procPortSet.has(ch) && occCounts.get(ch) === 2;

  // Forward-propagate trivial single-use `splice %a -> %b` inside this block where `%b`
  // is a single-use temp defined and consumed at the top level of this block!
  const spliceTo = new Map(
    list.filter((s) => s.op === "splice" && isSingleUseTemp(s.dst)).map((s) => [s.dst, s])
  );
  const removed = new Set();
  const replaceIn = (ch) => {
    const splice = spliceTo.get(ch);
    if (!splice) return ch;
    removed.add(splice);
    return splice.src;
  };
  for (const s of list) {
    if (s.op === "switch" || s.op === "spec") continue;
    if (s.src) s.src = replaceIn(s.src);
    else if (s.op === "mux") for (const f of s.fields) f.name = replaceIn(f.name);
    else if (s.inputs) s.inputs = s.inputs.map(replaceIn);
  }
  list = list.filter((s) => !removed.has(s));

  // Re-check `mux -> demux`, `mux -> wrap`, and `match -> demux` in `list`
  const muxTo = new Map();
  const matchTo = new Map();
  for (const s of list) {
    if (s.op === "mux" && isSingleUseTemp(s.dst)) muxTo.set(s.dst, s);
    else if (s.op === "match" && isSingleUseTemp(s.dst)) matchTo.set(s.dst, s);
  }
  const isStruct = (ch) => schemaNodes[chanSchemas.get(ch)]?.reprClass === "STRUCT";

  const out = [];
  for (const s of list) {
    const mux = muxTo.get(s.src);
    const match = matchTo.get(s.src);
    const replaceProducer = (producer, ...fused) => {
      out.splice(out.indexOf(producer), 1);
      out.push(...fused);
    };

    // 1. `mux (f_i: %a_i) -> %p` + `demux %p -> (f_i: %b_i)` => `splice %a_i -> %b_i`
    if (s.op === "demux" && mux) {
      const from = sortFields(mux.fields);
      const to = sortFields(s.fields);
      if (from.length === to.length && from.every((f, k) => f.label === to[k].label)) {
        replaceProducer(mux, ...from.map((f, k) => ({ op: "splice", src: f.name, dst: to[k].name })));
        continue;
      }
    }

    // 2. `mux (f_i: %a_i) -> %p` + `wrap |tag %p -> %u` (both STRUCT) => `wrap_mux`
    if (s.op === "wrap" && mux && isStruct(s.src) && isStruct(s.dst)) {
      replaceProducer(mux, {
        op: "wrap_mux",
        tag: s.tag,
        fields: sortFields(mux.fields),
        dst: s.dst,
        _prodSid: chanSchemas.get(s.src),
        _unionSid: chanSchemas.get(s.dst)
      });
      continue;
    }

    // 3. `match /tag %u -> %p` + `demux %p -> (f_i: %b_i)` (both STRUCT) => `match_demux`
    if (s.op === "demux" && match && isStruct(match.src) && isStruct(s.src)) {
      replaceProducer(match, {
        op: "match_demux",
        tag: match.tag,
        src: match.src,
        fields: sortFields(s.fields),
        _unionSid: chanSchemas.get(match.src),
        _prodSid: chanSchemas.get(s.src)
      });
      continue;
    }

    out.push(s);
  }

  return out;
}

/**
 * Step 4: Call-graph analysis and execution mode of `proc`:
 *   - `ACYCLIC`: Not in any recursive cycle -> direct C function (`O(1)` stack)
 *   - `SELF_TAIL`: Only self-recursive, all self-calls are in tail position -> C `goto` loop
 *   - `SELF_TMC`: Only self-recursive with 1 `STRUCT` output, all self-calls are either tail
 *     or immediately wrapped by a single `wrap_mux` / `mux` / `wrap` -> C TMC `goto` loop
 *   - `CONT_STACK`: General non-tail or mutual recursion -> heap `UContFrame` state machine
 */
function classifyProc(proc, calls, chanSchemas, schemaNodes) {
  const callees = calls.get(proc.name);
  const others = [...callees].filter((name) => name !== proc.name);
  if (reachableFrom(calls, others).has(proc.name)) return "CONT_STACK";
  if (!callees.has(proc.name)) return "ACYCLIC";

  const isSelfCall = (s) => s.op === "spawn" && s.target === proc.name;
  const hasSelfCall = (stmts) => someStmt(stmts, isSelfCall);
  const isStruct = (ch) => schemaNodes[chanSchemas.get(ch)].reprClass === "STRUCT";
  const outNames = proc.outputs.map((o) => o.name);
  let allTail = true;
  let allTmc = outNames.length === 1 && isStruct(outNames[0]);
  const rejectAll = () => {
    allTail = false;
    allTmc = false;
  };

  /** Mark the self-calls of `stmts`, up to one that is neither a tail nor a TMC call. */
  function markSelfCalls(stmts) {
    if (!hasSelfCall(stmts)) return;
    // Only the LAST statement (or second-to-last + constructor for TMC, or trailing `switch`) may contain self-calls!
    // First trace trivial trailing `splice %tmp -> %out` moves at the end of the block
    const outAlias = new Map(outNames.map((name, i) => [name, i]));
    let endIdx = stmts.length - 1;
    while (stmts[endIdx].op === "splice" && outAlias.has(stmts[endIdx].dst)) {
      outAlias.set(stmts[endIdx].src, outAlias.get(stmts[endIdx].dst));
      endIdx--;
    }
    const last = stmts[endIdx];
    const isOnlySelfCall = !hasSelfCall(stmts.slice(0, endIdx));

    if (last.op === "switch") {
      // Only if the `switch`'s outputs flow directly to `proc.outputs`!
      if (isOnlySelfCall && last._producedChans.every((name) => outAlias.has(name))) {
        childBodies(last).forEach(markSelfCalls);
      } else {
        rejectAll();
      }
      return;
    }

    if (isSelfCall(last)) {
      const isTail = last.outputs.length === outNames.length && last.outputs.every((name, j) => outAlias.get(name) === j);
      if (isOnlySelfCall && isTail) {
        last._selfMode = "TAIL";
      } else {
        rejectAll();
      }
      return;
    }

    allTail = false;
    // Check TMC: a self-call `spawn @self(...) -> (%rec)`, then a constructor of the output
    // (`wrap_mux`, `mux` or `wrap`) that uses `%rec` in exactly 1 slot!
    const call = stmts[endIdx - 1];
    allTmc &&=
      call !== undefined && isSelfCall(call) && !hasSelfCall(stmts.slice(0, endIdx - 1)) &&
      call.outputs.length === 1 && ["wrap_mux", "mux", "wrap"].includes(last.op) &&
      outAlias.get(last.dst) === 0 && isStruct(last.dst) &&
      getStmtInputUses(last).filter((name) => name === call.outputs[0]).length === 1;
    if (!allTmc) return;
    call._selfMode = "TMC";
    call._tmcCons = last;
    call._tmcHoleIdx = getStmtInputUses(last).indexOf(call.outputs[0]);
    last._elidedByTmc = true;
  }

  markSelfCalls(proc.body);
  if (allTail) return "SELF_TAIL";
  return allTmc ? "SELF_TMC" : "CONT_STACK";
}

/**
 * Step 5: Exact Backward Perceus Liveness & Ownership Annotation.
 *
 * Annotates every statement `s` with:
 *   - `s._useModes`: array of `"move"` | `"dup"` corresponding to `getStmtInputUses(s)`
 *   - `s._unusedOuts`: array of output channel names produced by `s` that are dead immediately
 *   - For `switch`:
 *       * `s._postPeekDrops`: inspected channels dead across all arms (drop right after peeking tags)
 *       * `arm._entryDrops` / `s._defaultEntryDrops`: channels live in some sibling arm(s)
 *         but dead in this arm (drop upon entering this arm)
 *   - For `spec`:
 *       * `branch._entryDrops`: `spec` inputs unused in this speculative branch
 */
export function getStmtInputUses(s) {
  const uses = []; // `switch` peeks `s.inputs` without consuming them!
  forEachRead(s, (name) => uses.push(name));
  return uses;
}

export function getStmtOutputs(s) {
  const outs = [...(s._producedChans || [])];
  forEachWrite(s, (name) => outs.push(name));
  return outs;
}

/** Annotate the statements of a block after which `liveAfter` is live; returns what is live before it. */
function annotatePerceusBlock(stmts, liveAfter) {
  let live = new Set(liveAfter);
  /** Modes of a statement's uses: the last use of a channel moves it, all others copy it. */
  const consume = (names) => names.reduceRight((modes, name) => {
    modes.unshift(live.has(name) ? "dup" : "move");
    live.add(name);
    return modes;
  }, []);

  for (let i = stmts.length - 1; i >= 0; i--) {
    const s = stmts[i];

    if (s._elidedByTmc) {
      // `s` (`wrap_mux`/`mux`/`wrap`) was fused into the preceding TMC `spawn @self`: its
      // sibling inputs (all except the recursive hole!) are consumed BEFORE `spawn @self`!
      const call = stmts[i - 1];
      for (const name of getStmtOutputs(s)) live.delete(name);
      s._unusedOuts = [];
      call._tmcSiblingInputs = getStmtInputUses(s).filter((_, slot) => slot !== call._tmcHoleIdx);
      call._tmcSiblingModes = consume(call._tmcSiblingInputs);
      // Also mark `call.outputs[0]` as live so `call` knows its output isn't unused
      live.add(call.outputs[0]);
      continue;
    }

    if (s.op === "switch") {
      const armLiveIns = childBodies(s).map((body) => annotatePerceusBlock(body, live));
      // Channels produced BY the switch itself are not live before it (reads before redef are impossible in SSA)
      const unionArmLive = new Set(armLiveIns.flatMap((armLive) => [...armLive]));
      for (const name of s._producedChans) unionArmLive.delete(name);

      // Any channel in `unionArmLive` that an arm does not use must be dropped upon entering it!
      const armDrops = armLiveIns.map((armLive) => deadNames(unionArmLive, armLive));
      s.arms.forEach((arm, k) => {
        arm._entryDrops = armDrops[k];
      });
      if (s.defaultBody) s._defaultEntryDrops = armDrops[s.arms.length];

      // Inspected switch inputs that are NOT in `unionArmLive` must stay alive until `switch`
      // peeks their tags, then be dropped immediately before entering the matched arm!
      s._postPeekDrops = deadNames(s.inputs, unionArmLive);
      live = new Set([...unionArmLive, ...s.inputs]);
      continue;
    }

    if (s.op === "spec") {
      // Annotate each speculative branch independently (inputs -> outputs)
      for (const br of s.branches) {
        br._entryDrops = deadNames(s.inputs, annotatePerceusBlock(br.body, s.outputs));
      }
      // Now treat `spec` at the outer level like an ordinary multi-in, multi-out op!
    }

    s._unusedOuts = getStmtOutputs(s).filter((name) => !live.delete(name));
    s._useModes = consume(getStmtInputUses(s));
  }

  return live;
}

export function planProcs(mod, schemaInfo, { providerProcs = [] } = {}) {
  const { schemaNodes } = schemaInfo;
  const boxedProcs = new Set(providerProcs);
  for (const k of mod.kernels || []) {
    for (const b of k.blocks || []) {
      if (b.term?.op === "handoff") boxedProcs.add(b.term.target);
    }
  }
  const { procs, entryName } = unboxProductPorts(mod.procs || [], schemaInfo.entryName, schemaInfo, boxedProcs);
  const chanSchemasOf = new Map(procs.map((p) => [p, resolveProcChannelSchemas(p, schemaInfo)]));

  for (const p of procs) {
    const inNames = p.inputs.map((x) => x.name);
    const portSet = new Set([...inNames, ...p.outputs.map((x) => x.name)]);
    const sorted = topoSortBlock(p.body, inNames, p.name);
    p.body = optimizeBlockPeepholes(
      sorted, portSet, countChanOccurrences(sorted, portSet), chanSchemasOf.get(p), schemaNodes
    );
    // Re-check `needsSplit` for any `demux` introduced by port unboxing!
    walkStmts(p.body, (s) => {
      if (s.op !== "demux" && s.op !== "match_demux") return;
      const sn = schemaNodes[s._sid ?? s._prodSid];
      if (hasSplitFields(sn, schemaNodes)) sn.needsSplit = true;
    });
  }

  const calls = callGraph(procs);
  const plannedProcs = procs.map((p, id) => {
    const { name, inputs, outputs, body } = p;
    const chanSchemas = chanSchemasOf.get(p);
    const mode = classifyProc(p, calls, chanSchemas, schemaNodes);
    const liveAtEntry = annotatePerceusBlock(body, outputs.map((x) => x.name));
    return {
      id,
      name,
      cName: `uvm_proc_${id}_${sanitizeCIdent(name).slice(0, 28)}`,
      mode,
      inputs,
      outputs,
      body,
      chanSchemas,
      entryDrops: deadNames(inputs.map((x) => x.name), liveAtEntry)
    };
  });

  return {
    entryName,
    procs: plannedProcs,
    procByName: new Map(plannedProcs.map((p) => [p.name, p]))
  };
}
