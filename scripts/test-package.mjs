import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const packageDir = path.resolve(process.argv[2] || ".");
const expected = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url)));
const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json")));
assert.equal(manifest.name, expected.name);
assert.equal(manifest.version, expected.version);
for (const file of ["parser.mjs", "valueParser.mjs", "core.k", "LICENSE",
  "backends/wasm/runtime.wat", "backends/llvm/runtime/krt.c",
  "ktvm/wasm/runtime.wat", "ktvm/llvm/runtime.h", "uvm/runtime/uvm_runtime.h",
  "uvm/runtime/stdio.c", "uvm/runtime/server.c", "uvm/runtime/wire-provider.h",
  "uvm/runtime/live-abi.h", "uvm/runtime/live-runtime.h", "uvm/runtime/live-continuation.h", "uvm/runtime/live-session.h",
  "uvm/runtime/live-session.c", "uvm/runtime/ieee-mul.h", "uvm/runtime/ieee-mul-native.h",
  "uvm/runtime/ieee-mul-native-runtime.h"]) {
  assert.ok(fs.existsSync(path.join(packageDir, file)), file);
}
assert.ok(!fs.existsSync(path.join(packageDir, "browser/vfs-data.mjs")),
  "Generated VFS data must not be packed");
for (const file of ["AGENTS.md", "CLAUDE.md", "experiments", "DOCS/speed-eval.pdf"]) {
  assert.ok(!fs.existsSync(path.join(packageDir, file)), file);
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "k-package-smoke-"));
function runProgram(program, args, input) {
  const result = spawnSync(program, args, {
    cwd: scratch, input, maxBuffer: 8 * 1024 * 1024
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${program} ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

function run(name, args = [], input) {
  const bin = manifest.bin[name];
  assert.ok(bin, name);
  return runProgram(process.execPath, [path.join(packageDir, bin), ...args], input);
}

try {
  const binDir = path.join(scratch, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  for (const name of Object.keys(manifest.bin)) {
    assert.ok(run(name, ["--help"]).length > 0, `${name} help`);
    const link = path.join(binDir, name);
    fs.symlinkSync(path.join(packageDir, manifest.bin[name]), link);
    assert.ok(runProgram(process.execPath, [link, "--help"]).length > 0, `${name} symlink help`);
  }

  const { default: k } = await import(pathToFileURL(path.join(packageDir, "index.mjs")));
  assert.equal(k.compile("{} |ok")(k.fromObject({})).tag, "ok");

  const unit = run("k-unit", ["--parse"]);
  const factors = path.join(scratch, "factors");
  run("k-factorize", ["-o", factors, "--input-wire", "-", "()"], unit);
  assert.deepEqual(fs.readdirSync(factors).sort(), ["factor.kir.json", "input.cfg", "output.cfg"]);
  run("k-validate-object", ["--kir", path.join(factors, "factor.kir.json")]);
  const hello = run("k", ["{} |ok"], unit);
  assert.equal(run("k-print", [], hello).toString().trim(), "ok");

  const mixed = '[hello,"hello","Łódź 🦉",nil,""]';
  assert.equal(k.printValue(k.parseValue(mixed)), mixed);
  assert.equal(run("k-print", [], run("k-parse", [], mixed)).toString().trim(), mixed);

  const integer = run("k-int", ["--parse"], "42\n");
  const integerKlib = path.join(scratch, "integer.klib");
  run("k-compile", [
    path.join(packageDir, "lib/integer.k"),
    integerKlib
  ]);
  const incremented = run("k", ["--lib", integerKlib,
    "--use", "inc", "inc"], integer);
  assert.equal(run("k-int", ["--print"], incremented).toString().trim(), "43");

  const object = path.join(scratch, "ok.ko");
  run("k-compile", ["?{} {} |ok", object]);
  assert.match(run("k-validate-object", [object]).toString(), /OK object/);
  assert.equal(run("k-print", [], run("k", [object], unit)).toString().trim(), "ok");
  for (const engine of ["uvm-native", "uvm-wasm"]) {
    const output = run("k", [`--engine=${engine}`, object], unit);
    assert.equal(run("k-print", [], output).toString().trim(), "ok", engine);
  }

  const wasm = path.join(scratch, "ok.wasm");
  run("k-wasm-compile", ["?{} {} |ok", wasm]);
  assert.equal(run("k-print", [], run("k-wasm-run", [wasm], unit)).toString().trim(), "ok");

  for (const engine of ["kvm", "ktvm", "uvm"]) {
    const executable = path.join(scratch, `${engine}-native`);
    run(`${engine}-compile`, [object, "-o", executable]);
    const nativeOutput = runProgram(executable, [], unit);
    assert.equal(run("k-print", [], nativeOutput).toString().trim(), "ok", `${engine} native`);

    const module = path.join(scratch, `${engine}.wasm`);
    run(`${engine}-compile`, ["--target=wasm", object, "-o", module]);
    const wasmOutput = run("k-wasm-run", [module], unit);
    assert.equal(run("k-print", [], wasmOutput).toString().trim(), "ok", `${engine} Wasm`);
  }

  const polymorphic = path.join(scratch, "poly-native");
  run("kvm-compile", ["--polymorphic", "{} |ok", "-o", polymorphic]);
  const adapted = run("k-native-run", [polymorphic], integer);
  assert.equal(run("k-print", [], adapted).toString().trim(), "ok");
  for (const engine of ["ktvm", "uvm"]) {
    const standalone = path.join(scratch, engine + "-identity");
    run(engine + "-compile", ["()", "-o", standalone]);
    assert.deepEqual(runProgram(standalone, [], integer), integer);
    assert.deepEqual(runProgram(standalone, [], unit), unit);
    assert.ok(!fs.existsSync(standalone + ".kpoly.json"));
  }

  const { decodeObject } = await import(pathToFileURL(path.join(packageDir, "object.mjs")));
  const { compileObjectToKTVMWasm, instantiateKTVMWasm } = await import(
    pathToFileURL(path.join(packageDir, "ktvm/wasm/index.mjs"))
  );
  const okObj = decodeObject(fs.readFileSync(object));
  const ktvmArtifact = await compileObjectToKTVMWasm(okObj, "__main__", [["closed-product", []]]);
  const ktvmRunner = await instantiateKTVMWasm(ktvmArtifact);
  const ktvmRes = ktvmRunner.executeWire(unit, { decodeValue: true });
  assert.equal(ktvmRes.status, "OK");
  assert.equal(ktvmRes.value.tag, "ok");

  const {
    compileUVMWasm, normalizeKObject, compileUVMLiveWasm, instantiateUVMLiveWasm,
    compileUVMLivePolymorphicWasm, instantiateUVMLivePolymorphicWasm
  } = await import(pathToFileURL(path.join(packageDir, "uvm/index.mjs")));
  const { instantiateUVMWasm } = await import(pathToFileURL(path.join(packageDir, "uvm/wasm.mjs")));
  const { encodeToWire, decodeWire } = await import(pathToFileURL(path.join(packageDir, "codecs/runtime/prefix-codec.mjs")));
  const { Value } = await import(pathToFileURL(path.join(packageDir, "Value.mjs")));
  const { factorize, compileFactor } = await import(pathToFileURL(path.join(packageDir, "factorization/index.mjs")));
  const openUnit = encodeToWire(Value.product({}), [["open-product", []]], { preserveOpenProducts: true });
  assert.deepEqual(decodeWire(openUnit).pattern, [["closed-product", []]]);
  const identity = compileFactor(factorize(normalizeKObject("()")));
  assert.deepEqual(identity.execute(openUnit), { status: "OK", wire: unit });
  const choice = compileFactor(factorize(normalizeKObject("< .x, {} >")));
  assert.throws(() => choice.prepare(openUnit), /Incompatible input pattern/);

  const hosted = normalizeKObject("constant = {} |ok; constant");
  const hostedArtifact = await compileUVMWasm(hosted, [["closed-product", []]], {
    wireProviderHashes: [hosted.relAlias.constant]
  });
  const { abiVersion, callingConvention, slots } = hostedArtifact.providerManifest;
  const output = encodeToWire(k.compile("{} |ok")(k.fromObject({})), slots[0].output);
  const runner = await instantiateUVMWasm(hostedArtifact.wasmBytes, { providers: [{
    ...slots[0], id: "package-smoke", version: "1", target: "wasm", abiVersion, callingConvention,
    invoke: () => ({ status: "OK", wire: output })
  }] });
  try {
    const result = runner.execute(unit);
    assert.equal(result.stats.providerAccepted, 1);
    assert.equal(run("k-print", [], result.wire).toString().trim(), "ok");
  } finally {
    await runner.close();
  }

  const imageType = "example/Image@1";
  const liveArtifact = await compileUVMLiveWasm("{ () left, () right } .right", [["opaque", imageType]]);
  const live = await instantiateUVMLiveWasm(liveArtifact.wasmBytes);
  const image = { width: 4, height: 2 };
  const handle = live.session.adopt(imageType, image);
  const liveResult = live.execute(handle);
  assert.equal(liveResult.status, "OK");
  live.session.release(handle);
  assert.equal(live.session.borrow(liveResult.value, imageType), image);
  live.session.release(liveResult.value);
  live.close();

  const waitingImport = { id: "package/wait@1", input: [["closed-product", []]],
    output: [["closed-product", []]], maySuspend: true };
  const waiting = await compileUVMLiveWasm("awaitResult", waitingImport.input, { imports: { awaitResult: waitingImport } });
  const suspendable = await instantiateUVMLiveWasm(waiting.wasmBytes, { bindings: [{
    ...waitingImport, abiVersion: 1, invoke: () => ({ status: "WAIT" })
  }] });
  const paused = suspendable.execute(Value.product({}));
  assert.equal(paused.status, "WAIT");
  assert.equal(suspendable.resume(paused.ticket, { status: "OK", value: Value.product({}) }).status, "OK");
  suspendable.close();

  const liveProjection = await compileUVMLivePolymorphicWasm(".x");
  const direct = await instantiateUVMLivePolymorphicWasm(liveProjection.wasmBytes);
  const projected = direct.execute(encodeToWire(Value.product({ x: Value.product({}) })));
  assert.equal(projected.status, "OK");
  assert.deepEqual(projected.wire, unit);
  direct.close();

  const { createUVMIeeeMulWasmProvider } = await import(pathToFileURL(path.join(packageDir, "uvm/ieee-mul-provider.mjs")));
  const { encodeNumberToValue } = await import(pathToFileURL(path.join(packageDir, "codecs/ieee.mjs")));
  const ieeeMultiply = await createUVMIeeeMulWasmProvider();
  const pair = (x, y) => encodeToWire(Value.product({ x: encodeNumberToValue(x), y: encodeNumberToValue(y) }), ieeeMultiply.input);
  assert.equal(ieeeMultiply.invoke(pair(-2, 4)).status, "OK");
  assert.equal(ieeeMultiply.invoke(pair(1, 1.5)).status, "DECLINED");

  console.log(`Package ${manifest.name}@${manifest.version}: API, ${Object.keys(manifest.bin).length} CLIs, codecs, objects, and all three native and Wasm compilers passed on ${process.version}`);
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
