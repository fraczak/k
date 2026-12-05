/**
 * Public Compiler & Execution API for UVM (`uvm/index.mjs`).
 *
 * Compiles K source or `.ko` objects specialized against a concrete input schema
 * into standalone C11 and builds either:
 *   - Native `-O3` executables / persistent IPC runners (`target: "llvm"`)
 *   - Freestanding WebAssembly modules (`target: "wasm"`)
 */

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { compileObjectBuffer, decodeObject } from "../object.mjs";
import { patternToPropertyList } from "../backend-api.mjs";
import { compileObjectToKTVM, optimizeKTVM, splitWireHeaderOnly } from "../ktvm/index.mjs";
import { PersistentExecutable } from "../harness/persistent.mjs";
import { compileMonoModuleToUVMC } from "./codegen-c.mjs";
import { decodeExecutionOutcome, instantiateUVMWasm, STAT_EXPORTS } from "./wasm.mjs";

const execFileAsync = promisify(execFile);
const runtimeDir = fileURLToPath(new URL("./runtime", import.meta.url));

const SERVER_HEADER_BYTES = (1 + STAT_EXPORTS.length) * 4;

export function normalizeInputPlist(inputPattern) {
  if (!inputPattern) {
    throw new TypeError("UVM requires a concrete closed input pattern or property-list");
  }
  if (
    Array.isArray(inputPattern) &&
    inputPattern.length > 0 &&
    Array.isArray(inputPattern[0]) &&
    typeof inputPattern[0][0] === "string"
  ) {
    return inputPattern;
  }
  return patternToPropertyList(inputPattern);
}

export function normalizeKObject(sourceOrObject) {
  if (typeof sourceOrObject === "string") {
    return decodeObject(compileObjectBuffer(sourceOrObject));
  }
  if (Buffer.isBuffer(sourceOrObject)) {
    return decodeObject(sourceOrObject);
  }
  if (sourceOrObject && sourceOrObject.format === "k-object") {
    return sourceOrObject;
  }
  throw new TypeError("UVM expected K source string, .ko Buffer, or decoded k-object");
}

export function generateUVMC(
  sourceOrObject,
  inputPattern,
  {
    relation = null,
    inputWire = null,
    fuse = true,
    tables = true,
    budgetBytes = undefined,
    validate = true,
    verifyTables = true
  } = {}
) {
  const kObj = normalizeKObject(sourceOrObject);
  const inPlist = normalizeInputPlist(inputPattern);
  const entryRel = relation || kObj.main || "__main__";

  const lowered = compileObjectToKTVM(kObj, entryRel, inPlist, { validate });
  let opt;
  try {
    opt = optimizeKTVM(lowered.module, {
      simplify: true,
      fuse,
      tables,
      unfold: false,
      ...(budgetBytes !== undefined ? { budgetBytes } : {}),
      verifyTables,
      validate
    });
  } catch {
    opt = optimizeKTVM(lowered.module, {
      simplify: true,
      fuse: false,
      tables: false,
      unfold: false,
      verifyTables: false,
      validate
    });
  }

  const acceptedInputPlists = [inPlist];
  if (inputWire) {
    try {
      acceptedInputPlists.push(splitWireHeaderOnly(inputWire).headerPlist);
    } catch { /* ignore malformed fixture hint */ }
  }

  return compileMonoModuleToUVMC(opt.module, {
    entry: lowered.entry,
    validate,
    verifyTables: false, // already verified by optimizeKTVM above
    acceptedInputPlists
  });
}

