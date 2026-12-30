import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Value } from "../Value.mjs";
import { decodeWire, encodeToWire } from "../codecs/runtime/prefix-codec.mjs";
import { compilePolymorphicNative, loadPolymorphicNative } from "../backends/polymorphic-native.mjs";
import { linkPolymorphicWasm } from "../backends/wasm/src/polymorphic.mjs";
import {
  compilePolymorphicKVMWasm, instantiateWasmArtifact, KVMWasmRelationFailure
} from "../backends/wasm/src/wasm.mjs";
import { buildPolymorphicPlan, PolymorphicSchemaError } from "../codecs/runtime/polymorphic-wire.mjs";
import { relationBoundaryPropertyList } from "../kir.mjs";
import { compileObjectToKTVMWasm, instantiateKTVMWasm } from "../ktvm/wasm/index.mjs";
import { objectToFunction } from "../object.mjs";
import { compileUVMTarget, compileUVMWasm, normalizeKObject } from "../uvm/index.mjs";
import { instantiateUVMWasm } from "../uvm/wasm.mjs";
import { PRESENCE_RELATION, presenceFixtures } from "./helpers/polymorphic-presence.mjs";

const unit = Value.product({});
const unitNode = ["closed-product", []];
const variant = (label, payload = unit) => Value.variant(label, payload);
const fork = (left, right) => variant("fork", Value.product({ left, right }));
const leaf = (payload) => variant("leaf", payload);
const list = (items) => items.reduceRight((cdr, car) => variant("cons", Value.product({ car, cdr })), variant("nil"));
const labels = ["blue", "green", "red"];
const color = (unitId) => ["closed-union", labels.map((tag) => [tag, unitId])];
const openAB = [["open-union", [["a", 1], ["b", 2]]], ["any", []], unitNode];
const openABC = [["open-union", [["a", 1], ["b", 1], ["c", 2]]], unitNode, ["any", []]];
const closedAB = [["closed-union", [["a", 1], ["b", 1]]], unitNode];

const root = fileURLToPath(new URL("..", import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), "k-polymorphic-boundary-"));
const engines = ["kvm", "ktvm", "uvm"];

async function compileRunner(engine, target, object) {
  if (target === "native") {
    const kernel = join(scratch, engine + "-kernel");
    await compilePolymorphicNative(engine, object, null, kernel);
    return loadPolymorphicNative(kernel);
  }
  switch (engine) {
    case "kvm": {
      const runner = await instantiateWasmArtifact(await compilePolymorphicKVMWasm(object));
      return {
        execute(wire) {
          try {
            return { status: "OK", wire: runner.execute(wire) };
          } catch (error) {
            if (error instanceof KVMWasmRelationFailure) return { status: "FAILED", wire: null };
            throw error;
          }
        }
      };
    }
    case "ktvm": {
      const runner = await instantiateKTVMWasm(await compileObjectToKTVMWasm(object, null, null));
      return { execute: runner.executeWire };
    }
    case "uvm":
      return compileUVMTarget(object, null, { target: "wasm" });
  }
}

async function withRunner(engine, target, source, test, { warmInput } = {}) {
  const object = normalizeKObject(source);
  const reference = objectToFunction(object);
  if (warmInput) reference(decodeWire(warmInput, { eager: true }).value);
  const runner = await compileRunner(engine, target, object);
  try {
    await test(runner, reference);
  } finally {
    await runner.close?.();
  }
}

async function assertWire(runner, input, expected) {
  const result = await runner.execute(input);
  assert.equal(result.status, "OK");
  assert.deepEqual(result.wire, expected);
  if (result.stats) assert.equal(result.stats.liveRcObjects, 0);
}

