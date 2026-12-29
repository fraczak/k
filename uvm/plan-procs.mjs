/**
 * UVM Procedure Planner (`uvm/plan-procs.mjs`).
 *
 * Transforms `mod.procs` from a validated `mono` kTVM module into an execution-ready
 * UVM IR with:
 *   1. Optional closed-product `proc` port unboxing (up to 8 fields) + entry wrapper
 *   2. Producer-before-consumer scheduling, including lowering gates to moves
 *   3. Optional peephole optimizations:
 *        - `mux -> [gate/splice] -> demux` tuple elimination
 *        - `mux + wrap |tag` -> `wrap_mux` (`UTAG_FUSED_PROD`)
 *        - `match /tag + demux` -> `match_demux`
 *        - `drain` -> Perceus `drop` (strictness already enforced by topological order)
 *   4. SCC call-graph classification (`ACYCLIC`, `SELF_TAIL`, `SELF_TMC`, `CONT_STACK`)
 *   5. Exact backward Perceus liveness analysis (`dup`, `move`, `unusedOuts`,
 *      `armEntryDrops`, `switchPostPeekDrops`)
 */

import { cloneAst, renameStmtRefs } from "../ktvm/ast.mjs";
import { compareLabels } from "../ktvm/schema.mjs";

const MAX_UNBOX_FIELDS = 8;

function sanitizeCIdent(raw) {
  const s = String(raw || "").replace(/^[@$%&]/, "").replace(/[^A-Za-z0-9_]/g, "_");
  return /^[A-Za-z_]/.test(s) ? s : `u_${s}`;
}