async function compileCWithClang(
  cSource,
  scratchDir,
  outputPath,
  {
    target,
    clang = process.env.CLANG || process.env.CC || "clang",
    clangOpt = "-O3",
    driver = "server.c"
  }
) {
  const srcFile = join(scratchDir, "uvm_program.c");
  await writeFile(srcFile, cSource);

  const wasmExports = [
    "prepare",
    "run",
    "output",
    "output_size",
    ...STAT_EXPORTS.map(([fn]) => fn)
  ];

  const targetFlags = target === "wasm"
    ? [
      "--target=wasm32",
      "-ffreestanding",
      "-nostdlib",
      "-Wl,--no-entry",
      "-Wl,--export-memory",
      "-Wl,-z,stack-size=1048576",
      ...wasmExports.map((name) => `-Wl,--export=uvm_${name}`)
    ]
    : [join(runtimeDir, driver)];

  const optFlags = clangOpt.split(/\s+/).filter(Boolean);
  const args = [
    "-std=c11", "-Wall", "-Wextra",
    "-Wno-unused-label", "-Wno-unused-function", "-Wno-unused-variable",
    "-Wno-unused-but-set-variable", ...optFlags, "-I", runtimeDir, srcFile,
    ...targetFlags, "-o", outputPath
  ];
  try {
    await execFileAsync(clang, args, { maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    if (!error.stderr) throw error;
    throw new Error(`UVM ${target} compilation failed (exit ${error.code}):\n${error.stderr}`, { cause: error });
  }
}

export async function compileUVMExecutable(
  sourceOrObject,
  inputPattern,
  outputPath,
  {
    clang = process.env.CLANG || process.env.CC || "clang",
    clangOpt = "-O3",
    ...options
  } = {}
) {
  const generated = generateUVMC(sourceOrObject, inputPattern, options);
  const scratch = await mkdtemp(join(tmpdir(), "k-uvm-exe-"));
  try {
    await compileCWithClang(generated.cSource, scratch, outputPath, {
      target: "llvm",
      clang,
      clangOpt,
      driver: "stdio.c"
    });
    return generated;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function compileUVMWasm(
  sourceOrObject,
  inputPattern,
  { clang, clangOpt, ...options } = {}
) {
  const generated = generateUVMC(sourceOrObject, inputPattern, options);
  const scratch = await mkdtemp(join(tmpdir(), "k-uvm-wasm-"));
  try {
    const outputPath = join(scratch, "uvm.wasm");
    await compileCWithClang(generated.cSource, scratch, outputPath, {
      target: "wasm", clang, clangOpt
    });
    return { wasmBytes: await readFile(outputPath), compiledStats: generated.stats };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function compileUVMTarget(
  sourceOrObject,
  inputPattern,
  {
    target = "llvm",
    clang = process.env.CLANG || process.env.CC || "clang",
    clangOpt = "-O3",
    ...options
  } = {}
) {
  if (target !== "llvm" && target !== "wasm") {
    throw new TypeError(`UVM target must be 'llvm' or 'wasm' (got '${target}')`);
  }
  if (target === "wasm") {
    const { wasmBytes, compiledStats } = await compileUVMWasm(sourceOrObject, inputPattern, {
      clang, clangOpt, ...options
    });
    return { compiledStats, ...await instantiateUVMWasm(wasmBytes) };
  }
  const generated = generateUVMC(sourceOrObject, inputPattern, options);
  const scratch = await mkdtemp(join(tmpdir(), "k-uvm-target-"));
  let server = null;

  try {
    const outPath = join(scratch, "uvm_server");
    await compileCWithClang(generated.cSource, scratch, outPath, {
      target,
      clang,
      clangOpt,
      driver: "server.c"
    });

    server = new PersistentExecutable(outPath, { env: { K_TRACE: "0" } });
    return {
      compiledStats: generated.stats,
      async execute(wireBuffer) {
        const buf = Buffer.isBuffer(wireBuffer) ? wireBuffer : Buffer.from(wireBuffer);
        const resp = await server.request(buf);
        if (resp.length < SERVER_HEADER_BYTES) {
          throw new Error(`Incomplete UVM server response (${resp.length} bytes)`);
        }
        const status = resp.readInt32BE(0);
        const stats = {};
        for (let i = 0; i < STAT_EXPORTS.length; i++) {
          const [fn, key] = STAT_EXPORTS[i];
          stats[key] = fn === "live_rc_objects"
            ? resp.readInt32BE((i + 1) * 4)
            : resp.readUInt32BE((i + 1) * 4);
        }
        const wire = status === 0 ? Buffer.from(resp.subarray(SERVER_HEADER_BYTES)) : null;
        return decodeExecutionOutcome(status, wire, stats);
      },
      async close() {
        server.close();
        await rm(scratch, { recursive: true, force: true });
      }
    };
  } catch (err) {
    server?.close();
    await rm(scratch, { recursive: true, force: true });
    throw err;
  }
}

export { compileMonoModuleToUVMC } from "./codegen-c.mjs";
export { analyzeSchemas } from "./schema-analyze.mjs";
export { planProcs } from "./plan-procs.mjs";
