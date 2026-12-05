import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
let toolchain;

async function loadToolchain() {
  const dist = dirname(require.resolve("browsercc"));
  const [{ compilerHeaders, compileBundledWasm }, archive, clang, lld] = await Promise.all([
    import("./bundled-wasm.mjs"),
    readFile(join(dist, "sysroot.tar")),
    readFile(join(dist, "clang.wasm")).then(bytes => WebAssembly.compile(bytes)),
    readFile(join(dist, "lld.wasm")).then(bytes => WebAssembly.compile(bytes))
  ]);
  return { compileBundledWasm, modules: { headers: compilerHeaders(archive), clang, lld } };
}

export async function compileWithBundledToolchain(cSource, linkerFlags, clangOpt) {
  toolchain ??= loadToolchain().catch(error => {
    toolchain = undefined;
    throw new Error(`Could not load the bundled UVM Wasm toolchain: ${error.message}`, { cause: error });
  });
  const { compileBundledWasm, modules } = await toolchain;
  return Buffer.from(await compileBundledWasm(modules, cSource, linkerFlags, clangOpt));
}
