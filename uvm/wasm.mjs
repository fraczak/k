import { Buffer } from "node:buffer";
import { adaptPolymorphicInput, restorePolymorphicOutput } from "../codecs/runtime/polymorphic-wire.mjs";
import { readPolymorphicWasmPlan } from "../backends/wasm/src/polymorphic.mjs";
import { bindWireProviders, readWireProviderManifest } from "./wire-providers.mjs";

export const STAT_EXPORTS = [
  ["stat_heap_allocs", "heapAllocs"],
  ["stat_heap_reuses", "heapReuses"],
  ["stat_packed_allocs", "packedAllocs"],
  ["stat_split_hits", "splitHits"],
  ["stat_cont_pushes", "contPushes"],
  ["stat_kernel_calls", "kernelCalls"],
  ["live_rc_objects", "liveRcObjects"]
];

export const UVM_WASM_LINKER_FLAGS = [
  "--no-entry",
  "--export-memory",
  "-z", "stack-size=1048576",
  ...["prepare", "run", "run_trusted", "output", "output_size", ...STAT_EXPORTS.map(([name]) => name)]
    .map((name) => `--export=uvm_${name}`)
];

const PROVIDER_STAT_EXPORTS = [
  ["provider_dispatches", "providerDispatches"],
  ["provider_accepted", "providerAccepted"],
  ["provider_fallbacks", "providerFallbacks"]
];

export const UVM_WASM_PROVIDER_FLAGS = [
  "provider_alloc", ...PROVIDER_STAT_EXPORTS.map(([name]) => name)
].map(name => `--export=uvm_${name}`);

export class UVMProviderError extends Error {}

export function decodeExecutionOutcome(status, wire, stats) {
  if (status === 0) return { status: "OK", wire, stats };
  if (status === 1) return { status: "FAILED", wire: null, stats };
  if (status === 2) throw new TypeError("Invalid or malformed k-wire input frame");
  if (status === 3) throw new UVMProviderError("UVM wire provider rejected the call or returned an invalid frame");
  throw new Error(`UVM unexpected runtime status ${status}`);
}

export async function instantiateUVMWasm(wasmBytes, { providers = [], capabilities = [] } = {}) {
  const module = wasmBytes instanceof WebAssembly.Module ? wasmBytes : await WebAssembly.compile(wasmBytes);
  const plan = readPolymorphicWasmPlan(module);
  const manifest = readWireProviderManifest(module);
  const hasDispatch = WebAssembly.Module.imports(module).some(entry =>
    entry.module === "uvm" && entry.name === "wire_dispatch" && entry.kind === "function");
  if (hasDispatch !== Boolean(manifest) || (plan && manifest)) {
    throw new TypeError("Invalid UVM Wasm wire provider manifest or dispatch import");
  }
  const bindings = manifest && bindWireProviders(manifest, providers, { target: "wasm", capabilities });
  const statExports = manifest ? [...STAT_EXPORTS, ...PROVIDER_STAT_EXPORTS] : STAT_EXPORTS;
  let ex;
  let providerFault;
  let running = false;
  let closed = false;

  function wireDispatch(index, input, size, output, outputSize) {
    try {
      const slot = manifest.slots[index];
      const candidates = bindings[index];
      if (!slot || !candidates) throw new RangeError("Unknown UVM provider slot");
      if (!candidates.length) return 2;
      const frame = Buffer.from(new Uint8Array(ex.memory.buffer, input >>> 0, size >>> 0));
      for (const { guard, invoke } of candidates) {
        if (guard) {
          const admitted = guard(Buffer.from(frame), slot);
          if (admitted === false) continue;
          if (admitted !== true) throw new TypeError("UVM provider guard must return a boolean");
        }
        const result = invoke(Buffer.from(frame), slot);
        switch (result?.status) {
          case "DECLINED": continue;
          case "FAILED": return 1;
          case "OK": {
            if (!(result.wire instanceof Uint8Array)) throw new TypeError("UVM provider result must contain wire bytes");
            const ptr = ex.uvm_provider_alloc(result.wire.byteLength) >>> 0;
            if (!ptr) throw new RangeError("UVM provider result exceeds the wire frame limit");
            new Uint8Array(ex.memory.buffer, ptr, result.wire.byteLength).set(result.wire);
            const memory = new DataView(ex.memory.buffer);
            memory.setUint32(output >>> 0, ptr, true);
            memory.setUint32(outputSize >>> 0, result.wire.byteLength, true);
            return 0;
          }
          case "HOST_ERROR": throw new Error("UVM provider reported a host error", { cause: result.error });
          default: throw new TypeError("UVM provider returned an invalid outcome");
        }
      }
      return 2;
    } catch (error) {
      providerFault = new UVMProviderError("UVM wire provider call failed", { cause: error });
      return 3;
    }
  }

  const instance = await WebAssembly.instantiate(module, manifest ? { uvm: { wire_dispatch: wireDispatch } } : {});
  ex = instance.exports;

  function execute(wireBuffer, options = {}) {
    const trusted = Boolean(options?.trusted);
    const state = plan && adaptPolymorphicInput(plan, wireBuffer, { trusted });
    const input = state ? state.wire : wireBuffer;
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
    const ptr = ex.uvm_prepare(buf.length) >>> 0;
    if (!ptr) throw new RangeError("UVM Wasm input frame exceeds limit");
    new Uint8Array(ex.memory.buffer, ptr, buf.length).set(buf);
    const status = (trusted && ex.uvm_run_trusted ? ex.uvm_run_trusted() : ex.uvm_run()) | 0;
    if (status === 3 && providerFault) throw providerFault;
    const wire = status === 0
      ? Buffer.from(new Uint8Array(ex.memory.buffer, ex.uvm_output() >>> 0, ex.uvm_output_size() >>> 0))
      : null;
    const stats = {};
    for (const [fn, key] of statExports) {
      const raw = ex[`uvm_${fn}`]();
      stats[key] = fn === "live_rc_objects" ? (raw | 0) : (raw >>> 0);
    }
    const result = decodeExecutionOutcome(status, wire, stats);
    if (plan && result.status === "OK") {
      result.wire = restorePolymorphicOutput(plan, state, result.wire);
    }
    return result;
  }

  if (!manifest) return { ...(plan ? {} : { exports: ex }), execute, async close() {} };
  return {
    providerManifest: manifest,
    execute(wireBuffer, options = {}) {
      if (closed || running) throw new UVMProviderError("UVM Wasm provider instance is closed or already running");
      providerFault = null;
      running = true;
      try {
        return execute(wireBuffer, options);
      } catch (error) {
        if (error instanceof WebAssembly.RuntimeError) closed = true;
        throw error;
      } finally {
        running = false;
        providerFault = null;
      }
    },
    async close() {
      if (running) throw new UVMProviderError("Cannot close a running UVM Wasm provider instance");
      closed = true;
    }
  };
}
