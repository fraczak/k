// Executable laws for the proposed boundary. The default driver models the
// observable decisions only. A binder can supply its own driver for these cases.
import assert from "node:assert/strict";
import * as functions from "../../foreign/examples/functions.mjs";
import { createUVMLiveSession } from "../../uvm/live-session.mjs";

export const failed = Symbol("ordinary K failure");
export const declined = Symbol("provider declined before accepting");

function model(binding, available, body) {
  const definition = binding.relation.define;
  const { provider } = binding;
  const invoke = available.get(provider.entry);
  if (!invoke) {
    if (!definition) return body;
    throw new Error(binding.when === "static" ? "LINK" : "LOAD");
  }
  return input => {
    const result = invoke(input, provider);
    if (result === declined && !definition) return body(input);
    if (result === declined || result === undefined || (definition && result === failed)) {
      throw new Error("PROVIDER");
    }
    return result;
  };
}

const choice = (result, alternative) => result === failed ? alternative() : result;
const never = () => assert.fail("Unexpected K fallback or choice arm");

export function checkSemantics(bindings, bind = model) {
  for (const when of ["static", "runtime"]) {
    for (const carrier of ["wire", "live"]) {
      const first = structuredClone(bindings["first-" + when]);
      first.provider.carrier = carrier;
      const available = new Map();
      assert.throws(() => bind(first, available, never), { message: when === "static" ? "LINK" : "LOAD" });
      available.set("first", functions.first);
      const lookup = bind(first, available, never);
      available.clear(); // Replacing the inventory must not change this instance.
      assert.deepEqual(lookup([7, 2]), { ok: 7 });
      // Both tags are ordinary values. Only a subsequent K match can fail.
      assert.deepEqual(choice(lookup([]), never), { unsuccessful: {} });
      for (const fault of ["MALFORMED", "DEVICE", "INVALID_HANDLE"]) {
        const bad = bind(first, new Map([["first", () => { throw new Error(fault); }]]), never);
        assert.throws(() => choice(bad([7]), never), { message: fault });
      }
      for (const signal of [declined, failed, undefined]) {
        const bad = bind(first, new Map([["first", () => signal]]), never);
        assert.throws(() => choice(bad([]), never), { message: "PROVIDER" });
      }
    }

    // A decline goes directly to the K body, even with other host entries.
    const mul = { ...bindings["mul-static"], when };
    const { entry } = mul.provider;
    const trace = [];
    const hit = { result: 8, flags: "none" };
    const multiply = bind(mul, new Map([[entry, () => hit]]), never);
    assert.deepEqual(multiply([2, 4]), hit);
    const pair = [8, 3];
    const miss = bind(mul, new Map([[entry, () => declined], ["second", never]]), input => {
      trace.push("K");
      assert.equal(input, pair);
      return { result: 24, flags: "none" };
    });
    assert.deepEqual(miss(pair), { result: 24, flags: "none" });
    assert.deepEqual(trace, ["K"]);
    // Abstract status injection to test routing, independent of the numeric guard.
    const acceptedFailure = bind(mul, new Map([[entry, () => failed], ["second", never]]), never);
    assert.equal(choice(acceptedFailure(pair), () => "next"), "next");
    const broken = bind(mul, new Map([[entry, () => { throw new Error("FAULT"); }], ["second", never]]), never);
    assert.throws(() => choice(broken(pair), never), { message: "FAULT" });
  }

  // P7. Distinct resources, fresh result ownership and no pixel access.
  const left = bindings["left-runtime"];
  const session = createUVMLiveSession();
  const type = left.relation.substitute.signature.output.resource;
  const makeImage = () => ({ get pixels() { assert.fail("Unexpected readback"); } });
  const input = { left: session.adopt(type, makeImage()), right: session.adopt(type, makeImage()) };
  for (const outcome of ["absent", "decline", "accept"]) {
    let calls = 0;
    let fallbacks = 0;
    const providers = new Map();
    if (outcome !== "absent") providers.set("left", pair => {
      calls++;
      if (outcome === "decline") return declined;
      return session.retain(functions.left(pair), type);
    });
    const project = bind(left, providers, pair => {
      fallbacks++;
      return session.retain(pair.left, type);
    });
    const result = project(input);
    assert.notEqual(result, input.left);
    assert.equal(session.borrow(result, type), session.borrow(input.left, type));
    session.release(result);
    assert.notEqual(session.borrow(input.left, type), session.borrow(input.right, type));
    assert.deepEqual([calls, fallbacks], [Number(outcome !== "absent"), Number(outcome !== "accept")]);
  }
  session.release(input.left);
  session.release(input.right);

  // Two contexts for the same relation. An allocating provider and a destructive
  // provider must agree even with overlapping views and a surviving observer.
  const add = bindings["add-runtime"];
  const original = new Int32Array([1, 2, 3]);
  const views = { dst: original.subarray(1), src: original.subarray(0, 2) };
  const allocating = bind(bindings["add-allocating"], new Map([["add", functions.add]]), never);
  const destructive = bind(add, new Map([["addInPlace", (args, provider) => {
    assert.deepEqual(provider.writes, [[{ field: "dst" }]]);
    return functions.addInPlace({ ...args, dst: args.dst.slice() });
  }], ["add", never]]), never);
  for (const run of [destructive, allocating]) {
    const unequal = { ...views, src: original.subarray(0, 1) };
    assert.deepEqual(choice(run(unequal), never), { unsuccessful: {} });
    assert.deepEqual([...original], [1, 2, 3]);
    for (const order of [["sum", "sibling"], ["sibling", "sum"]]) {
      const product = {};
      for (const arm of order) product[arm] = arm === "sum" ? [...run(views).ok] : [...views.dst];
      assert.deepEqual(product, { sum: [3, 5], sibling: [2, 3] });
    }
    const laterFailure = () => { run(views); return failed; };
    assert.deepEqual(choice(laterFailure(), () => [...views.dst]), [2, 3]);
    assert.deepEqual([...original], [1, 2, 3]);
  }
  // Check the routine's no-write promise even without the isolating adapter.
  assert.deepEqual(functions.addInPlace({ dst: original, src: views.src }), { unsuccessful: {} });
  assert.deepEqual([...original], [1, 2, 3]);
}
