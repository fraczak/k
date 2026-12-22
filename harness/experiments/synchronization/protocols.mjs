// Finite model for foreign/protocols.tex. No binder, threads or real effects.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import k from "../../../index.mjs";
import { parseValue } from "../../../valueIO.mjs";
import { Value } from "../../../Value.mjs";
import { compileLibrary, loadLibrary } from "../../../object.mjs";
import { relationPatternPropertyList } from "../../../kir.mjs";
import { compileObjectToKTVM, executeKTVM } from "../../../ktvm/index.mjs";

const paper = readFileSync(new URL("../../../foreign/protocols.tex", import.meta.url), "utf8");
// Check the actual two-row K value printed in the paper. Brackets denote
// an indexed product in K. The rule interpreter below is experimental.
const literal = paper.match(/\\begin\{verbatim\}\s*(\{\s*initial:[\s\S]*?)\\end\{verbatim\}/);
assert.ok(literal, "missing gate table in protocols.tex");
const gate = k.run(`
  state[] = < {} empty, {} full, {} poisoned >;
  action[] = < {} signal, {} wait >;
  rule[] = {state[] from, action[] on,
            {state[] applied, state[] unchanged, state[] unknown} after};
  ?{state[] initial, {rule[] 0, rule[] 1} rules}
`, parseValue(literal[1])).product;
assert.equal(gate.initial.tag, "empty");
const rules = Object.values(gate.rules.product).map(row => row.product);
const busyState = { signal: "signaling", wait: "waiting" };
const disposition = { ok: "applied", unsuccessful: "unchanged", cancel: "unchanged", fault: "unknown" };
function interpret(state, event) {
  const starts = rules.filter(r => r.from.tag === state && r.on.tag === event);
  assert.ok(starts.length <= 1, "ambiguous gate rule");
  if (starts.length) return busyState[event];
  const retained = rules.find(r => busyState[r.on.tag] === state);
  return retained?.after.product[disposition[event]]?.tag;
}

const source = readFileSync(new URL("semaphore.k", import.meta.url), "utf8");
const reference = k.compile(source + "\nstep");
const library = loadLibrary(compileLibrary(source));
const name = library.relAlias.step;
for (const [alias, canonical] of [
  ["request[]", library.patternAlias.request],
  ["state[]", library.patternAlias.state],
  ["step", name]
]) {
  assert.ok(paper.split("\n").some(line => line.startsWith(alias) && line.includes(canonical)),
    "check the canonical reference in the paper for " + alias);
}
const pattern = relationPatternPropertyList(library.rels[name], 0);
const compiled = compileObjectToKTVM(library, name, pattern);
const tag = label => Value.variant(label, Value.product({}));
const input = (state, event) => Value.product({ state: tag(state), event: tag(event) });

// Check every pair, including disabled starts and ill-timed settlements.
const table = {
  empty: { signal: "signaling" },
  full: { wait: "waiting" },
  signaling: { ok: "full", unsuccessful: "empty", cancel: "empty", fault: "poisoned" },
  waiting: { ok: "empty", unsuccessful: "full", cancel: "full", fault: "poisoned" },
  poisoned: {}
};
const outcomes = ["ok", "unsuccessful", "cancel", "fault"];
for (const [state, row] of Object.entries(table)) {
  for (const event of ["signal", "wait", ...outcomes]) {
    const arg = input(state, event);
    const result = executeKTVM(compiled.module, [arg], { entry: compiled.entry, validate: false });
    assert.equal(result.status, row[event] ? "OK" : "FAILED");
    assert.equal(result.value?.tag, row[event]);
    assert.equal(reference(arg)?.tag, row[event]);
    assert.equal(interpret(state, event), row[event]);
    for (const output of result.outputDeques || []) output.release();
  }
}
console.log("Paper table, K and kTVM agree with all 30 entries of", name);

// Page 1. Explore starts and successful settlements, including allocation.
// Fork is a pure step. Each child receives the very same reference.
function gateRuns(text, fresh) {
  assert.ok(paper.includes(text.replaceAll("{", "\\{").replaceAll("}", "\\}")));
  const parts = e => e.op === "comp" ? e.comp : [e];
  const leaves = { complete: 0, deadlocked: 0 };
  function visit(jobs, world) {
    if (!jobs.length) {
      leaves.complete++;
      return;
    }
    let moved = false;
    for (const [i, { code, arg, running }] of jobs.entries()) {
      const [op, ...tail] = code;
      if (op.op === "product") {
        assert.equal(jobs.length, 1);
        assert.equal(tail.length, 0);
        return visit(op.product.map(field => ({ code: parts(field.exp), arg })), world);
      }
      assert.equal(op.op, "ref");
      const next = new Map(world);
      let result;
      if (op.ref === "newGate") {
        if (running) {
          result = fresh(world.size);
          assert.ok(!world.has(result), "creation reused a location");
          next.set(result, gate.initial.tag);
        }
      } else {
        assert.ok(op.ref === "signal" || op.ref === "wait");
        assert.ok(world.has(arg), "gate reference out of scope");
        const state = reference(input(world.get(arg), running ? "ok" : op.ref));
        if (!state) {
          assert.ok(!running, "refused settlement");
          continue;
        }
        next.set(arg, state.tag);
      }
      moved = true;
      const rest = jobs.slice();
      if (!running) rest[i] = { code, arg, running: true };
      else if (tail.length) rest[i] = { code: tail, arg: result };
      else rest.splice(i, 1);
      visit(rest, next);
    }
    if (!moved) leaves.deadlocked++;
  }
  visit([{ code: parts(k.parse(text).exp) }], new Map());
  return leaves;
}

const shared = "newGate { signal left, wait right }";
const separate = "{ newGate signal left, newGate wait right }";
for (const names of [["a", "b"], ["b", "a"]]) {
  assert.deepEqual(gateRuns(shared, i => names[i]), { complete: 1, deadlocked: 0 });
  assert.deepEqual(gateRuns(separate, i => names[i]), { complete: 0, deadlocked: 15 });
}
assert.throws(() => gateRuns(separate, () => "a"), /reused a location/);
console.log("One creation completes. Two creations deadlock in all 15 orders, under either naming.");

// Each route pairs an instance key with a local operation. A call ID is fresh
// for the whole run. This particular protocol takes one request per instance.
const routes = {
  signalA: [["A", "signal"]], waitA: [["A", "wait"]],
  signalB: [["B", "signal"]], waitB: [["B", "wait"]],
  aliasA: [["A", "signal"]], both: [["A", "signal"], ["B", "wait"]],
  twice: [["A", "signal"], ["A", "signal"]]
};
const initial = { states: { A: "empty", B: "empty" }, live: new Map(), used: new Set() };
const start = (id, op) => ({ id, op });
const settle = (id, outcome = "ok") => ({ id, outcome });

function transition({ states, live, used }, { id, op, outcome }) {
  const entering = op !== undefined;
  assert.equal(live.has(id), !entering, "unmatched call");
  if (entering) assert.ok(!used.has(id), "reused call ID");
  const route = entering ? routes[op] : live.get(id);
  // Two roles for one semaphore would exceed its capacity in this model.
  if (new Set(route.map(([key]) => key)).size !== route.length) return;
  const next = { ...states };
  for (const [key, action] of route) {
    const result = reference(input(states[key], entering ? action : outcome));
    if (!result) {
      assert.ok(entering, "protocol refused a matching settlement");
      return; // No tentative update becomes visible.
    }
    next[key] = result.tag;
  }
  const pending = new Map(live);
  if (entering) pending.set(id, route);
  else pending.delete(id);
  return { states: next, live: pending, used: new Set(used).add(id) };
}

// Parse two unit-valued branches, each with two successful, whole-value calls.
function branches(text) {
  const fields = k.parse(text).exp.product;
  assert.equal(fields.length, 2);
  return fields.map(({ label, exp }) => {
    assert.equal(exp.comp.length, 2);
    return exp.comp.flatMap(({ ref }, i) => {
      assert.ok(routes[ref]);
      return [start(label + i, ref), settle(label + i)];
    });
  });
}

// Enumerate only reachable prefixes. A maximal unfinished prefix is a deadlock
// here because this experiment always offers every outstanding completion.
function explore(config, [xs, ys], path, leaves) {
  if (!xs.length && !ys.length) {
    assert.equal(config.live.size, 0);
    leaves.done.add(path);
    return { goal: true };
  }
  const starts = [], completions = [];
  for (const [event, rest, side] of [
    [xs[0], [xs.slice(1), ys], "L"],
    [ys[0], [xs, ys.slice(1)], "R"]
  ]) {
    if (!event) continue;
    const next = transition(config, event);
    if (next) {
      const moves = event.op ? starts : completions;
      moves.push(explore(next, rest, path + side, leaves));
    }
  }
  if (!starts.length && !completions.length) leaves.stuck.add(path);
  // Any completion can race a requested start. Waiting is also legal if a
  // provider owes a response, assumed to arrive eventually in this example.
  const commands = starts.map(child => [child, ...completions]);
  if (completions.length) commands.push(completions);
  return { goal: false, commands };
}

function win(node, budget) {
  return node.goal || (budget > 0 && node.commands.some(outcomes =>
    outcomes.length > 0 && outcomes.every(child => win(child, budget - 1))));
}

// Independently filter all 8-choose-4 base words by local projections, using
// the table, with no access to the other instance's state or the scheduler.
function accepted([xs, ys]) {
  const complete = new Set();
  const calls = new Map([...xs, ...ys].filter(e => e.op).map(e => [e.id, e.op]));
  for (let mask = 0; mask < 256; mask++) {
    const path = mask.toString(2).padStart(8, "0").replaceAll("0", "L").replaceAll("1", "R");
    if (path.split("L").length !== 5) continue;
    let x = 0, y = 0;
    const word = Array.from(path, s => s === "L" ? xs[x++] : ys[y++]);
    if (["A", "B"].every(key => {
      let state = "empty";
      for (const e of word) {
        for (const [instance, action] of routes[calls.get(e.id)]) {
          if (key !== instance) continue;
          state = table[state][e.outcome ?? action];
          if (!state) return false;
        }
      }
      return true;
    })) complete.add(path);
  }
  return complete;
}

for (const [text, done, stuck] of [
  ["{ signalA waitB left, signalB waitA right }", 36, 0],
  ["{ signalA waitB left, waitA signalB right }", 1, 0],
  ["{ waitB signalA left, waitA signalB right }", 0, 1],
  ["{ signalA waitA left, waitA signalA right }", 1, 1]
]) {
  const jobs = branches(text);
  const leaves = { done: new Set(), stuck: new Set() };
  const root = explore(initial, jobs, "", leaves);
  assert.deepEqual(leaves.done, accepted(jobs));
  assert.equal(leaves.done.size, done);
  assert.equal(leaves.stuck.size, stuck);
  assert.equal(win(root, 7), false);
  assert.equal(win(root, 8), done > 0);
  console.log(text, done, "complete,", stuck, "deadlocked, winning strategy:", win(root, 8));
}

// One command can finish well or badly. A scheduler cannot choose its result.
const success = { goal: true }, loss = { goal: false, commands: [] };
assert.equal(win({ goal: false, commands: [[], [success, loss]] }, 1), false);
assert.equal(win({ goal: false, commands: [[success], [loss]] }, 1), true);

// This tiny sequential fragment tests only the control effects of choice.
// The argument is unit. Even after ordinary failure protocol state persists.
function evaluate(text, outcomesByName) {
  let config = initial;
  const calls = [];
  function visit(exp) {
    if (exp.op === "identity") return "ok";
    if (exp.op === "ref") {
      const id = calls.length;
      const running = transition(config, start(id, exp.ref));
      if (!running) return "blocked";
      calls.push(exp.ref);
      const result = outcomesByName[exp.ref] ?? "ok";
      config = transition(running, settle(id, result));
      return result;
    }
    assert.ok(["comp", "union"].includes(exp.op));
    const proceed = exp.op === "union" ? "failed" : "ok";
    for (const part of exp[exp.op]) {
      const result = visit(part);
      if (result !== proceed) return result;
    }
    return proceed;
  }
  return [visit(k.parse(text).exp), calls, config.states.A];
}
assert.deepEqual(evaluate("< waitA, signalA >", {}), ["blocked", [], "empty"]);
assert.deepEqual(evaluate("< signalA <>, waitA >", {}), ["ok", ["signalA", "waitA"], "empty"]);
// Failure in K before a call leaves the gate available to the next arm.
assert.deepEqual(evaluate("< <>, signalA >", {}), ["ok", ["signalA"], "full"]);
assert.deepEqual(evaluate("< signalA, () >", { signalA: "fault" }), ["fault", ["signalA"], "poisoned"]);

// A joint start cannot reserve A while waiting for B. Aliases share the
// reservation. A suspended call remains live until safely settled.
assert.equal(transition(initial, start(0, "twice")), undefined);
assert.equal(transition(initial, start(0, "both")), undefined);
const busy = transition(initial, start(1, "signalA"));
const unchanged = transition(busy, settle(1, "unsuccessful"));
assert.deepEqual(unchanged.states, initial.states);
assert.equal(unchanged.live.size, 0);
assert.equal(transition(busy, start(2, "aliasA")), undefined);
assert.throws(() => transition(busy, settle(2)), /unmatched/);
const released = transition(busy, settle(1, "cancel"));
assert.throws(() => transition(released, settle(1)), /unmatched/);
assert.throws(() => transition(released, start(1, "aliasA")), /reused/);
assert.ok(transition(released, start(3, "aliasA")));
const fullB = transition(transition(initial, start(4, "signalB")), settle(4));
const joint = transition(fullB, start(5, "both"));
assert.deepEqual(joint.states, { A: "signaling", B: "waiting" });
for (const outcome of outcomes) assert.equal(transition(joint, settle(5, outcome)).live.size, 0);
console.log("Choice, atomic admission, aliasing and settlement checks passed.");
