import runtimeHeader from "../uvm/runtime/uvm_runtime.h";
import { linkPolymorphicWasm } from "../backends/wasm/src/polymorphic.mjs";
import { generateUVMWasmC } from "../uvm/compile-c.mjs";
import { instantiateUVMWasm, UVM_WASM_LINKER_FLAGS } from "../uvm/wasm.mjs";

let worker;
let nextId = 0;
const pending = new Map();

function startCompilerWorker() {
  const { workerSource, ...toolchain } = JSON.parse(
    document.getElementById("uvm-toolchain").textContent
  );
  const url = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }));
  // A classic blob worker also starts when the REPL is opened from file://.
  worker = new Worker(url);
  worker.addEventListener("message", ({ data: { id, bytes, error } }) => {
    URL.revokeObjectURL(url);
    const request = pending.get(id);
    pending.delete(id);
    if (error) request.reject(new Error(error));
    else request.resolve(bytes);
  });
  worker.addEventListener("error", ({ message }) => {
    URL.revokeObjectURL(url);
    worker.terminate();
    worker = undefined;
    for (const { reject } of pending.values()) reject(new Error(message || "UVM compiler worker could not start."));
    pending.clear();
  });
  return toolchain;
}

export async function compileUVMTarget(object, inputPattern) {
  const { cSource, plan } = generateUVMWasmC(object, inputPattern, { runtimeHeader });
  const toolchain = worker ? undefined : startCompilerWorker();
  const wasmBytes = await new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, cSource, toolchain, linkerFlags: UVM_WASM_LINKER_FLAGS });
  });
  return instantiateUVMWasm(plan ? linkPolymorphicWasm(wasmBytes, plan) : wasmBytes);
}
