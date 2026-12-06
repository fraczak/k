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
  "uvm/runtime/stdio.c", "uvm/runtime/server.c"]) {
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
  for (const name of Object.keys(manifest.bin)) {
    assert.ok(run(name, ["--help"]).length > 0, `${name} help`);
  }

  const { default: k } = await import(pathToFileURL(path.join(packageDir, "index.mjs")));
  assert.equal(k.compile("{} |ok")(k.fromObject({})).tag, "ok");

  const unit = run("k-unit", ["--parse"]);
  const hello = run("k", ["{} |ok"], unit);
  assert.equal(run("k-print", [], hello).toString().trim(), '"ok"');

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
  assert.equal(run("k-print", [], run("k", [object], unit)).toString().trim(), '"ok"');
  for (const engine of ["uvm-native", "uvm-wasm"]) {
    const output = run("k", [`--engine=${engine}`, object], unit);
    assert.equal(run("k-print", [], output).toString().trim(), '"ok"', engine);
  }

  const wasm = path.join(scratch, "ok.wasm");
  run("k-wasm-compile", ["?{} {} |ok", wasm]);
  assert.equal(run("k-print", [], run("k-wasm-run", [wasm], unit)).toString().trim(), '"ok"');

  for (const engine of ["kvm", "ktvm", "uvm"]) {
    const executable = path.join(scratch, `${engine}-native`);
    run(`${engine}-compile`, [object, "-o", executable]);
    const nativeOutput = runProgram(executable, [], unit);
    assert.equal(run("k-print", [], nativeOutput).toString().trim(), '"ok"', `${engine} native`);

    const module = path.join(scratch, `${engine}.wasm`);
    run(`${engine}-compile`, ["--target=wasm", object, "-o", module]);
    const wasmOutput = run("k-wasm-run", [module], unit);
    assert.equal(run("k-print", [], wasmOutput).toString().trim(), '"ok"', `${engine} Wasm`);
  }

  const polymorphic = path.join(scratch, "poly-native");
  run("uvm-compile", ["--polymorphic", "{} |ok", "-o", polymorphic]);
  const adapted = run("k-native-run", [polymorphic], integer);
  assert.equal(run("k-print", [], adapted).toString().trim(), '"ok"');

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

  console.log(`Package ${manifest.name}@${manifest.version}: API, ${Object.keys(manifest.bin).length} CLIs, codecs, objects, and all three native and Wasm compilers passed on ${process.version}`);
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
