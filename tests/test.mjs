import assert from "node:assert/strict";
import k from "../index.mjs";
import { Value } from "../Value.mjs";
import { compileObject, objectToConvergedFunction } from "../object.mjs";
import { valueToK } from "../codecs/runtime/show-value.mjs";

for (const [data, source] of [
  [{ unit: {} }, "()"],
  [{ name: { ala: {} }, age: { twentythree: {} } }, "{.name name, .age age}"],
  [{ year: { twothousandtwo: {} }, age: { nineteen: {} } }, "{.year year, .age age}"],
  [{ test: { parseunit: {} } }, "()"]
]) {
  assert.equal(valueToK(k.run(source, data)), valueToK(k.fromObject(data)), source);
}

const list = k.compile(`
  true = {} |true;
  false = {} |false;
  list? = ?< {} nil, {X car, Y cdr} cons > = Y;
  nil = {}|nil list?;
  nil? = list? /nil nil;
  car = list? /cons .car;
  list? { <nil? true, false> nil_test, <car, {}|none> car }
`);
for (const [data, isNil, head] of [
  [{ None: {} }, "false", "none"],
  [{ nil: {} }, "true", "none"],
  [{ cons: { car: { unit: {} }, cdr: { cons: { car: { unit: {} }, cdr: { nil: {} } } } } }, "false", "unit"],
  [{ cons: { car: { on: {} }, cdr: { cons: { car: { off: {} }, cdr: { nil: {} } } } } }, "false", "on"]
]) {
  const { product } = list(k.fromObject(data));
  assert.equal(product.nil_test.tag, isNil);
  assert.equal(product.car.tag, head);
}
assert.equal(k.compile("{} |ok")(k.fromObject({})).tag, "ok");

// Deep tail recursion (including mutual recursion and trailing boundary filters)
// runs in constant JS stack depth in run_converged, while non-final union arms
// still backtrack on failure.
{
  const deepFn = objectToConvergedFunction(compileObject(`
    chain[] = < {} end, C step > = C;
    even = ?chain[] < /end {} |end, /step odd > ?chain[];
    odd  = ?chain[] < /end {} |end, /step even > ?chain[];
    even
  `));
  let deepChain = Value.variant("end", Value.product({}));
  for (let i = 0; i < 25000; i++) {
    deepChain = Value.variant("step", deepChain);
  }
  assert.equal(deepFn(deepChain).tag, "end");

  const backtrackFn = objectToConvergedFunction(compileObject(`
    t[] = < {} a, T b > = T;
    f = ?t[] < /b f, /b {} |a > ?t[];
    f
  `));
  const oneB = Value.variant("b", Value.variant("a", Value.product({})));
  const twoB = Value.variant("b", oneB);
  assert.equal(backtrackFn(oneB).tag, "a");
  assert.equal(backtrackFn(twoB).tag, "a");
}

console.log("runtime API: ok");
