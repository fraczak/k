import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { compileObjectBuffer, decodeObject } from "../../object.mjs";
import { Value, decodeWire, encodeToWire } from "../../backend-api.mjs";
import { compileObjectToLLVM } from "../llvm/src/llvm.mjs";
import { compileLLVMToExecutable, compileObjectToExecutable } from "../llvm/src/executable.mjs";
import { compileWasmArtifactFromObject, instantiateWasmArtifact } from "../wasm/src/wasm.mjs";

const source = `
append = ?{ X x, L list} <
     { .list /nil _if, {.x car, {}|nil cdr}|cons then} .then,
     {.list/cons.car car, {.x x, .list/cons.cdr ?L list} append cdr}|cons,
     {.x car, {}|nil cdr}|cons
  > ?L;
reverse = ?L < {/cons.car x, /cons.cdr ?L reverse list} append, () >;
reverse`;
const schema = [
  ["closed-union", [["cons", 1], ["nil", 3]]],
  ["closed-product", [["car", 2], ["cdr", 0]]],
  ["closed-union", [["a", 2], ["b", 2], ["end", 3]]],
  ["closed-product", []]
];
const unit = Value.product({});
const nil = Value.variant("nil", unit);
const list = xs => xs.reduceRight((cdr, car) => Value.variant("cons", Value.product({ car, cdr })), nil);
const elements = Array.from({ length: 24 }, (_, i) => {
  let x = Value.variant("end", unit);
  for (let j = 0; j < 64 + i; j++) x = Value.variant((i >> (j % 5)) & 1 ? "a" : "b", x);
  return x;
});
const input = list(elements);
const expected = encodeToWire(list(elements.toReversed()), schema);
const wire = encodeToWire(input, schema);
const object = decodeObject(compileObjectBuffer(source));
const truncated = wire.subarray(0, wire.length - 1);

function packet(bytes) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

if (process.argv[2] === "llvm") {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "k-mixed-"));
  try {
    const exe = path.join(directory, "reverse");
    compileObjectToExecutable(object, exe, { inputPattern: schema });
    const eager = spawnSync(exe, [], { input: wire });
    assert.equal(eager.status, 0, eager.stderr.toString());
    assert.deepEqual(eager.stdout, expected);
    compileObjectToExecutable(object, exe, { inputPattern: schema, vm: "mixedVM" });
    const frames = Buffer.concat([packet(wire), packet(encodeToWire(nil, schema)), packet(wire)]);
    const server = spawnSync(exe, ["--server"], { input: frames });
    assert.equal(server.status, 0, server.stderr.toString());
    assert.deepEqual(server.stdout, Buffer.concat([packet(expected), packet(encodeToWire(nil, schema)), packet(expected)]));
    assert.notEqual(spawnSync(exe, [], { input: truncated }).status, 0);
    assert.notEqual(spawnSync(exe, [], { input: Buffer.concat([wire, Buffer.from([1])]) }).status, 0);

    const { llvm } = compileObjectToLLVM(object, { inputPattern: schema, vm: "mixedVM" });
    assert.match(llvm, /call ptr @k_value_outer/);
    const constructed = compileObjectToLLVM(object, { inputPattern: schema }).llvm;
    assert.doesNotMatch(constructed, /@k_value_outer/);
    const driver = fs.readFileSync(new URL("../mixedvm/llvm/tests/mixed-values-driver.c", import.meta.url), "utf8");
    compileLLVMToExecutable(llvm, exe, { driver });
    const result = spawnSync(exe, [], { input: wire });
    assert.equal(result.status, 0, result.stderr.toString());
    assert.deepEqual(result.stdout, expected);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
} else if (process.argv[2] === "wasm") {
  const runner = await instantiateWasmArtifact(await compileWasmArtifactFromObject(object, { inputEnvelopePattern: schema, vm: "mixedVM" }));
  assert.deepEqual(WebAssembly.Module.imports(runner.module), []);
  assert.equal(runner.metadata.vm, "mixedVM");
  const eagerRunner = await instantiateWasmArtifact(await compileWasmArtifactFromObject(object, { inputEnvelopePattern: schema }));
  assert.equal(eagerRunner.metadata.vm, "kVM");
  assert.equal(eagerRunner.exports.view_access, undefined);
  assert.ok(runner.exports.view_access instanceof WebAssembly.Table);
  const eagerResult = eagerRunner.execute(wire, { trace: true });
  assert.equal(eagerResult.trace.inputViewHandles, 0);
  assert.deepEqual(eagerResult.outputWire, expected);
  const mark = runner.exports.arena_mark();
  const { outputWire, trace } = runner.execute(wire, { trace: true });
  assert.deepEqual(outputWire, expected);
  // Each input cons needs handles for the product, car and cdr, regardless of
  // the number of digits inside the elements. Include the root and nil payload.
  assert.equal(trace.inputViewHandles, 3 * elements.length + 2);
  assert.deepEqual(encodeToWire(runner.executeValue(input), schema), expected);
  assert.throws(() => runner.execute(truncated));
  assert.throws(() => runner.execute(Buffer.concat([wire, Buffer.from([1])])), /padding/);
  assert.deepEqual(runner.execute(wire), expected);
  assert.equal(runner.exports.arena_mark(), mark);

  const checked = decodeObject(compileObjectBuffer("?< {} a, {} b, {} c > {}"));
  const checkedRunner = await instantiateWasmArtifact(await compileWasmArtifactFromObject(checked, { vm: "mixedVM" }));
  const wider = [["closed-union", [["a", 1], ["b", 1], ["c", 1], ["z", 1]]], ["closed-product", []]];
  assert.deepEqual(decodeWire(checkedRunner.execute(encodeToWire(Value.variant("b", unit), wider))).value.toJSON(), unit.toJSON());
  assert.throws(() => checkedRunner.execute(encodeToWire(Value.variant("z", unit), wider)), /input pattern/);

  const identity = decodeObject(compileObjectBuffer("?< {} a, {} b, {} c > ()"));
  const identityRunner = await instantiateWasmArtifact(await compileWasmArtifactFromObject(identity, { vm: "mixedVM" }));
  const b = Value.variant("b", unit);
  assert.deepEqual(identityRunner.execute(encodeToWire(b)), encodeToWire(b, identityRunner.metadata.outputPattern));

  const project = decodeObject(compileObjectBuffer(".field"));
  const projectRunner = await instantiateWasmArtifact(await compileWasmArtifactFromObject(project, { vm: "mixedVM" }));
  const payload = Value.product({ car: elements[0], cdr: nil });
  const record = Value.product({ field: payload });
  const constructed = projectRunner.executeValue(record);
  assert.deepEqual(projectRunner.execute(encodeToWire(record)), encodeToWire(constructed));

  const choose = decodeObject(compileObjectBuffer("< /bad, /good >"));
  const fallback = await instantiateWasmArtifact(await compileWasmArtifactFromObject(choose, { vm: "mixedVM" }));
  const good = encodeToWire(Value.variant("good", unit));
  assert.deepEqual(decodeWire(fallback.execute(good)).value.toJSON(), unit.toJSON());
  const missing = encodeToWire(Value.variant("other", unit));
  assert.throws(() => fallback.execute(missing));
  assert.deepEqual(fallback.execute(good), fallback.execute(good));
} else {
  throw new Error(`Expected llvm or wasm, got ${process.argv[2]}`);
}
console.log(`Mixed packed and constructed values passed on ${process.argv[2]}`);