async function testBoundary(engine, target) {
  const { missing, openEmpty, present, openPresent, closedMissing } = presenceFixtures();
  for (const source of [
    PRESENCE_RELATION, ".x", "?{ X x } < .x |found, {} |missing >",
    "pick = .x; < pick |found, {{} x} pick |missing >"
  ]) {
    await withRunner(engine, target, source, async (runner, reference) => {
      for (const input of [missing, openEmpty, closedMissing]) {
        assert.throws(() => reference(decodeWire(input).value), /does not intersect/);
        await assert.rejects(async () => runner.execute(input), PolymorphicSchemaError);
        await assert.rejects(async () => runner.execute(input, { trusted: true }), PolymorphicSchemaError);
      }
      for (const input of [openPresent, present]) {
        const value = reference(decodeWire(input, { eager: true }).value);
        await assertWire(runner, input, encodeToWire(value, value.pattern));
      }
    }, { warmInput: openPresent });
  }

  // The same hidden product is fixed by b, even when the a/other arm is unused.
  await withRunner(engine, target, "()", async runner => {
    const value = Value.product({ a: variant("ok"), b: unit });
    const pattern = [
      ["closed-product", [["a", 1], ["b", 3]]],
      ["open-union", [["ok", 2], ["other", 3]]], unitNode, ["open-product", []]
    ];
    const open = encodeToWire(value, pattern, { preserveOpenProducts: true });
    await assertWire(runner, open, encodeToWire(value, pattern));

    // Both fields visit the same singleton node at the same bit offset.
    const same = variant("only");
    const siblings = encodeToWire(Value.product({ a: same, b: same }), [
      ["closed-product", [["a", 1], ["b", 1]]],
      ["closed-union", [["only", 2]]], unitNode
    ]);
    await assertWire(runner, siblings, siblings);
  });

  await withRunner(engine, target, "{.x x, .y y, .x copy}", async (runner) => {
    const inputPattern = [
      ["closed-product", [["extra", 1], ["x", 2], ["y", 4]]],
      ["closed-union", [["a", 3], ["b", 3]]], color(3), unitNode,
      ["closed-product", [["inner", 3]]]
    ];
    const outputPattern = [
      ["closed-product", [["copy", 1], ["x", 1], ["y", 3]]],
      color(2), unitNode, ["closed-product", [["inner", 2]]]
    ];
    const x = variant("red");
    const y = Value.product({ inner: unit });
    const input = encodeToWire(Value.product({ extra: variant("b"), x, y }), inputPattern);
    await assertWire(runner, input, encodeToWire(Value.product({ copy: x, x, y }), outputPattern));
    const secondInput = encodeToWire(Value.product({ extra: unit, x: unit, y: x }), [
      ["closed-product", [["extra", 1], ["x", 1], ["y", 2]]], unitNode, color(1)
    ]);
    await assertWire(runner, secondInput, encodeToWire(Value.product({ copy: unit, x: unit, y: x }), [
      ["closed-product", [["copy", 1], ["x", 1], ["y", 2]]], unitNode, color(1)
    ]));
    const malformed = Buffer.from(input);
    malformed[malformed.length - 1] |= 1;
    await assert.rejects(async () => runner.execute(malformed), (error) =>
      !(error instanceof PolymorphicSchemaError) && /padding|ordinal/u.test(error.message)
    );
    await assertWire(runner, input, encodeToWire(Value.product({ copy: x, x, y }), outputPattern));
  });

  await withRunner(engine, target, "?<{} b, (...) c, ...> /b", async (runner) => {
    await assertWire(runner, encodeToWire(variant("b"), openAB), encodeToWire(unit, [unitNode]));
    const failure = await runner.execute(encodeToWire(variant("a"), openAB));
    assert.equal(failure.status, "FAILED");
    assert.equal(failure.wire, null);
    if (failure.stats) assert.equal(failure.stats.liveRcObjects, 0);
    await assert.rejects(async () => runner.execute(encodeToWire(variant("b"), closedAB)), PolymorphicSchemaError);
  });

  await withRunner(engine, target, "?{ X x, X y } {.x x, .y y}", async (runner) => {
    const same = encodeToWire(Value.product({ x: unit, y: unit }), [
      ["closed-product", [["x", 1], ["y", 1]]], unitNode
    ]);
    await assertWire(runner, same, same);
    const different = encodeToWire(Value.product({ x: unit, y: variant("b") }));
    await assert.rejects(async () => runner.execute(different), PolymorphicSchemaError);
  });

  await withRunner(engine, target, "?<{} b, (...) c, ...>", async (runner) => {
    for (const tag of ["a", "b"]) {
      await assertWire(runner, encodeToWire(variant(tag), [
        ["open-union", [["a", 1], ["b", 1]]], unitNode
      ]), encodeToWire(variant(tag), openABC));
    }
  });

  await withRunner(engine, target, `
    tree[X] = < { T left, T right } fork, X leaf > = T;
    mirror = ?tree[X] <
      /leaf |leaf,
      /fork { .right mirror left, .left mirror right } |fork
    > ?tree[X];
    mirror
  `, async (runner) => {
    const [red, green, blue] = labels.slice().reverse().map((tag) => leaf(variant(tag)));
    const tree = [
      ["closed-union", [["fork", 1], ["leaf", 2]]],
      ["closed-product", [["left", 0], ["right", 0]]],
      color(3), unitNode
    ];
    await assertWire(runner, encodeToWire(fork(fork(red, green), blue), tree),
      encodeToWire(fork(blue, fork(green, red)), tree));
    const unitTree = tree.slice(0, 3);
    unitTree[2] = unitNode;
    await assertWire(runner, encodeToWire(leaf(unit), unitTree), encodeToWire(leaf(unit), unitTree));

    const listTree = [
      ...tree.slice(0, 2),
      ["closed-union", [["cons", 3], ["nil", 5]]],
      ["closed-product", [["car", 4], ["cdr", 2]]],
      color(5), unitNode
    ];
    const long = leaf(list(Array.from({ length: 40 }, (_, i) => variant(labels[i % labels.length]))));
    const short = leaf(variant("nil"));
    await assertWire(runner, encodeToWire(fork(long, short), listTree),
      encodeToWire(fork(short, long), listTree));
  });

  await withRunner(engine, target, `
    list[X] = < { X car, L cdr } cons, {} nil > = L;
    duplicate = ?list[X] <
      /nil |nil,
      /cons { .car car, { .car car, .cdr duplicate cdr } |cons cdr } |cons
    > ?list[X];
    duplicate
  `, async (runner) => {
    const tree = [
      ["closed-union", [["cons", 1], ["nil", 3]]],
      ["closed-product", [["car", 2], ["cdr", 0]]],
      color(3), unitNode
    ];
    const red = variant("red");
    const green = variant("green");
    await assertWire(runner, encodeToWire(list([red, green]), tree),
      encodeToWire(list([red, red, green, green]), tree));
    await assertWire(runner, encodeToWire(list([]), tree), encodeToWire(list([]), tree));
  });
  await withRunner(engine, target, "?{ <{} blue, {} red> '', ... }", async (runner, reference) => {
    const contents = Value.product({ "": variant("red"), z: variant("green") });
    for (const kind of ["closed-product", "open-product"]) {
      const input = encodeToWire(contents, [
        [kind, [["", 1], ["z", 3]]],
        ["closed-union", [["blue", 2], ["red", 2]]], unitNode, color(2)
      ], { preserveOpenProducts: true });
      const value = reference(decodeWire(input).value);
      await assertWire(runner, input, encodeToWire(value, value.pattern));
    }
  });
  await withRunner(engine, target, "?{ { {} x, ... } left, { {} x, ... } right } {.right left, .left right, .left copy}",
    async (runner, reference) => {
      const input = encodeToWire(Value.product({
        left: Value.product({ x: unit, extra: variant("red") }),
        right: Value.product({ x: unit, other: Value.product({ inner: unit }) })
      }));
      const value = reference(decodeWire(input).value);
      await assertWire(runner, input, encodeToWire(value, value.pattern));
    });
  console.log(`polymorphic ${engine} ${target}: projection, union recoding, open product, tree and list`);
}

