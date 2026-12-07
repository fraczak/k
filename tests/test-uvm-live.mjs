import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Value } from "../Value.mjs";
import { appendCustomSection } from "../backends/wasm/src/custom-section.mjs";
import { compileUVMLiveWasm, createUVMLiveSession, generateUVMLiveC, instantiateUVMLiveWasm } from "../uvm/index.mjs";
import { LIVE_MANIFEST_SECTION } from "../uvm/live-layout.mjs";
import { UVM_LIVE_LINKER_FLAGS } from "../uvm/live-wasm.mjs";
import { compileWithBundledToolchain } from "../uvm/wasm-toolchain.mjs";

const type = "image.example/Image@1";
const inputImage = [["opaque", type]];
const flagAndImage = [
  ["closed-product", [["image", 1], ["flag", 2]]],
  ["opaque", type],
  ["closed-union", [["yes", 3], ["no", 3]]],
  ["closed-product", []]
];
const dimensions = {
  id: "image.example/dimensions@1",
  input: inputImage,
  output: [
    ["closed-product", [["height", 1], ["width", 1]]],
    ["closed-union", [["0", 2], ["+1", 1]]],
    ["closed-product", []]
  ]
};
const program = "{ .image dimensions dims, .image first, .image second, .flag /yes check } { .dims dimensions, .first original }";
const imports = { dimensions };
const tag = name => Value.variant(name, Value.product({}));
const nat = count => count ? Value.variant("+1", nat(count - 1)) : tag("0");
const fromNat = value => value.tag === "0" ? 0 : 1 + fromNat(value.value);
const abiVersion = 1;

async function wasmFixture() {
  const artifact = await compileUVMLiveWasm(program, flagAndImage, { imports });
  const session = createUVMLiveSession();
  let disposed = 0;
  let calls = 0;
  const image = session.adopt(type, { width: 4, height: 2 }, { dispose: () => disposed++ });
  const binding = {
    ...dimensions, abiVersion,
    invoke(handle, host) {
      calls++;
      const data = host.borrow(handle, type);
      return { status: "OK", value: { width: nat(data.width), height: nat(data.height) } };
    }
  };
  await assert.rejects(instantiateUVMLiveWasm(artifact.wasmBytes), /compatible live binding/);
  await assert.rejects(instantiateUVMLiveWasm(artifact.wasmBytes, {
    bindings: [{ ...binding, input: [["opaque", "image.example/Buffer@1"]] }]
  }), /compatible live binding/);
  const rows = [binding];
  const runner = await instantiateUVMLiveWasm(artifact.wasmBytes, { session, bindings: rows });
  rows[0] = null;
  const other = createUVMLiveSession();
  const alien = other.adopt(type, {});
  const wrong = session.adopt("image.example/Buffer@1", {});
  const stale = session.adopt(type, {});
  session.release(stale);
  const replacement = session.adopt(type, {});
  for (const ref of [alien, wrong, stale]) {
    assert.throws(() => runner.execute({ image: ref, flag: tag("yes") }), /foreign reference|Expected image/);
  }
  assert.equal(calls, 0);
  assert.doesNotThrow(() => session.borrow(replacement, type));
  other.release(alien);
  session.release(wrong);
  session.release(replacement);

  const success = runner.execute({ image, flag: tag("yes") });
  assert.equal(success.status, "OK");
  assert.equal(success.stats.liveRcObjects, 0);
  const result = success.value.product;
  assert.deepEqual(
    Object.fromEntries(Object.entries(result.dimensions.product).map(([name, value]) => [name, fromNat(value)])),
    { height: 2, width: 4 }
  );
  const failure = runner.execute({ image, flag: tag("no") });
  assert.deepEqual(failure, { status: "FAILED", stats: { liveRcObjects: 0 } });
  assert.equal(calls, 2);
  assert.equal(disposed, 0);
  assert.equal(session.borrow(result.original, type), session.borrow(image, type));
  session.release(image);
  assert.equal(disposed, 0);
  session.release(result.original);
  assert.equal(disposed, 1);
  runner.close();
}

