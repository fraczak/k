import * as kVM from "./kvm-wasm.mjs";
import * as mixedVM from "../../mixedvm/wasm/src/wasm.mjs";
import { validateVM } from "../../vm-mode.mjs";

export * from "./kvm-wasm.mjs";

function backend(vm) {
  return validateVM(vm) === "mixedVM" ? mixedVM : kVM;
}

export function compileWasmArtifact(source, options = {}) {
  return backend(options.vm).compileWasmArtifact(source, options);
}

export function compileWasmArtifactFromObject(object, options = {}) {
  return backend(options.vm).compileWasmArtifactFromObject(object, options);
}

export function compileWasmArtifactFromKVM(program, options = {}) {
  return backend(options.vm).compileWasmArtifactFromKVM(program, options);
}

export async function instantiateWasmArtifact(bytes) {
  const module = bytes instanceof WebAssembly.Module ? bytes : await WebAssembly.compile(bytes);
  return backend(kVM.metadataFromModule(module).vm).instantiateWasmArtifact(module);
}

export async function runWasmArtifact(bytes, input) {
  return (await instantiateWasmArtifact(bytes)).execute(input);
}

export default {
  ...kVM.default, compileWasmArtifact, compileWasmArtifactFromObject,
  compileWasmArtifactFromKVM, instantiateWasmArtifact, runWasmArtifact
};
