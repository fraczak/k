import { Clang, LLD } from "browsercc";

async function loadWasm(encoded) {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return WebAssembly.compileStreaming(new Response(stream, {
    headers: { "Content-Type": "application/wasm" }
  }));
}

async function runTool(factory, program, module, files, args, outputPath) {
  const diagnostics = [];
  const tool = await factory({
    noInitialRun: true,
    thisProgram: program,
    instantiateWasm(imports, receiveInstance) {
      const instance = new WebAssembly.Instance(module, imports);
      receiveInstance(instance, module);
      return instance.exports;
    },
    printErr: (line) => diagnostics.push(line)
  });
  tool.FS.mkdir("/include");
  for (const [file, bytes] of Object.entries(files)) tool.FS.writeFile(file, bytes);
  const status = tool.callMain(args);
  if (status !== 0) throw new Error(diagnostics.join("\n") || `${program} exited with status ${status}`);
  return tool.FS.readFile(outputPath);
}

let toolchainModules;

self.onmessage = async ({ data: { id, cSource, toolchain, linkerFlags } }) => {
  try {
    if (toolchain) {
      toolchainModules = Promise.all([loadWasm(toolchain.clang), loadWasm(toolchain.lld)])
        .then(([clang, lld]) => ({ clang, lld, headers: toolchain.headers }));
    }
    const { clang, lld, headers } = await toolchainModules;
    const object = await runTool(Clang, "clang", clang, { ...headers, "/program.c": cSource }, [
      "-cc1", "-triple", "wasm32-unknown-unknown", "-emit-obj",
      "-std=c11", "-ffreestanding", "-O2", "-isystem", "/include",
      "/program.c", "-o", "/program.o"
    ], "/program.o");
    const bytes = await runTool(LLD, "wasm-ld", lld, { "/program.o": object }, [
      ...linkerFlags, "/program.o", "-o", "/program.wasm"
    ], "/program.wasm");
    self.postMessage({ id, bytes }, [bytes.buffer]);
  } catch (error) {
    self.postMessage({ id, error: String(error.message ?? error) });
  }
};
