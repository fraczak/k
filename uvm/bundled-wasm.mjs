import { Clang, LLD, tarContents } from "browsercc";

export function compilerHeaders(archive) {
  const headers = {};
  const decoder = new TextDecoder();
  for (const { name, content } of tarContents(archive)) {
    const header = name.match(/^lib\/clang\/\d+\/include\/(stddef\.h|stdint\.h|__stddef_\w+\.h)$/);
    if (header) headers[`/include/${header[1]}`] = decoder.decode(content);
  }
  return headers;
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
  const hostProcess = globalThis.process;
  const priorExitCode = hostProcess?.exitCode;
  let status;
  try {
    status = tool.callMain(args);
  } finally {
    // Emscripten's Node adapter sets the host exit code even for an embedded invocation.
    if (hostProcess?.versions?.node) hostProcess.exitCode = priorExitCode;
  }
  if (status !== 0) throw new Error(diagnostics.join("\n") || `${program} exited with status ${status}`);
  return tool.FS.readFile(outputPath);
}

export async function compileBundledWasm(
  { headers, clang, lld }, cSource, linkerFlags, clangOpt = "-O2"
) {
  const object = await runTool(Clang, "clang", clang, { ...headers, "/program.c": cSource }, [
    "-cc1", "-triple", "wasm32-unknown-unknown", "-emit-obj",
    "-std=c11", "-ffreestanding", ...clangOpt.split(/\s+/).filter(Boolean), "-isystem", "/include",
    "/program.c", "-o", "/program.o"
  ], "/program.o");
  return runTool(LLD, "wasm-ld", lld, { "/program.o": object }, [
    ...linkerFlags, "/program.o", "-o", "/program.wasm"
  ], "/program.wasm");
}