async function wasmFailureAndTrap() {
  const create = {
    id: "image.example/create@1", input: [["closed-product", []]], output: inputImage,
    abiVersion
  };
  const input = [["closed-union", [["go", 1], ["stop", 1]]], ["closed-product", []]];
  const source = "{ {} create image, /go test } .image";
  const gen = generateUVMLiveC(source, input, { imports: { create } });
  // Deliberately trap the second successful guest call after staging its output.
  const exit = "  rt->live_output = words.data;";
  assert.ok(gen.cSource.includes(exit));
  const trapC = gen.cSource.replace(exit, ["  static int completed;", "  if (completed++) __builtin_trap();", exit].join("\n"));
  const raw = await compileWithBundledToolchain(trapC, UVM_LIVE_LINKER_FLAGS);
  const wasm = appendCustomSection(raw, LIVE_MANIFEST_SECTION, JSON.stringify(gen.manifest));
  const session = createUVMLiveSession();
  let disposed = 0;
  let returnBad = true;
  const vm = await instantiateUVMLiveWasm(wasm, { session, bindings: [{
    ...create,
    invoke(arg, host) {
      assert.equal(Object.keys(arg.product).length, 0);
      const fresh = host.adopt(type, { image: true }, { dispose: () => disposed++ });
      if (returnBad) return { status: "OK", value: {} };
      return { status: "OK", value: fresh };
    }
  }] });
  assert.throws(() => vm.execute(tag("go")), /foreign reference/);
  assert.equal(disposed, 1);
  returnBad = false;
  assert.equal(vm.execute(tag("stop")).status, "FAILED");
  assert.equal(disposed, 2);
  const before = vm.execute(tag("go"));
  assert.equal(before.stats.liveRcObjects, 0);
  assert.throws(() => vm.execute(tag("go")), WebAssembly.RuntimeError);
  assert.equal(disposed, 3, "the staged reference from the trap must be released exactly once");
  assert.deepEqual(session.borrow(before.value, type), { image: true });
  assert.throws(() => vm.execute(tag("go")), /closed or already running/);
  session.release(before.value);
  assert.equal(disposed, 4);
}

async function nativeFixture(cSource, fixture) {
  const runtime = fileURLToPath(new URL("../uvm/runtime/", import.meta.url));
  const driver = fileURLToPath(new URL(`./fixtures/${fixture}`, import.meta.url));
  const directory = await mkdtemp(join(tmpdir(), "k-uvm-live-"));
  try {
    const source = join(directory, "program.c");
    const binary = join(directory, "test");
    await writeFile(source, cSource);
    const run = promisify(execFile);
    await run(process.env.CC || "clang", [
      "-std=c11", "-O2", "-I", runtime, source, driver, join(runtime, "live-session.c"), "-o", binary
    ]);
    await run(binary, []);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

async function mirrorTree() {
  const layout = [
    ["closed-union", [["leaf", 2], ["fork", 1]]],
    ["closed-product", [["right", 0], ["left", 0]]],
    ["opaque", type]
  ];
  const source = "mirror = < /leaf |leaf, /fork { .right mirror left, .left mirror right } |fork >; mirror";
  const options = { signatures: { mirror: { input: layout, output: layout } } };
  const session = createUVMLiveSession();
  const disposed = [];
  const [a, b, c] = ["A", "B", "C"].map(label => session.adopt(type, label, {
    dispose: value => disposed.push(value)
  }));
  const fork = (left, right) => Value.variant("fork", Value.product({ left, right }));
  const leaf = ref => Value.variant("leaf", ref);
  const { wasmBytes } = await compileUVMLiveWasm(source, layout, options);
  const runner = await instantiateUVMLiveWasm(wasmBytes, { session });
  const result = runner.execute(fork(fork(leaf(a), leaf(b)), leaf(c)));
  assert.equal(result.status, "OK");
  assert.equal(result.stats.liveRcObjects, 0);
  const branches = result.value.value.product;
  const inner = branches.right.value.product;
  const output = [branches.left.value, inner.left.value, inner.right.value];
  assert.deepEqual(output.map(ref => session.borrow(ref, type)), ["C", "B", "A"]);
  assert.deepEqual(disposed, []);
  const wrong = session.adopt("image.example/Buffer@1", "wrong");
  assert.throws(() => runner.execute(fork(leaf(a), leaf(wrong))), /Expected image/);
  session.release(wrong);
  for (const ref of [a, b, c, ...output]) session.release(ref);
  assert.deepEqual(disposed, ["C", "B", "A"]);
  runner.close();
  await nativeFixture(generateUVMLiveC(source, layout, options).cSource, "uvm-live-tree.c");
}

await wasmFixture();
await wasmFailureAndTrap();
await nativeFixture(generateUVMLiveC(program, flagAndImage, { imports }).cSource, "uvm-live-host.c");
await mirrorTree();
console.log("OK: synchronous live values on native and Wasm");
