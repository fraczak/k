import { compileBundledWasm } from "../uvm/bundled-wasm.mjs";

async function loadWasm(encoded) {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return WebAssembly.compileStreaming(new Response(stream, {
    headers: { "Content-Type": "application/wasm" }
  }));
}

let toolchainModules;

self.onmessage = async ({ data: { id, cSource, toolchain, linkerFlags } }) => {
  try {
    if (toolchain) {
      toolchainModules = Promise.all([loadWasm(toolchain.clang), loadWasm(toolchain.lld)])
        .then(([clang, lld]) => ({ clang, lld, headers: toolchain.headers }));
    }
    const bytes = await compileBundledWasm(await toolchainModules, cSource, linkerFlags);
    self.postMessage({ id, bytes }, [bytes.buffer]);
  } catch (error) {
    self.postMessage({ id, error: String(error.message ?? error) });
  }
};