function cli(path, args, input) {
  const result = spawnSync(process.execPath, [path, ...args], { cwd: root, input });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr.toString());
  return result.stdout;
}

try {
  for (const engine of engines) {
    for (const target of ["wasm", "native"]) await testBoundary(engine, target);
  }

  const oldObject = normalizeKObject(".x");
  const oldPlan = buildPolymorphicPlan(relationBoundaryPropertyList(oldObject.rels[oldObject.main]), 1);
  const oldKernel = await compileUVMWasm(oldObject, oldPlan.inputPattern);
  // Version 2 added a presence bit to each inspected field. A direct
  // carrier must never interpret those bits as part of the field value.
  assert.throws(() => buildPolymorphicPlan(oldPlan.contract, 2), /carrier version/);
  const incompatible = linkPolymorphicWasm(oldKernel.wasmBytes, { ...oldPlan, version: 2 });
  await assert.rejects(() => instantiateUVMWasm(incompatible), /Wasm contract version/);
  const oldRunner = await instantiateUVMWasm(linkPolymorphicWasm(oldKernel.wasmBytes, oldPlan));
  try {
    await assertWire(oldRunner, encodeToWire(Value.product({ x: unit })), encodeToWire(unit));
  } finally {
    await oldRunner.close();
  }

  for (const engine of engines) {
    const compiler = engine === "kvm" ? "backends/bin/kvm-compile.mjs" : engine + "/bin/" + engine + "-compile.mjs";
    const wasm = join(scratch, engine + ".wasm");
    const native = join(scratch, engine);
    cli(compiler, ["--target=wasm", "{} |ok", "-o", wasm]);
    cli(compiler, ["--polymorphic", "{} |ok", "-o", native]);
    for (const input of [unit, variant("arbitrary")]) {
      const wire = encodeToWire(input);
      const expected = encodeToWire(variant("ok"));
      assert.deepEqual(cli("backends/wasm/bin/k-wasm-run.mjs", [wasm], wire), expected);
      if (engine === "kvm") {
        assert.deepEqual(cli("backends/bin/k-native-run.mjs", [native], wire), expected);
      } else {
        const result = spawnSync(native, [], { input: wire });
        assert.equal(result.status, 0, result.stderr.toString());
        assert.deepEqual(result.stdout, expected);
      }
    }
  }

  const fixtures = presenceFixtures();
  for (const flags of [[], ["--engine=uvm-wasm"], ["--engine=uvm-native"]]) {
    const args = [...flags, PRESENCE_RELATION];
    for (const name of ["openPresent", "present"]) {
      const input = fixtures[name];
      assert.deepEqual(cli("k.mjs", args, input), fixtures.expected(input), `${flags[0] ?? "default"}: ${name}`);
    }
    for (const input of [fixtures.missing, fixtures.openEmpty, fixtures.closedMissing]) {
      const rejected = spawnSync(process.execPath, ["k.mjs", ...args], { cwd: root, input });
      assert.equal(rejected.status, 1);
      assert.equal(rejected.stdout.length, 0);
      assert.match(rejected.stderr.toString(), /does not intersect|missing required field 'x'|contradicts the relation contract/);
    }
  }

  const native = join(scratch, "kvm");
  const contract = JSON.parse(await readFile(native + ".kpoly.json", "utf8"));
  assert.equal(contract.version, 3);
  await writeFile(native + ".kpoly.json", JSON.stringify({ ...contract, version: 2 }));
  await assert.rejects(() => loadPolymorphicNative(native), /Invalid native polymorphic contract/);
  contract.executableHash = "mismatched";
  await writeFile(native + ".kpoly.json", JSON.stringify(contract));
  await assert.rejects(() => loadPolymorphicNative(native), /does not match/);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