// Each UVM frame uses one schema and slot per channel name. Give sibling
// declarations distinct names before building the procedure-wide schema map.
function uniquifyProcChannels(proc) {
  const declared = new Set([...proc.inputs, ...proc.outputs].map(port => port.name));
  const reserved = new Set(declared);
  let hasDuplicates = false;
  function collect(stmts) {
    for (const s of stmts) {
      if (s.op === "chan") {
        if (reserved.has(s.name)) hasDuplicates = true;
        reserved.add(s.name);
      } else if (s.op === "switch") {
        for (const arm of s.arms) collect(arm.body);
        if (s.defaultBody) collect(s.defaultBody);
      } else if (s.op === "spec") {
        for (const br of s.branches) collect(br.body);
      }
    }
  }
  collect(proc.body);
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
 * Step 1: Unbox non-IMM closed-product ports (1..8 fields) on internal procedures.
 * Keeps a 1-in, 1-out entry procedure by wrapping the original entry if unboxed.
 */
function unboxProductPorts(cloned, entryName, schemaInfo, noUnboxSet) {
  const { schemaNodes, internSchemaExpr } = schemaInfo;
  const procMap = new Map(cloned.map((p) => [p.name, p]));
  let gensym = 0;
  const fresh = (prefix) => `%ub_${prefix}_${gensym++}`;

  // Determine unboxing signature per proc (never unbox the top-level entry directly;
  // if entry is recursive and has product ports, create a wrapper entry!)
  let actualEntryName = entryName;
  const entryProc = procMap.get(entryName);
  if (entryProc) {
    // Check if any proc spawns entryName
    let entryCalled = false;
    const checkCalls = (stmts) => {
      for (const s of stmts || []) {
        if (s.op === "spawn" && s.target === entryName) entryCalled = true;
        else if (s.op === "switch") {
          for (const a of s.arms) checkCalls(a.body);
          if (s.defaultBody) checkCalls(s.defaultBody);
        } else if (s.op === "spec") {
          for (const b of s.branches) checkCalls(b.body);
        }
      }
    };
    for (const p of cloned) checkCalls(p.body);

    const inSid = internSchemaExpr(entryProc.inputs[0].schema);
    const outSid = internSchemaExpr(entryProc.outputs[0].schema);
    const inSn = schemaNodes[inSid];
    const canUnboxEntry =
      inSn.kind === "product" && inSn.reprClass !== "IMM" && inSn.edges.length >= 1 && inSn.edges.length <= MAX_UNBOX_FIELDS;

    if (entryCalled && canUnboxEntry) {
      const wrapperName = "@__uvm_entry_wrap";
      actualEntryName = wrapperName;
      const inName = "%ew_in";
      const outName = "%ew_out";
      cloned.push({
        name: wrapperName,
        inputs: [{ name: inName, schema: cloneAst(entryProc.inputs[0].schema) }],
        outputs: [{ name: outName, schema: cloneAst(entryProc.outputs[0].schema) }],
        body: [{ op: "spawn", target: entryName, inputs: [inName], outputs: [outName], after: null, token: null }]
      });
    }
  }

  // Build schema AST helper by looking up existing schema declarations or synthesizing inline product/ref
  // Note: we attach `.sid` directly to every port/chan descriptor so downstream passes never re-parse ASTs!
  // We unbox closed-product INPUT ports into register arguments while keeping single-UVal register returns.
  const unboxMeta = new Map();
  for (const p of cloned) {
    if (p.name === actualEntryName || noUnboxSet.has(p.name)) continue;
    const inPlan = p.inputs.map((port) => {
      const sid = internSchemaExpr(port.schema);
      const sn = schemaNodes[sid];
      if (sn.kind === "product" && sn.reprClass !== "IMM" && sn.edges.length >= 1 && sn.edges.length <= MAX_UNBOX_FIELDS) {
        return { unbox: true, sid, sn, orig: port };
      }
      return { unbox: false, sid, sn, orig: port };
    });
    const outPlan = p.outputs.map((port) => {
      const sid = internSchemaExpr(port.schema);
      const sn = schemaNodes[sid];
      return { unbox: false, sid, sn, orig: port };
    });

    const totalIn = inPlan.reduce((acc, x) => acc + (x.unbox ? x.sn.edges.length : 1), 0);
    if (inPlan.some((x) => x.unbox) && totalIn <= 16) {
      unboxMeta.set(p.name, { inPlan, outPlan });
    }
  }

  // Rewrite call sites in all blocks first
  function rewriteCallsInBlock(stmts) {
    const out = [];
    for (const s of stmts || []) {
      if (s.op === "switch") {
        out.push({
          ...s,
          arms: s.arms.map((a) => ({ ...a, body: rewriteCallsInBlock(a.body) })),
          defaultBody: s.defaultBody ? rewriteCallsInBlock(s.defaultBody) : null
        });
        continue;
      }
      if (s.op === "spec") {
        out.push({
          ...s,
          branches: s.branches.map((b) => ({ ...b, body: rewriteCallsInBlock(b.body) }))
        });
        continue;
      }
      if (s.op === "spawn" && unboxMeta.has(s.target)) {
        const meta = unboxMeta.get(s.target);
        const newIns = [];
        const preStmts = [];
        const postStmts = [];
        for (let i = 0; i < s.inputs.length; i++) {
          const pl = meta.inPlan[i];
          const srcCh = s.inputs[i];
          if (!pl.unbox) {
            newIns.push(srcCh);
          } else {
            const fields = [];
            for (const edge of pl.sn.edges) {
              const fc = fresh("in");
              preStmts.push({ op: "chan", name: fc, _sid: edge.target });
              fields.push({ label: edge.label, name: fc });
              newIns.push(fc);
            }
            preStmts.push({ op: "demux", src: srcCh, _sid: pl.sid, fields });
          }
        }
        const newOuts = [];
        for (let i = 0; i < s.outputs.length; i++) {
          const pl = meta.outPlan[i];
          const dstCh = s.outputs[i];
          if (!pl.unbox) {
            newOuts.push(dstCh);
          } else {
            const fields = [];
            for (const edge of pl.sn.edges) {
              const fc = fresh("out");
              preStmts.push({ op: "chan", name: fc, _sid: edge.target });
              fields.push({ label: edge.label, name: fc });
              newOuts.push(fc);
            }
            postStmts.push({ op: "mux", fields, dst: dstCh, _sid: pl.sid });
          }
        }
        out.push(...preStmts, { ...s, inputs: newIns, outputs: newOuts }, ...postStmts);
        continue;
      }
      out.push(s);
    }
    return out;
  }

  for (const p of cloned) {
    p.body = rewriteCallsInBlock(p.body);
  }

  function appendSinkingThroughSwitch(stmts, demuxStmt) {
    if (stmts.length > 0) {
      const last = stmts[stmts.length - 1];
      if (last.op === "switch") {
        // Check if `demuxStmt.src` is produced inside `last`
        const deps = computeStmtDeps(last);
        if (deps.outs.has(demuxStmt.src)) {
          return [
            ...stmts.slice(0, -1),
            {
              ...last,
              arms: last.arms.map((a) => ({
                ...a,
                body: appendSinkingThroughSwitch(a.body, cloneAst(demuxStmt))
              })),
              defaultBody: last.defaultBody
                ? appendSinkingThroughSwitch(last.defaultBody, cloneAst(demuxStmt))
                : null
            }
          ];
        }
      }
    }
    return [...stmts, demuxStmt];
  }

  // Rewrite procedure headers & bodies for unboxed procs
  for (const p of cloned) {
    const meta = unboxMeta.get(p.name);
    if (!meta) continue;
    const newInputs = [];
    const prolog = [];
    const epilogDemuxes = [];
    for (const pl of meta.inPlan) {
      if (!pl.unbox) {
        newInputs.push({ name: pl.orig.name, _sid: pl.sid });
      } else {
        const fields = [];
        for (const edge of pl.sn.edges) {
          const fc = fresh("pin");
          newInputs.push({ name: fc, _sid: edge.target });
          fields.push({ label: edge.label, name: fc });
        }
        prolog.push({ op: "chan", name: pl.orig.name, _sid: pl.sid });
        prolog.push({ op: "mux", fields, dst: pl.orig.name, _sid: pl.sid });
      }
    }
    const newOutputs = [];
    for (const pl of meta.outPlan) {
      if (!pl.unbox) {
        newOutputs.push({ name: pl.orig.name, _sid: pl.sid });
      } else {
        const fields = [];
        for (const edge of pl.sn.edges) {
          const fc = fresh("pout");
          newOutputs.push({ name: fc, _sid: edge.target });
          fields.push({ label: edge.label, name: fc });
        }
        prolog.push({ op: "chan", name: pl.orig.name, _sid: pl.sid });
        epilogDemuxes.push({ op: "demux", src: pl.orig.name, _sid: pl.sid, fields });
      }
    }
    p.inputs = newInputs;
    p.outputs = newOutputs;
    let newBody = [...prolog, ...p.body];
    for (const dm of epilogDemuxes) {
      newBody = appendSinkingThroughSwitch(newBody, dm);
    }
    p.body = newBody;
  }

  return { procs: cloned, entryName: actualEntryName };
}

/**
 * Resolve and attach numeric `_sid` schema IDs on every port, chan, and statement,
 * and hoist all `chan` declarations inside each proc (or `spec` sub-scope) into a
 * schema map `chanSchemas: Map<chanName, schemaId>`.
 */
function resolveProcChannelSchemas(proc, schemaInfo) {
  const { internSchemaExpr } = schemaInfo;
  const sidOf = (s, field = "schema", fallbackKey = "_sid") => {
    if (typeof s[fallbackKey] === "number") return s[fallbackKey];
    return internSchemaExpr(s[field]);
  };

  const chanSchemas = new Map();
  for (const inp of proc.inputs) {
    const sid = typeof inp._sid === "number" ? inp._sid : internSchemaExpr(inp.schema);
    inp._sid = sid;
    chanSchemas.set(inp.name, sid);
  }
  for (const out of proc.outputs) {
    const sid = typeof out._sid === "number" ? out._sid : internSchemaExpr(out.schema);
    out._sid = sid;
    chanSchemas.set(out.name, sid);
  }

  function walk(stmts) {
    for (const s of stmts || []) {
      if (s.op === "chan") {
        const sid = sidOf(s);
        s._sid = sid;
        chanSchemas.set(s.name, sid);
      } else if (s.op === "demux" || s.op === "mux" || s.op === "drain") {
        s._sid = sidOf(s);
      } else if (s.op === "coerce") {
        s._srcSid = typeof s._srcSid === "number" ? s._srcSid : internSchemaExpr(s.srcSchema);
        s._dstSid = typeof s._dstSid === "number" ? s._dstSid : internSchemaExpr(s.dstSchema);
      } else if (s.op === "switch") {
        for (const a of s.arms) walk(a.body);
        if (s.defaultBody) walk(s.defaultBody);
      } else if (s.op === "spec") {
        for (const b of s.branches) walk(b.body);
      }
    }
  }
  walk(proc.body);
  return chanSchemas;
}

/**
 * Compute external I/O dependencies of a statement (treating `switch` and `spec`
 * as compound nodes) for topological sorting.
 */
function computeStmtDeps(s) {
  const ins = new Set();
  const outs = new Set();

  const walkNested = (list) => {
    const innerLocals = new Set();
    for (const st of list || []) {
      if (st.op === "chan") innerLocals.add(st.name);
      else if (st.op === "barrier") innerLocals.add("BAR:" + st.name);
      else if (st.op === "spawn" && st.token) innerLocals.add("TOK:" + st.token);
    }
    for (const st of list || []) {
      const sub = computeStmtDeps(st);
      for (const x of sub.ins) if (!innerLocals.has(x)) ins.add(x);
      for (const y of sub.outs) if (!innerLocals.has(y)) outs.add(y);
    }
  };

  switch (s.op) {
    case "chan":
    case "barrier":
      break;
    case "const_unit":
      outs.add(s.dst);
      break;
    case "drain":
      ins.add(s.src);
      if (s.barrier) outs.add("BAR:" + s.barrier);
      break;
    case "gate":
      if (s.barrier) ins.add("BAR:" + s.barrier);
      ins.add(s.src);
      outs.add(s.dst);
      break;
    case "splice":
    case "coerce":
    case "wrap":
    case "match":
      ins.add(s.src);
      outs.add(s.dst);
      break;
    case "wrap_mux":
      for (const f of s.fields) ins.add(f.name);
      outs.add(s.dst);
      break;
    case "match_demux":
      ins.add(s.src);
      for (const f of s.fields) outs.add(f.name);
      break;
    case "tee":
      ins.add(s.src);
      for (const d of s.dsts) outs.add(d);
      break;
    case "demux":
      ins.add(s.src);
      for (const f of s.fields) outs.add(f.name);
      break;
    case "mux":
      for (const f of s.fields) ins.add(f.name);
      outs.add(s.dst);
      break;
    case "spawn":
      for (const x of s.inputs) ins.add(x);
      if (s.after) ins.add("TOK:" + s.after);
      for (const y of s.outputs) outs.add(y);
      if (s.token) outs.add("TOK:" + s.token);
      break;
    case "exec":
      for (const x of s.inputs) ins.add(x);
      for (const y of s.outputs) outs.add(y);
      break;
    case "switch":
      for (const x of s.inputs) ins.add(x);
      for (const arm of s.arms) walkNested(arm.body);
      if (s.defaultBody) walkNested(s.defaultBody);
      break;
    case "spec":
      for (const x of s.inputs) ins.add(x);
      for (const y of s.outputs) outs.add(y);
      break;
    default:
      throw new Error(`UVM planner: unsupported statement op '${s.op}'`);
  }
  return { ins, outs };
}

/**
 * Step 2: Topologically sort every block so producers always execute before consumers,
 * preserving original lexical order as tie-breaker (for deterministic failure ordering).
 */
function topoSortBlock(stmts, availIn, where) {
  const execStmts = (stmts || []).filter((s) => s.op !== "chan" && s.op !== "barrier");
  const deps = execStmts.map((s) => computeStmtDeps(s));
  const ready = new Set(availIn);
  const barrierWriters = new Map();
  for (let i = 0; i < deps.length; i++) {
    for (const name of deps[i].outs) {
      if (!name.startsWith("BAR:")) continue;
      if (!barrierWriters.has(name)) barrierWriters.set(name, []);
      barrierWriters.get(name).push(i);
    }
  }
  for (const s of stmts || []) {
    if (s.op !== "barrier") continue;
    const barrier = "BAR:" + s.name;
    // A declared barrier with no drain guards passes immediately.
    if (!barrierWriters.has(barrier)) ready.add(barrier);
  }
  const done = new Array(execStmts.length).fill(false);
  const sorted = [];
  let rem = execStmts.length;

  while (rem > 0) {
    let picked = -1;
    for (let i = 0; i < execStmts.length; i++) {
      if (done[i]) continue;
      let ok = true;
      for (const req of deps[i].ins) {
        const writers = barrierWriters.get(req);
        const settled = writers ? writers.every(w => w === i || done[w]) : ready.has(req);
        if (!settled) { ok = false; break; }
      }
      if (ok) { picked = i; break; }
    }
    if (picked < 0) {
      const stuck = execStmts.filter((_, i) => !done[i]).map((s) => s.op).join(", ");
      throw new Error(`UVM topological sort stuck in ${where}: [${stuck}]`);
    }
    done[picked] = true;
    rem--;
    const s = execStmts[picked];

    if (s.op === "switch") {
      // Other statements' guards have settled. Each arm still schedules its own
      // drains, and an arm without drains needs only the enclosing readiness.
      const armReady = new Set(ready);
      for (const req of deps[picked].ins) {
        if (barrierWriters.has(req)) armReady.add(req);
      }
      const sortedArms = s.arms.map((arm, idx) => ({
        ...arm,
        body: topoSortBlock(arm.body, armReady, `${where}/sw${idx}`)
      }));
      const sortedDef = s.defaultBody
        ? topoSortBlock(s.defaultBody, armReady, `${where}/swdef`)
        : null;
      sorted.push({ ...s, arms: sortedArms, defaultBody: sortedDef, _producedChans: [...deps[picked].outs].filter((x) => !x.startsWith("BAR:") && !x.startsWith("TOK:")) });
    } else if (s.op === "spec") {
      const sortedBranches = s.branches.map((br, idx) => ({
        ...br,
        body: topoSortBlock(br.body, new Set(s.inputs), `${where}/sp${idx}`)
      }));
      sorted.push({ ...s, branches: sortedBranches });
    } else if (s.op === "gate") {
      // Scheduling has placed every drain of this barrier before the gate.
      // Its remaining effect is a move, even with peepholes disabled.
      sorted.push({ op: "splice", src: s.src, dst: s.dst });
    } else {
      sorted.push(s);
    }
    for (const name of deps[picked].outs) {
      const writers = barrierWriters.get(name);
      if (!writers || writers.every(w => done[w])) ready.add(name);
    }
  }

  return sorted;
}

/**
 * Count total occurrences of each channel across an entire proc body (used to check
 * whether an intermediate channel has strictly 1 producer and 1 consumer).
 */
function countProcChanOccurrences(stmts, counts = new Map()) {
  const bump = (c) => counts.set(c, (counts.get(c) || 0) + 1);
  for (const s of stmts || []) {
    switch (s.op) {
      case "const_unit": bump(s.dst); break;
      case "drain": bump(s.src); break;
      case "gate":
      case "splice":
      case "coerce":
      case "wrap":
      case "match":
        bump(s.src); bump(s.dst); break;
      case "wrap_mux":
        for (const f of s.fields) bump(f.name);
        bump(s.dst); break;
      case "match_demux":
        bump(s.src);
        for (const f of s.fields) bump(f.name);
        break;
      case "tee":
        bump(s.src);
        for (const d of s.dsts) bump(d);
        break;
      case "demux":
        bump(s.src);
        for (const f of s.fields) bump(f.name);
        break;
      case "mux":
        for (const f of s.fields) bump(f.name);
        bump(s.dst); break;
      case "spawn":
      case "exec":
        for (const x of s.inputs) bump(x);
        for (const y of s.outputs) bump(y);
        break;
      case "switch":
        for (const x of s.inputs) bump(x);
        for (const a of s.arms) countProcChanOccurrences(a.body, counts);
        if (s.defaultBody) countProcChanOccurrences(s.defaultBody, counts);
        break;
      case "spec":
        for (const x of s.inputs) bump(x);
        for (const y of s.outputs) bump(y);
        for (const b of s.branches) countProcChanOccurrences(b.body, counts);
        break;
    }
  }
  return counts;
}

/**
 * Step 3: Peephole optimizations on topologically sorted blocks:
 *   - Propagate single-use local `splice %a -> %b` within the same block so adjacent
 *     `mux -> splice -> demux` and `mux -> wrap` expose direct connections
 *   - Eliminate single-use `mux (...) -> %p` + `demux %p -> (...)` in the same block
 *   - Fuse single-use `mux (...) -> %p` + `wrap |tag %p -> %u` (`STRUCT`) into `wrap_mux`
 *   - Fuse `match /tag %u -> %p` + single-use `demux %p -> (...)` (`STRUCT`) into `match_demux`
 */
function optimizeBlockPeepholes(stmts, procPortSet, occCounts, chanSchemas, schemaNodes) {
  // Recurse into nested blocks first
  let list = stmts.map((s) => {
    if (s.op === "switch") {
      return {
        ...s,
        arms: s.arms.map((a) => ({
          ...a,
          body: optimizeBlockPeepholes(a.body, procPortSet, occCounts, chanSchemas, schemaNodes)
        })),
        defaultBody: s.defaultBody
          ? optimizeBlockPeepholes(s.defaultBody, procPortSet, occCounts, chanSchemas, schemaNodes)
          : null
      };
    }
    if (s.op === "spec") {
      const innerPorts = new Set([...s.inputs, ...s.outputs]);
      return {
        ...s,
        branches: s.branches.map((b) => {
          const brOcc = countProcChanOccurrences(b.body);
          for (const p of innerPorts) brOcc.set(p, (brOcc.get(p) || 0) + 2);
          return {
            ...b,
            body: optimizeBlockPeepholes(b.body, innerPorts, brOcc, chanSchemas, schemaNodes)
          };
        })
      };
    }
    return s;
  });

  const isSingleUseTemp = (ch) => !procPortSet.has(ch) && occCounts.get(ch) === 2;

  // Forward-propagate trivial single-use `splice %a -> %b` inside this block where `%b`
  // is a single-use temp defined and consumed in this block!
  const defIdx = new Map();
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    if (s.op === "splice" && isSingleUseTemp(s.dst)) {
      defIdx.set(s.dst, i);
    }
  }
  if (defIdx.size > 0) {
    // Only substitute if the consumer is also at the top level of `list` (not inside nested switch/spec)
    const alias = new Map();
    const resolve = (c) => {
      let cur = c;
      while (alias.has(cur)) cur = alias.get(cur);
      return cur;
    };
    const removable = new Set();
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      if (s.op === "switch" || s.op === "spec") continue;
      // Check if any direct input of `s` is in `defIdx`
      const replaceIn = (c) => {
        if (defIdx.has(c)) {
          const di = defIdx.get(c);
          removable.add(di);
          return resolve(list[di].src);
        }
        return c;
      };
      switch (s.op) {
        case "drain": s.src = replaceIn(s.src); break;
        case "splice":
          s.src = replaceIn(s.src);
          if (defIdx.has(s.dst)) alias.set(s.dst, s.src);
          break;
        case "coerce":
        case "wrap":
        case "match":
        case "demux":
          s.src = replaceIn(s.src);
          break;
        case "mux":
          for (const f of s.fields) f.name = replaceIn(f.name);
          break;
        case "tee":
          s.src = replaceIn(s.src);
          break;
        case "spawn":
        case "exec":
          s.inputs = s.inputs.map(replaceIn);
          break;
      }
    }
    if (removable.size > 0) {
      list = list.filter((_, idx) => !removable.has(idx));
    }
  }

  // Re-check `mux -> demux`, `mux -> wrap`, and `match -> demux` in `list`
  const muxByDst = new Map();
  const matchByDst = new Map();
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    if (s.op === "mux" && isSingleUseTemp(s.dst)) muxByDst.set(s.dst, i);
    else if (s.op === "match" && isSingleUseTemp(s.dst)) matchByDst.set(s.dst, i);
  }

  const killed = new Set();
  const out = [];
  for (let i = 0; i < list.length; i++) {
    if (killed.has(i)) continue;
    const s = list[i];

    // 1. `mux (f_i: %a_i) -> %p` + `demux %p -> (f_i: %b_i)` => `splice %a_i -> %b_i`
    if (s.op === "demux" && muxByDst.has(s.src)) {
      const mi = muxByDst.get(s.src);
      const ms = list[mi];
      if (ms.fields.length === s.fields.length) {
        const mSorted = [...ms.fields].sort((a, b) => compareLabels(a.label, b.label));
        const dSorted = [...s.fields].sort((a, b) => compareLabels(a.label, b.label));
        let sameLabels = true;
        for (let k = 0; k < mSorted.length; k++) {
          if (mSorted[k].label !== dSorted[k].label) { sameLabels = false; break; }
        }
        if (sameLabels) {
          killed.add(mi);
          // Mark older output slot in `out` as nulled
          const outPos = out.indexOf(ms);
          if (outPos >= 0) out.splice(outPos, 1);
          for (let k = 0; k < mSorted.length; k++) {
            out.push({ op: "splice", src: mSorted[k].name, dst: dSorted[k].name });
          }
          continue;
        }
      }
    }

    // 2. `mux (f_i: %a_i) -> %p` + `wrap |tag %p -> %u` (both STRUCT, >= 1 field) => `wrap_mux`
    if (s.op === "wrap" && muxByDst.has(s.src)) {
      const mi = muxByDst.get(s.src);
      const ms = list[mi];
      const pSid = chanSchemas.get(s.src);
      const uSid = chanSchemas.get(s.dst);
      if (
        pSid !== undefined && uSid !== undefined &&
        schemaNodes[pSid].reprClass === "STRUCT" &&
        schemaNodes[uSid].reprClass === "STRUCT" &&
        ms.fields.length >= 1
      ) {
        killed.add(mi);
        const outPos = out.indexOf(ms);
        if (outPos >= 0) out.splice(outPos, 1);
        const sortedFields = [...ms.fields].sort((a, b) => compareLabels(a.label, b.label));
        out.push({
          op: "wrap_mux",
          tag: s.tag,
          fields: sortedFields,
          dst: s.dst,
          _prodSid: pSid,
          _unionSid: uSid
        });
        continue;
      }
    }

    // 3. `match /tag %u -> %p` + `demux %p -> (f_i: %b_i)` (both STRUCT, >= 1 field) => `match_demux`
    if (s.op === "demux" && matchByDst.has(s.src)) {
      const mi = matchByDst.get(s.src);
      const ms = list[mi];
      const uSid = chanSchemas.get(ms.src);
      const pSid = chanSchemas.get(s.src);
      if (
        uSid !== undefined && pSid !== undefined &&
        schemaNodes[uSid].reprClass === "STRUCT" &&
        schemaNodes[pSid].reprClass === "STRUCT" &&
        s.fields.length >= 1
      ) {
        killed.add(mi);
        const outPos = out.indexOf(ms);
        if (outPos >= 0) out.splice(outPos, 1);
        const sortedFields = [...s.fields].sort((a, b) => compareLabels(a.label, b.label));
        out.push({
          op: "match_demux",
          tag: ms.tag,
          src: ms.src,
          fields: sortedFields,
          _unionSid: uSid,
          _prodSid: pSid
        });
        continue;
      }
    }

    out.push(s);
  }

  return out;
}

