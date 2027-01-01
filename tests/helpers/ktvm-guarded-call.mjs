import assert from "node:assert/strict";
import { Value } from "../../Value.mjs";
import { encodeToWire } from "../../codecs/runtime/prefix-codec.mjs";

// Each call consumes one a. At b the match fails locally and the second
// arm must receive the entire b value, including its payload.
const header = `
  ktvm 0.1 mono entry @p;
  schema $tree = union { a: $tree, b: $bit };
  schema $bit = union { 0: unit, 1: unit };
`;

const withFallback = header + `
  proc @p(%in: $tree) -> (%out: $tree) {
    spec (%in) -> (%out) {
      branch 0: {
        chan %tail: $tree;
        match /a %in -> %tail;
        spawn @q(%tail) -> (%out);
      }
      branch 1: { splice %in -> %out; }
    }
  }

  proc @q(%in: $tree) -> (%out: $tree) {
    spec (%in) -> (%out) {
      branch 0: {
        chan %tail: $tree;
        match /a %in -> %tail;
        spawn @p(%tail) -> (%out);
      }
      branch 1: { splice %in -> %out; }
    }
  }
`;

// With no fallback, failure of /a must propagate before another call.
const withoutFallback = header + `
  proc @p(%in: $tree) -> (%out: $tree) {
    chan %tail: $tree;
    match /a %in -> %tail;
    spawn @p(%tail) -> (%out);
  }
`;

export const guardedCalls = [
  { source: withFallback, status: "OK" },
  { source: withoutFallback, status: "FAILED" }
];

export function checkGuardedCall(run, status, { native = false } = {}) {
  const layout = [
    ["closed-union", [["a", 0], ["b", 1]]],
    ["closed-union", [["0", 2], ["1", 2]]],
    ["closed-product", []]
  ];
  for (const depth of [0, 1, 2, 31, 64]) {
    const end = Value.variant("b", Value.variant(String(depth % 2), Value.product({})));
    let input = end;
    for (let i = 0; i < depth; i++) input = Value.variant("a", input);
    const wire = encodeToWire(input, layout);
    const result = run(wire, { quota: { maxSteps: 10000 } });
    assert.equal(result.status, status, `depth ${depth}`);
    if (status === "OK") {
      assert.deepEqual(Buffer.from(result.wire), encodeToWire(end, layout), `depth ${depth}`);
    } else if (depth === 31) {
      // One spawn and one match per tag. JS and Wasm also charge the entry step.
      const limit = native ? 64 : 65;
      const limited = maxSteps => run(wire, { quota: { maxSteps } });
      if (native) {
        const below = limited(limit - 1);
        assert.equal(below.status, "ERROR");
        assert.equal(below.errorCode, -2);
      } else {
        assert.throws(() => limited(limit - 1), error => error.quotaKind === "maxSteps");
      }
      assert.equal(limited(limit).status, "FAILED");
    }
  }
}
