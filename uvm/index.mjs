/**
 * Public Compiler & Execution API for UVM (`uvm/index.mjs`).
 *
 * Compiles K source or `.ko` objects to C11. A null input pattern selects
 * the host adapter for compileUVMTarget and compileUVMWasm. Targets are:
 *   - Native `-O3` executables / persistent IPC runners (`target: "llvm"`)
 *   - Freestanding WebAssembly modules (`target: "wasm"`)
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { linkPolymorphicWasm } from "../backends/wasm/src/polymorphic.mjs";
import { appendCustomSection } from "../backends/wasm/src/custom-section.mjs";
import { PersistentExecutable } from "../harness/persistent.mjs";
import { generateUVMC, generateUVMWasmC, normalizeKObject } from "./compile-c.mjs";
import { adaptPolymorphicInput, restorePolymorphicOutput } from "../codecs/runtime/polymorphic-wire.mjs";
import { planPolymorphicRelation } from "../objects/polymorphic.mjs";
import { compileWithBundledToolchain } from "./wasm-toolchain.mjs";
import { decodeExecutionOutcome, instantiateUVMWasm, STAT_EXPORTS, UVM_WASM_LINKER_FLAGS, UVM_WASM_PROVIDER_FLAGS } from "./wasm.mjs";
import { WIRE_PROVIDER_SECTION, normalizeWireProviderPolicy } from "./wire-providers.mjs";
import { LIVE_MANIFEST_SECTION } from "./live-layout.mjs";
import { generateUVMLiveC } from "./live-codegen.mjs";
import { generateUVMLivePolymorphicC } from "./live-polymorphic-compile.mjs";
import { UVM_LIVE_LINKER_FLAGS } from "./live-wasm.mjs";

export { generateUVMC, normalizeInputPlist, normalizeKObject } from "./compile-c.mjs";
export { generateUVMLiveC };
export { generateUVMLivePolymorphicC };
export { createUVMLiveSession } from "./live-session.mjs";
export { instantiateUVMLiveWasm } from "./live-wasm.mjs";
export { bindUVMLivePolymorphic, instantiateUVMLivePolymorphicWasm } from "./live-polymorphic.mjs";

async function compileLiveCToWasm({ cSource, manifest }, clangOpt) {
  const compiled = await compileWithBundledToolchain(cSource, UVM_LIVE_LINKER_FLAGS, clangOpt);
  return {
    manifest,
    wasmBytes: appendCustomSection(compiled, LIVE_MANIFEST_SECTION, JSON.stringify(manifest))
  };
}

export function compileUVMLiveWasm(source, input, { clangOpt = "-O3", ...options } = {}) {
  return compileLiveCToWasm(generateUVMLiveC(source, input, options), clangOpt);
}

export async function compileUVMLivePolymorphicWasm(source, { clangOpt = "-O3", ...options } = {}) {
  const generated = generateUVMLivePolymorphicC(source, options);
  const { wasmBytes, manifest } = await compileLiveCToWasm(generated, clangOpt);
  return { wasmBytes: linkPolymorphicWasm(wasmBytes, generated.plan), manifest };
}

const execFileAsync = promisify(execFile);
const runtimeDir = fileURLToPath(new URL("./runtime", import.meta.url));

const SERVER_HEADER_BYTES = (1 + STAT_EXPORTS.length) * 4;
const MAX_CACHED_HOSTED_WASM = 8;
const hostedWasmCache = new Map();

async function compileHostedWasm(key, build) {
  let pending = hostedWasmCache.get(key);
  if (!pending) pending = build();
  hostedWasmCache.delete(key);
  hostedWasmCache.set(key, pending);
  if (hostedWasmCache.size > MAX_CACHED_HOSTED_WASM) {
    hostedWasmCache.delete(hostedWasmCache.keys().next().value);
  }
  try {
    return Buffer.from(await pending);
  } catch (error) {
    if (hostedWasmCache.get(key) === pending) hostedWasmCache.delete(key);
    throw error;
  }
}

async function compileNativeC(
  cSource,
  scratchDir,
  outputPath,
  {
    clang = process.env.CLANG || process.env.CC || "clang",
    clangOpt = "-O3",
    driver = "server.c"
  }
) {
  const srcFile = join(scratchDir, "uvm_program.c");
  await writeFile(srcFile, cSource);

  const optFlags = clangOpt.split(/\s+/).filter(Boolean);
  const args = [
    "-std=c11", "-Wall", "-Wextra",
    "-Wno-unused-label", "-Wno-unused-function", "-Wno-unused-variable",
    "-Wno-unused-but-set-variable", ...optFlags, "-I", runtimeDir, srcFile,
    join(runtimeDir, driver), "-o", outputPath
  ];
  try {
    await execFileAsync(clang, args, { maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    if (!error.stderr) throw error;
    throw new Error(`UVM native compilation failed (exit ${error.code}):\n${error.stderr}`, { cause: error });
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
  if (normalizeWireProviderPolicy(options.wireProviderHashes).length) {
    throw new TypeError("UVM native wire providers use the generated C embedding API");
  }
  const generated = generateUVMC(sourceOrObject, inputPattern, options);
  const scratch = await mkdtemp(join(tmpdir(), "k-uvm-exe-"));
  try {
    await compileNativeC(generated.cSource, scratch, outputPath, {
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
  { clangOpt = "-O3", ...options } = {}
) {
  const generated = generateUVMWasmC(sourceOrObject, inputPattern, options);
  const flags = generated.providerManifest
    ? [...UVM_WASM_LINKER_FLAGS, ...UVM_WASM_PROVIDER_FLAGS] : UVM_WASM_LINKER_FLAGS;
  const policy = normalizeWireProviderPolicy(options.wireProviderHashes);
  const artifactCacheKey = policy.length ? createHash("sha256")
    .update(JSON.stringify([policy, generated.providerManifest, flags, clangOpt]))
    .update("\0")
    .update(generated.cSource)
    .digest("hex") : null;
  const build = () => compileWithBundledToolchain(generated.cSource, flags, clangOpt);
  let wasmBytes = artifactCacheKey ? await compileHostedWasm(artifactCacheKey, build) : await build();
  if (generated.providerManifest) {
    wasmBytes = appendCustomSection(wasmBytes, WIRE_PROVIDER_SECTION, JSON.stringify(generated.providerManifest));
  }
  return {
    wasmBytes: generated.plan ? linkPolymorphicWasm(wasmBytes, generated.plan) : wasmBytes,
    compiledStats: generated.stats,
    ...(artifactCacheKey ? { artifactCacheKey } : {}),
    ...(generated.providerManifest ? { providerManifest: generated.providerManifest } : {})
  };
}

export async function compileUVMTarget(
  sourceOrObject,
  inputPattern,
  {
    target = "llvm",
    clang = process.env.CLANG || process.env.CC || "clang",
    clangOpt = "-O3",
    providers = [],
    capabilities = [],
    ...options
  } = {}
) {
  if (target !== "llvm" && target !== "wasm") {
    throw new TypeError(`UVM target must be 'llvm' or 'wasm' (got '${target}')`);
  }
  if (target === "wasm") {
    const { wasmBytes, compiledStats } = await compileUVMWasm(sourceOrObject, inputPattern, {
      clangOpt, ...options
    });
    return { compiledStats, ...await instantiateUVMWasm(wasmBytes, { providers, capabilities }) };
  }
  if (providers.length || normalizeWireProviderPolicy(options.wireProviderHashes).length) {
    throw new TypeError("UVM native wire providers use the generated C embedding API");
  }
  if (inputPattern == null) {
    const object = normalizeKObject(sourceOrObject);
    const plan = planPolymorphicRelation(object, options.relation);
    const carrier = await compileUVMTarget(plan.carrierObject, plan.inputPattern, {
      target, clang, clangOpt, ...options,
      relation: plan.relation,
      expectedOutputPattern: plan.outputPattern
    });
    return {
      compiledStats: carrier.compiledStats,
      async execute(inputWire, execOptions = {}) {
        const state = adaptPolymorphicInput(plan, inputWire, execOptions);
        const result = await carrier.execute(state.wire, execOptions);
        if (result.status !== "OK") return result;
        return { ...result, wire: restorePolymorphicOutput(plan, state, result.wire) };
      },
      close: carrier.close
    };
  }
  const generated = generateUVMC(sourceOrObject, inputPattern, options);
  const scratch = await mkdtemp(join(tmpdir(), "k-uvm-target-"));
  let server = null;

  try {
    const outPath = join(scratch, "uvm_server");
    await compileNativeC(generated.cSource, scratch, outPath, {
      clang,
      clangOpt,
      driver: "server.c"
    });

    server = new PersistentExecutable(outPath, { env: { K_TRACE: "0" } });
    return {
      compiledStats: generated.stats,
      async execute(wireBuffer, execOptions = {}) {
        const buf = Buffer.isBuffer(wireBuffer) ? wireBuffer : Buffer.from(wireBuffer);
        const resp = await server.request(buf, { flagHighBit: Boolean(execOptions?.trusted) });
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
