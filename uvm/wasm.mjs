import { Buffer } from "node:buffer";
import { adaptPolymorphicInput, restorePolymorphicOutput } from "../codecs/runtime/polymorphic-wire.mjs";
import { readPolymorphicWasmPlan } from "../backends/wasm/src/polymorphic.mjs";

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

export function decodeExecutionOutcome(status, wire, stats) {
  if (status === 0) return { status: "OK", wire, stats };
  if (status === 1) return { status: "FAILED", wire: null, stats };
  if (status === 2) throw new TypeError("Invalid or malformed k-wire input frame");
  throw new Error(`UVM unexpected runtime status ${status}`);
}

export async function instantiateUVMWasm(wasmBytes) {
  const module = wasmBytes instanceof WebAssembly.Module ? wasmBytes : await WebAssembly.compile(wasmBytes);
  const plan = readPolymorphicWasmPlan(module);
  const instance = await WebAssembly.instantiate(module);
  const ex = instance.exports;

  return {
    ...(plan ? {} : { exports: ex }),
    execute(wireBuffer, options = {}) {
      const trusted = Boolean(options?.trusted);
      const state = plan && adaptPolymorphicInput(plan, wireBuffer, { trusted });
      const input = state ? state.wire : wireBuffer;
      const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
      const ptr = ex.uvm_prepare(buf.length) >>> 0;
      if (!ptr) throw new RangeError("UVM Wasm input frame exceeds limit");
      new Uint8Array(ex.memory.buffer, ptr, buf.length).set(buf);
      const status = (trusted && ex.uvm_run_trusted ? ex.uvm_run_trusted() : ex.uvm_run()) | 0;
      const wire = status === 0
        ? Buffer.from(new Uint8Array(ex.memory.buffer, ex.uvm_output() >>> 0, ex.uvm_output_size() >>> 0))
        : null;
      const stats = {};
      for (const [fn, key] of STAT_EXPORTS) {
        const raw = ex[`uvm_${fn}`]();
        stats[key] = fn === "live_rc_objects" ? (raw | 0) : (raw >>> 0);
      }
      const result = decodeExecutionOutcome(status, wire, stats);
      if (plan && result.status === "OK") {
        result.wire = restorePolymorphicOutput(plan, state, result.wire);
      }
      return result;
    },
    async close() {}
  };
}
