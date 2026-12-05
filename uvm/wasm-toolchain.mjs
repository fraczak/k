import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

async function readCompilerFiles(browsercc) {
  const packagePath = require.resolve("browsercc");
  const dist = dirname(packagePath);
  const archive = await readFile(join(dist, "sysroot.tar"));
  const headers = {};

  for (const { name, content } of browsercc.tarContents(archive)) {
    const match = name.match(/^lib\/clang\/\d+\/include\/(stddef\.h|stdint\.h|__stddef_\w+\.h)$/);
    if (match) headers[`/include/${match[1]}`] = Buffer.from(content).toString("utf8");
  }

  return {
    headers,
    clang: await WebAssembly.compile(await readFile(join(dist, "clang.wasm"))),
    lld: await WebAssembly.compile(await readFile(join(dist, "lld.wasm")))
  };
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

export async function compileWithBundledToolchain(cSource, outputPath, linkerFlags) {
  let browsercc;
  try {
    browsercc = await import("browsercc");
  } catch (error) {
    throw new Error(`UVM WebAssembly compilation needs the bundled browsercc toolchain: ${error.message}`, { cause: error });
  }

  const { headers, clang, lld } = await readCompilerFiles(browsercc);
  const object = await runTool(browsercc.Clang, "clang", clang, { ...headers, "/program.c": cSource }, [
    "-cc1", "-triple", "wasm32-unknown-unknown", "-emit-obj",
    "-std=c11", "-ffreestanding", "-O2", "-isystem", "/include",
    "/program.c", "-o", "/program.o"
  ], "/program.o");
  const wasmBytes = await runTool(browsercc.LLD, "wasm-ld", lld, { "/program.o": object }, [
    ...linkerFlags, "/program.o", "-o", "/program.wasm"
  ], "/program.wasm");
  await writeFile(outputPath, wasmBytes);
}
