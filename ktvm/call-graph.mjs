/**
 * Call graph of the procs of a kTVM module.
 */

import { childBodies, walkStmts } from "./ast.mjs";

/** Map from the name of each proc to the names it spawns. */
export function callGraph(procs) {
  return new Map((procs || []).map((p) => {
    const targets = new Set();
    walkStmts(p.body, (s) => {
      if (s.op === "spawn") targets.add(s.target);
    });
    return [p.name, targets];
  }));
}

/** `names` and everything they call, directly or not. */
export function reachableFrom(calls, names) {
  const seen = new Set(names);
  for (const name of seen) {
    for (const callee of calls.get(name) || []) seen.add(callee);
  }
  return seen;
}

/** Whether `name` is a proc that cannot call itself again, not even through others. */
export function isNonCyclicProc(calls, name) {
  return calls.has(name) && !reachableFrom(calls, calls.get(name)).has(name);
}

/** Names of the procs that `follow` accepts, callees before callers. */
export function calleesFirst(calls, follow = () => true) {
  const visited = new Set();
  const order = [];
  const visit = (name) => {
    if (visited.has(name) || !calls.has(name) || !follow(name)) return;
    visited.add(name);
    for (const callee of calls.get(name)) visit(callee);
    order.push(name);
  };
  for (const name of calls.keys()) visit(name);
  return order;
}

/** Names of the procs from which no recursion and no unknown target can be reached. */
export function acyclicProcs(calls) {
  const acyclic = new Set();
  for (const name of calleesFirst(calls)) {
    if ([...calls.get(name)].every((callee) => acyclic.has(callee))) acyclic.add(name);
  }
  return acyclic;
}

/** Largest number of spawns of `target` on one execution path through `stmts`. */
export function maxCallsPerPath(stmts, target) {
  return (stmts || []).reduce((sum, s) => {
    if (s.op === "spawn" && s.target === target) return sum + 1;
    return sum + Math.max(0, ...childBodies(s).map((body) => maxCallsPerPath(body, target)));
  }, 0);
}
