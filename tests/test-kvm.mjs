import assert from "node:assert";
import k from "../index.mjs";
import { lowerKIRRelationToKVM, executeKVM } from "../kvm.mjs";
import codes from "../codes.mjs";
import { fromObject } from "../Value.mjs";
import run, { run_converged } from "../run.mjs";
import { compileObjectBuffer, decodeObject } from "../object.mjs";
import { objectToKIRP } from "../kir.mjs";

function runKVM(script, data, options = {}) {
  const object = decodeObject(compileObjectBuffer(script, {
    convergence: { strategy: "auto" }
  }));
  const kir = objectToKIRP(object);
  const mainRel = kir.rels[kir.main];
  const kvmFunc = lowerKIRRelationToKVM(mainRel, kir.main, { codes: kir.codes });
  const context = {
    rels: kir.rels,
    codes: kir.codes,
    findCode: (hash) => kir.codes[hash] || codes.find(hash),
    options
  };
  return executeKVM(kvmFunc, fromObject(data), context);
}

function toJSON(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

console.log("==> Starting kVM Tests");

// Test 1: Identity
{
  const result = runKVM("()", { unit: {} });
  assert.deepEqual(toJSON(result), "unit");
  console.log("Test 1 (Identity): Passed");
}

// Test 2: Product field projection
{
  const result = runKVM(".name", { name: { ala: {} }, age: { twentythree: {} } });
  assert.deepEqual(toJSON(result), "ala");
  console.log("Test 2 (Field projection): Passed");
}

// Product labels may match JavaScript prototype properties.
{
  const data = JSON.parse('{"__proto__":{},"constructor":{},"hasOwnProperty":{},"other":{}}');
  const source = '{ {} "__proto__", {} constructor, {} hasOwnProperty, {} other }';
  assert.deepEqual(toJSON(k.parseValue(source)), data);
  assert.deepEqual(toJSON(k.run(source, {})), data);
  assert.deepEqual(toJSON(k.run(`?${source} ."__proto__"`, data)), {});
  assert.equal(k.run('."__proto__"', {}), undefined);
  assert.deepEqual(toJSON(runKVM(source, {})), data);
  assert.deepEqual(toJSON(runKVM(`?${source} ."__proto__"`, data)), {});
  assert.equal(runKVM('."__proto__"', {}), undefined);
}

// Test 3: Variant projections and lifting
{
  const result = runKVM("/tag |tag", { tag: { payload: {} } });
  assert.deepEqual(toJSON(result), { tag: "payload" });
  console.log("Test 3 (Variant projection & construction): Passed");
}

// Test 4: Composition
{
  const result = runKVM("(.x .y)", { x: { y: { ok: {}, dummy: {} }, dummy: {} }, dummy: {} });
  assert.deepEqual(toJSON(result), { ok: {}, dummy: {} });
  console.log("Test 4 (Composition): Passed");
}

// Test 5: Union (Speculative choice)
{
  const result1 = runKVM("< /x, /y >", { x: { val: {} } });
  assert.deepEqual(toJSON(result1), "val");

  const result2 = runKVM("< /x, /y >", { y: { val: {} } });
  assert.deepEqual(toJSON(result2), "val");

  const result3 = runKVM("< /x, /y >", { z: { val: {} } });
  assert.equal(result3, undefined);
  console.log("Test 5 (Union / Choice): Passed");
}

// Test 6: Parallel Product
{
  const result = runKVM("{ .x fieldA, .y fieldB }", { x: { valA: {} }, y: { valB: {} } });
  assert.deepEqual(toJSON(result), {
    fieldA: "valA",
    fieldB: "valB"
  });
  console.log("Test 6 (Product): Passed");
}

// Test 7: Filters & Types
{
  const script = `
    ?< {} true, {} false >
  `;
  const result1 = runKVM(script, { true: {} });
  assert.deepEqual(toJSON(result1), "true");

  const result2 = runKVM(script, { unknown_tag: {} });
  assert.deepEqual(toJSON(result2), "unknown_tag");
  console.log("Test 7 (Filters & Type Guards): Passed");
}

// Test 8: Recursive List traversal (Cons/Nil)
{
  const script = `
    true = {} | true;
    false = {} | false;
    
    list? = ?< {} nil, {X car, Y cdr} cons > = Y;
    nil = {}|nil list?;
    nil? = list? /nil nil;
    car = list? /cons .car;
    list? { 
      < nil? true, false > nil_test,
      < car, {}|none >  car 
    }
  `;

  // Test Nil list
  const res1 = runKVM(script, { nil: {} });
  assert.deepEqual(toJSON(res1), { nil_test: "true", car: "none" });

  // Test Cons list
  const res2 = runKVM(script, {
    cons: {
      car: { unit: {} },
      cdr: { nil: {} }
    }
  });
  assert.deepEqual(toJSON(res2), { nil_test: "false", car: "unit" });
  console.log("Test 8 (Recursive lists): Passed");
}

// Test 9: Comparing KVM execution vs Native JS run (Envelope-aware and Envelope-free)
{
  const script = `
    0 = {} | 0;
    inc = | +1;
    dec = / +1;
    add = ?{ < {} 0, N +1 > = N x, ... } = X <
      { . x dec x, . y inc y } ?X add,
      . y
    >;
  `;

  const inputData = {
    x: { "+1": { "+1": { "0": {} } } }, // 2
    y: { "+1": { "0": {} } }            // 1
  };

  // Run in native JS envelope-aware mode
  const nativeAware = k.run(script + " add", inputData);
  // Run in native JS envelope-free mode
  const defs = k.annotate(script + " add", {
    convergence: { strategy: "auto" }
  });
  run.defs = defs;
  run_converged.defs = defs;
  const nativeFree = run_converged(codes.find, defs.rels.__main__.def, fromObject(inputData), defs.rels.__main__.typePatternGraph);

  // Run in kVM envelope-aware mode
  const kvmAware = runKVM(script + " add", inputData, { envelopeFree: false });
  // Run in kVM envelope-free mode
  const kvmFree = runKVM(script + " add", inputData, { envelopeFree: true });

  assert.deepEqual(toJSON(kvmAware), toJSON(nativeAware));
  assert.deepEqual(toJSON(kvmFree), toJSON(nativeFree));
  
  // Verify that the output is 3 (i.e. +1(+1(+1(0))))
  assert.deepEqual(toJSON(kvmAware), { "+1": { "+1": { "+1": "0" } } });
  console.log("Test 9 (KVM vs JS run equivalence & Peano addition): Passed");
}

// Test 10: Intrinsic handling is explicit, not based on identifier spelling
{
  const result = runKVM("_user = .a; _user", { a: {}, b: {} });
  assert.deepEqual(toJSON(result), {});
  assert.throws(
    () => runKVM("_log!", { unit: {} }),
    /kVM interpreter: unsupported intrinsic '_log!'/
  );
  console.log("Test 10 (Explicit intrinsics): Passed");
}

console.log("==> All kVM Tests Passed!");
