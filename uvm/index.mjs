/**
 * Public Compiler & Execution API for UVM (`uvm/index.mjs`).
 *
 * Compiles K source or `.ko` objects specialized against a concrete input schema
 * into standalone C11 and builds either:
 *   - Native `-O3` executables / persistent IPC runners (`target: "llvm"`)
 *   - Freestanding WebAssembly modules (`target: "wasm"`)
 */

import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { compileObjectBuffer, decodeObject } from "../object.mjs";
import { patternToPropertyList } from "../backend-api.mjs";
import { compileObjectToKTVM, optimizeKTVM, splitWireHeaderOnly } from "../ktvm/index.mjs";
import { PersistentExecutable } from "../harness/persistent.mjs";
import { compileMonoModuleToUVMC } from "./codegen-c.mjs";

const runtimeDir = fileURLToPath(new URL("./runtime", import.meta.url));

const STAT_EXPORTS = [
  ["stat_heap_allocs", "heapAllocs"],
  ["stat_heap_reuses", "heapReuses"],
  ["stat_packed_allocs", "packedAllocs"],
  ["stat_split_hits", "splitHits"],
  ["stat_cont_pushes", "contPushes"],
  ["stat_kernel_calls", "kernelCalls"],
  ["live_rc_objects", "liveRcObjects"]
];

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
  const res = spawnSync(
    clang,
    ["-std=c11", "-Wall", "-Wextra", "-Wno-unused-label", "-Wno-unused-function", "-Wno-unused-variable", "-Wno-unused-but-set-variable", ...optFlags, "-I", runtimeDir, srcFile, ...targetFlags, "-o", outputPath],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
  );
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`UVM ${target} compilation failed (exit ${res.status}):\n${res.stderr}`);
  }
}

function decodeExecutionOutcome(status, wire, stats) {
  if (status === 0) return { status: "OK", wire, stats };
  if (status === 1) return { status: "FAILED", wire: null, stats };
  if (status === 2) throw new TypeError("Invalid or malformed k-wire input frame");
  throw new Error(`UVM unexpected runtime status ${status}`);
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
  const generated = generateUVMC(sourceOrObject, inputPattern, options);
  const scratch = await mkdtemp(join(tmpdir(), "k-uvm-target-"));
  let server = null;

  try {
    const outPath = join(scratch, target === "wasm" ? "uvm.wasm" : "uvm_server");
    await compileCWithClang(generated.cSource, scratch, outPath, {
      target,
      clang,
      clangOpt,
      driver: "server.c"
    });

    if (target === "wasm") {
      const wasmBytes = await readFile(outPath);
      const { instance } = await WebAssembly.instantiate(wasmBytes);
      const ex = instance.exports;
      await rm(scratch, { recursive: true, force: true });

      return {
        compiledStats: generated.stats,
        exports: ex,
        execute(wireBuffer) {
          const buf = Buffer.isBuffer(wireBuffer) ? wireBuffer : Buffer.from(wireBuffer);
          const ptr = ex.uvm_prepare(buf.length) >>> 0;
          if (!ptr) throw new RangeError("UVM Wasm input frame exceeds limit");
          new Uint8Array(ex.memory.buffer, ptr, buf.length).set(buf);
          const status = ex.uvm_run() | 0;
          const wire = status === 0
            ? Buffer.from(new Uint8Array(ex.memory.buffer, ex.uvm_output() >>> 0, ex.uvm_output_size() >>> 0))
            : null;
          const stats = {};
          for (const [fn, key] of STAT_EXPORTS) {
            const raw = ex[`uvm_${fn}`]();
            stats[key] = fn === "live_rc_objects" ? (raw | 0) : (raw >>> 0);
          }
          return decodeExecutionOutcome(status, wire, stats);
        },
        async close() {}
      };
    }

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