/**
 * Step 4: Call-graph SCC analysis and procedure execution-mode classification:
 *   - `ACYCLIC`: Not in any recursive cycle -> direct C function (`O(1)` stack)
 *   - `SELF_TAIL`: Singleton self-recursive SCC where all self-calls are in tail position -> C `goto` loop
 *   - `SELF_TMC`: Singleton self-recursive SCC with 1 `STRUCT` output where all self-calls
 *     are either tail or immediately wrapped by a single `wrap_mux` / `mux` / `wrap` -> C TMC `goto` loop
 *   - `CONT_STACK`: General non-tail or mutually recursive SCC -> heap `UContFrame` state machine
 */
function classifyProcs(procs, chanSchemasMap, schemaNodes) {
  const procNames = new Set(procs.map((p) => p.name));
  const edges = new Map();

  const collectCallees = (stmts, set) => {
    for (const s of stmts || []) {
      if (s.op === "spawn" && procNames.has(s.target)) set.add(s.target);
      else if (s.op === "switch") {
        for (const a of s.arms) collectCallees(a.body, set);
        if (s.defaultBody) collectCallees(s.defaultBody, set);
      } else if (s.op === "spec") {
        for (const b of s.branches) collectCallees(b.body, set);
      }
    }
  };

  for (const p of procs) {
    const set = new Set();
    collectCallees(p.body, set);
    edges.set(p.name, set);
  }

  // Tarjan's SCC algorithm
  let idx = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const stack = [];
  const sccs = [];

  function strongConnect(v) {
    indices.set(v, idx);
    lowlink.set(v, idx);
    idx++;
    stack.push(v);
    onStack.add(v);

    for (const w of edges.get(v) || []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp = [];
      for (;;) {
        const w = stack.pop();
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      sccs.push(comp);
    }
  }

  for (const p of procs) {
    if (!indices.has(p.name)) strongConnect(p.name);
  }

  const procMap = new Map(procs.map((p) => [p.name, p]));
  const modeByProc = new Map();

  // Check if all self-calls in `p` are tail calls (`SELF_TAIL`) or TMC calls (`SELF_TMC`)
  function analyzeSelfRecursion(p) {
    const outNames = p.outputs.map((o) => o.name);
    const chanSchemas = chanSchemasMap.get(p.name);
    let sawSelfCall = false;
    let allTail = true;
    let allTmc = p.outputs.length === 1 && schemaNodes[chanSchemas.get(outNames[0])].reprClass === "STRUCT";
    const pendingTail = [];
    const pendingTmc = [];

    function hasSelfCallAnywhere(stmts) {
      for (const s of stmts || []) {
        if (s.op === "spawn" && s.target === p.name) return true;
        if (s.op === "switch") {
          for (const a of s.arms) if (hasSelfCallAnywhere(a.body)) return true;
          if (s.defaultBody && hasSelfCallAnywhere(s.defaultBody)) return true;
        } else if (s.op === "spec") {
          for (const b of s.branches) if (hasSelfCallAnywhere(b.body)) return true;
        }
      }
      return false;
    }

    // `tailOutMap` maps local output channels of this block to proc outputs (initially identity on proc outputs)
    function checkTailBlock(stmts) {
      if (!hasSelfCallAnywhere(stmts)) return;
      // Only the LAST statement (or second-to-last + constructor for TMC, or trailing `switch`) may contain self-calls!
      // First trace trivial trailing `splice %tmp -> %out` moves at the end of the block
      const outAlias = new Map(outNames.map((nm, idx) => [nm, idx]));
      let endIdx = stmts.length - 1;
      while (endIdx >= 0 && stmts[endIdx].op === "splice" && outAlias.has(stmts[endIdx].dst)) {
        const outPortIdx = outAlias.get(stmts[endIdx].dst);
        outAlias.set(stmts[endIdx].src, outPortIdx);
        endIdx--;
      }
      if (endIdx < 0) return;

      // Ensure no self-calls appear BEFORE `endIdx` (except `endIdx - 1` when `endIdx` is the TMC constructor!)
      const last = stmts[endIdx];

      if (last.op === "switch") {
        if (hasSelfCallAnywhere(stmts.slice(0, endIdx))) {
          allTail = false;
          allTmc = false;
          return;
        }
        // Only if the `switch`'s outputs flow directly to `proc.outputs`!
        const swOuts = last._producedChans || [];
        if (swOuts.some((c) => !outAlias.has(c))) {
          allTail = false;
          allTmc = false;
          return;
        }
        for (const a of last.arms) checkTailBlock(a.body);
        if (last.defaultBody) checkTailBlock(last.defaultBody);
        return;
      }

      if (last.op === "spawn" && last.target === p.name) {
        if (hasSelfCallAnywhere(stmts.slice(0, endIdx))) {
          allTail = false;
          allTmc = false;
          return;
        }
        sawSelfCall = true;
        // Exact tail match: outputs[j] maps to outPortIdx === j for all j
        let exactMatch = last.outputs.length === outNames.length;
        if (exactMatch) {
          for (let j = 0; j < last.outputs.length; j++) {
            if (outAlias.get(last.outputs[j]) !== j) { exactMatch = false; break; }
          }
        }
        if (exactMatch) {
          pendingTail.push(last);
        } else {
          allTail = false;
          allTmc = false;
        }
        return;
      }

      // Check TMC: `stmts[endIdx - 1]` is `spawn @self(...) -> (%rec)` and `last` (`stmts[endIdx]`)
      // is `wrap_mux` or `mux` or `wrap` producing `outNames[0]` using `%rec` in exactly 1 slot!
      if (
        allTmc &&
        endIdx >= 1 &&
        stmts[endIdx - 1].op === "spawn" &&
        stmts[endIdx - 1].target === p.name &&
        !hasSelfCallAnywhere(stmts.slice(0, endIdx - 1))
      ) {
        const sp = stmts[endIdx - 1];
        const recCh = sp.outputs[0];
        if (sp.outputs.length === 1 && outAlias.get(last.dst) === 0) {
          if (last.op === "wrap_mux" || last.op === "mux") {
            const holeIndices = [];
            for (let fi = 0; fi < last.fields.length; fi++) {
              if (last.fields[fi].name === recCh) holeIndices.push(fi);
            }
            if (holeIndices.length === 1 && schemaNodes[chanSchemas.get(last.dst)].reprClass === "STRUCT") {
              sawSelfCall = true;
              allTail = false;
              pendingTmc.push({ sp, cons: last, holeIdx: holeIndices[0] });
              return;
            }
          } else if (last.op === "wrap" && last.src === recCh && schemaNodes[chanSchemas.get(last.dst)].reprClass === "STRUCT") {
            sawSelfCall = true;
            allTail = false;
            pendingTmc.push({ sp, cons: last, holeIdx: 0 });
            return;
          }
        }
      }

      // Otherwise there is a non-tail, non-TMC self-call in `stmts`!
      allTail = false;
      allTmc = false;
    }

    checkTailBlock(p.body);
    if (allTail && sawSelfCall) {
      for (const sp of pendingTail) sp._selfMode = "TAIL";
      return "SELF_TAIL";
    }
    if (allTmc && sawSelfCall) {
      for (const sp of pendingTail) sp._selfMode = "TAIL";
      for (const { sp, cons, holeIdx } of pendingTmc) {
        sp._selfMode = "TMC";
        sp._tmcCons = cons;
        sp._tmcHoleIdx = holeIdx;
        cons._elidedByTmc = true;
      }
      return "SELF_TMC";
    }
    return "CONT_STACK";
  }

  for (const comp of sccs) {
    if (comp.length > 1) {
      for (const nm of comp) modeByProc.set(nm, "CONT_STACK");
    } else {
      const nm = comp[0];
      const selfRecursive = edges.get(nm)?.has(nm);
      if (!selfRecursive) {
        modeByProc.set(nm, "ACYCLIC");
      } else {
        modeByProc.set(nm, analyzeSelfRecursion(procMap.get(nm)));
      }
    }
  }

  return modeByProc;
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
  switch (s.op) {
    case "const_unit":
      return [];
    case "drain":
    case "splice":
    case "coerce":
    case "wrap":
    case "match":
    case "match_demux":
    case "demux":
    case "tee":
      return [s.src];
    case "wrap_mux":
    case "mux":
      return s.fields.map((f) => f.name);
    case "spawn":
    case "exec":
    case "spec":
      return [...s.inputs];
    case "switch":
      return []; // `switch` peeks `s.inputs` without consuming them!
    default:
      throw new Error(`UVM Perceus: unknown op '${s.op}'`);
  }
}

export function getStmtOutputs(s) {
  switch (s.op) {
    case "drain":
      return [];
    case "const_unit":
    case "splice":
    case "coerce":
    case "wrap":
    case "wrap_mux":
    case "match":
    case "mux":
      return [s.dst];
    case "match_demux":
    case "demux":
      return s.fields.map((f) => f.name);
    case "tee":
      return [...s.dsts];
    case "spawn":
    case "exec":
    case "spec":
      return [...s.outputs];
    case "switch":
      return [...(s._producedChans || [])];
    default:
      throw new Error(`UVM Perceus: unknown op '${s.op}'`);
  }
}

function annotatePerceusBlock(stmts, liveAfter, isTmc = false) {
  let live = new Set(liveAfter);

  for (let i = stmts.length - 1; i >= 0; i--) {
    const s = stmts[i];

    if (isTmc && s._elidedByTmc) {
      // If `s` (`wrap_mux`/`mux`/`wrap`) was fused into the preceding TMC `spawn @self`:
      // its sibling inputs (all except the recursive hole!) are consumed BEFORE `spawn @self`!
      const sp = stmts[i - 1];
      const outs = getStmtOutputs(s);
      for (const o of outs) live.delete(o);
      s._unusedOuts = [];
      const siblingInputs = [];
      if (s.op === "wrap_mux" || s.op === "mux") {
        for (let fi = 0; fi < s.fields.length; fi++) {
          if (fi !== sp._tmcHoleIdx) siblingInputs.push(s.fields[fi].name);
        }
      }
      const sibModes = new Array(siblingInputs.length);
      for (let j = siblingInputs.length - 1; j >= 0; j--) {
        const ch = siblingInputs[j];
        if (live.has(ch)) sibModes[j] = "dup";
        else {
          sibModes[j] = "move";
          live.add(ch);
        }
      }
      sp._tmcSiblingInputs = siblingInputs;
      sp._tmcSiblingModes = sibModes;
      // Also mark `sp.outputs[0]` as live so `sp` knows its output isn't unused
      live.add(sp.outputs[0]);
      continue;
    }

    if (s.op === "switch") {
      const armBodies = [
        ...s.arms.map((a) => ({ holder: a, body: a.body, dropKey: "_entryDrops" })),
        ...(s.defaultBody ? [{ holder: s, body: s.defaultBody, dropKey: "_defaultEntryDrops" }] : [])
      ];

      // Channels defined inside an arm (as local `chan`s) cannot be live *before* the switch!
      const armLiveIns = armBodies.map(({ body }) => {
        const rawLive = annotatePerceusBlock(body, live, isTmc);
        return rawLive;
      });

      const unionArmLive = new Set();
      for (const al of armLiveIns) {
        for (const ch of al) unionArmLive.add(ch);
      }
      // Remove channels produced BY the switch itself from `unionArmLive` (unless read before redef, impossible in SSA)
      for (const prodCh of s._producedChans || []) {
        unionArmLive.delete(prodCh);
      }

      // Any channel in `unionArmLive` that is NOT in `armLiveIns[k]` must be dropped upon entering arm `k`!
      for (let k = 0; k < armBodies.length; k++) {
        const drops = [];
        for (const ch of unionArmLive) {
          if (!armLiveIns[k].has(ch)) drops.push(ch);
        }
        armBodies[k].holder[armBodies[k].dropKey] = drops;
      }

      // Inspected switch inputs that are NOT in `unionArmLive` must stay alive until `switch`
      // peeks their tags, then be dropped immediately before entering the matched arm!
      const postPeekDrops = [];
      const seenInsp = new Set();
      for (const insp of s.inputs) {
        if (seenInsp.has(insp)) continue;
        seenInsp.add(insp);
        if (!unionArmLive.has(insp)) {
          postPeekDrops.push(insp);
        }
      }
      s._postPeekDrops = postPeekDrops;

      live = new Set(unionArmLive);
      for (const insp of s.inputs) live.add(insp);
      continue;
    }

    if (s.op === "spec") {
      // Annotate each speculative branch independently (inputs -> outputs)
      const specOutSet = new Set(s.outputs);
      for (const br of s.branches) {
        const brLiveIn = annotatePerceusBlock(br.body, specOutSet);
        const entryDrops = [];
        const seenIn = new Set();
        for (const inp of s.inputs) {
          if (seenIn.has(inp)) continue;
          seenIn.add(inp);
          if (!brLiveIn.has(inp)) entryDrops.push(inp);
        }
        br._entryDrops = entryDrops;
      }
      // Now treat `spec` at the outer level like an ordinary multi-in, multi-out op!
    }

    const outs = getStmtOutputs(s);
    const unusedOuts = [];
    for (const o of outs) {
      if (live.has(o)) live.delete(o);
      else unusedOuts.push(o);
    }
    s._unusedOuts = unusedOuts;

    const uses = getStmtInputUses(s);
    const useModes = new Array(uses.length);
    for (let j = uses.length - 1; j >= 0; j--) {
      const ch = uses[j];
      if (live.has(ch)) {
        useModes[j] = "dup";
      } else {
        useModes[j] = "move";
        live.add(ch);
      }
    }
    s._useModes = useModes;
  }

  return live;
}

export function planProcs(mod, schemaInfo, { providerProcs = [], optimize = true } = {}) {
  const { schemaNodes } = schemaInfo;
  const boxedProcs = new Set(providerProcs);
  for (const k of mod.kernels || []) {
    for (const b of k.blocks || []) {
      if (b.term?.op === "handoff") boxedProcs.add(b.term.target);
    }
  }
  const cloned = (mod.procs || []).map(p => cloneAst(p));
  for (const p of cloned) uniquifyProcChannels(p);
  const { procs, entryName } = optimize
    ? unboxProductPorts(cloned, schemaInfo.entryName, schemaInfo, boxedProcs)
    : { procs: cloned, entryName: schemaInfo.entryName };

  const chanSchemasMap = new Map();
  for (const p of procs) {
    const cs = resolveProcChannelSchemas(p, schemaInfo);
    chanSchemasMap.set(p.name, cs);
  }

  // Re-check `needsSplit` for any `demux` introduced by port unboxing!
  const markDemuxSplit = (stmts) => {
    for (const s of stmts || []) {
      if ((s.op === "demux" || s.op === "match_demux") && typeof (s._sid ?? s._prodSid) === "number") {
        const sid = s._sid ?? s._prodSid;
        const sn = schemaNodes[sid];
        if (sn.kind === "product" && sn.reprClass !== "IMM" && sn.edges.length > 1) {
          for (let i = 0; i < sn.edges.length - 1; i++) {
            if (schemaNodes[sn.edges[i].target].fixedBits < 0) {
              sn.needsSplit = true;
              break;
            }
          }
        }
      } else if (s.op === "switch") {
        for (const a of s.arms) markDemuxSplit(a.body);
        if (s.defaultBody) markDemuxSplit(s.defaultBody);
      } else if (s.op === "spec") {
        for (const b of s.branches) markDemuxSplit(b.body);
      }
    }
  };

  for (const p of procs) {
    p.body = topoSortBlock(p.body, new Set(p.inputs.map((x) => x.name)), p.name);
    if (optimize) {
      const portSet = new Set([...p.inputs.map((x) => x.name), ...p.outputs.map((x) => x.name)]);
      const occ = countProcChanOccurrences(p.body);
      for (const pt of portSet) occ.set(pt, (occ.get(pt) || 0) + 2);
      p.body = optimizeBlockPeepholes(p.body, portSet, occ, chanSchemasMap.get(p.name), schemaNodes);
    }
    markDemuxSplit(p.body);
  }

  const modeByProc = classifyProcs(procs, chanSchemasMap, schemaNodes);

  const plannedProcs = procs.map((p, idx) => {
    const cs = chanSchemasMap.get(p.name);
    const mode = modeByProc.get(p.name);
    const outSet = new Set(p.outputs.map((x) => x.name));
    const liveAtEntry = annotatePerceusBlock(p.body, outSet, mode === "SELF_TMC");
    const entryDrops = [];
    const seenIn = new Set();
    for (const inp of p.inputs) {
      if (seenIn.has(inp.name)) continue;
      seenIn.add(inp.name);
      if (!liveAtEntry.has(inp.name)) entryDrops.push(inp.name);
    }

    return {
      id: idx,
      name: p.name,
      cName: `uvm_proc_${idx}_${sanitizeCIdent(p.name).slice(0, 28)}`,
      mode,
      inputs: p.inputs,
      outputs: p.outputs,
      body: p.body,
      chanSchemas: cs,
      entryDrops
    };
  });

  return {
    entryName,
    procs: plannedProcs,
    procByName: new Map(plannedProcs.map((p) => [p.name, p]))
  };
}
