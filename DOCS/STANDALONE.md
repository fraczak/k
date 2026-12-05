# Standalone native and WebAssembly programs

Run these commands from the repository root after `npm install`. The
native builds use Clang. UVM also uses Clang and `wasm-ld` to emit Wasm
from the command line. kVM and kTVM use WABT for their Wasm builds.

The examples compile a relation that returns `ok` for unit input. For
your own relation, use its closed input schema when specializing kTVM
or UVM. The CLI and runner examples exchange complete binary `k-wire`
frames.

## Build all six artifacts

```sh
out=$(mktemp -d)
node codecs/unit.mjs --parse > "$out/unit.wire"

node backends/llvm/bin/k-llvm-build.mjs '?{} {} |ok' "$out/kvm-native"
node backends/wasm/bin/k-wasm-compile.mjs '?{} {} |ok' "$out/kvm.wasm"

node --input-type=module - "$out" <<'JS'
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compileObjectBuffer, decodeObject } from "./object.mjs";
import { compileObjectToKTVMExecutable } from "./ktvm/llvm/index.mjs";
import { compileObjectToKTVMWasm } from "./ktvm/wasm/index.mjs";
import { compileUVMExecutable, compileUVMWasm } from "./uvm/index.mjs";

const out = process.argv[2];
const program = decodeObject(compileObjectBuffer("?{} {} |ok"));
const inputSchema = [["closed-product", []]];

compileObjectToKTVMExecutable(program, program.main, inputSchema, join(out, "ktvm-native"));
await compileUVMExecutable(program, inputSchema, join(out, "uvm-native"));

const ktvm = await compileObjectToKTVMWasm(program, program.main, inputSchema);
await writeFile(join(out, "ktvm.wasm"), ktvm.wasmBytes);
await writeFile(join(out, "ktvm.schemas.json"), JSON.stringify({
  inPlist: ktvm.inPlist,
  outPlist: ktvm.outPlist
}));

const uvm = await compileUVMWasm(program, inputSchema);
await writeFile(join(out, "uvm.wasm"), uvm.wasmBytes);
JS
```

## Run the artifacts

The native executables read a frame from stdin and write a frame to stdout.

```sh
for engine in kvm ktvm uvm; do
  "$out/$engine-native" < "$out/unit.wire" | node codecs/k-print.mjs
done
```

Use `k-wasm-run` for kVM's Wasm module.

```sh
node backends/wasm/bin/k-wasm-run.mjs "$out/kvm.wasm" "$out/unit.wire" |
  node codecs/k-print.mjs
```

Use the corresponding JavaScript host for the other two Wasm modules.
The kTVM host uses the saved input and output schemas to marshal wire
frames. UVM embeds wire handling in the module.

```sh
node --input-type=module - "$out" <<'JS'
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { decodeWire } from "./codecs/runtime/prefix-codec.mjs";
import { instantiateKTVMWasm } from "./ktvm/wasm/index.mjs";
import { encodeHeaderBitsForPlist } from "./ktvm/wasm/lower-wasm.mjs";
import { instantiateUVMWasm } from "./uvm/wasm.mjs";

const out = process.argv[2];
const input = await readFile(join(out, "unit.wire"));
const { inPlist, outPlist } = JSON.parse(await readFile(join(out, "ktvm.schemas.json"), "utf8"));
const ktvm = await instantiateKTVMWasm({
  wasmBytes: await readFile(join(out, "ktvm.wasm")),
  inPlist,
  outPlist,
  inHeader: encodeHeaderBitsForPlist(inPlist),
  outHeader: encodeHeaderBitsForPlist(outPlist)
});
const uvm = await instantiateUVMWasm(await readFile(join(out, "uvm.wasm")));

for (const result of [ktvm.executeWire(input), uvm.execute(input)]) {
  if (result.status !== "OK") throw new Error(result.status);
  console.log(decodeWire(result.wire).value.tag);
}
JS
```
