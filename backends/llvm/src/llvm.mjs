import { validateVM } from "../../vm-mode.mjs";
import * as kVM from "./kvm-llvm.mjs";
import * as mixedVM from "../../mixedvm/llvm/src/llvm.mjs";

export * from "./kvm-llvm.mjs";

export function emitLLVMModule(input, options = {}) {
  const backend = validateVM(options.vm) === "mixedVM" ? mixedVM : kVM;
  return backend.emitLLVMModule(input, options);
}

export function compileObjectToLLVM(object, options = {}) {
  const backend = validateVM(options.vm) === "mixedVM" ? mixedVM : kVM;
  return backend.compileObjectToLLVM(object, options);
}

export function compileBufferToLLVM(buffer, options = {}) {
  const backend = validateVM(options.vm) === "mixedVM" ? mixedVM : kVM;
  return backend.compileBufferToLLVM(buffer, options);
}

export function compileLLVMArtifactFromKVM(program, options = {}) {
  const backend = validateVM(options.vm) === "mixedVM" ? mixedVM : kVM;
  return backend.compileLLVMArtifactFromKVM(program, options);
}

export function compileLLVMArtifactFromObject(object, options = {}) {
  const backend = validateVM(options.vm) === "mixedVM" ? mixedVM : kVM;
  return backend.compileLLVMArtifactFromObject(object, options);
}

export default { ...kVM.default, emitLLVMModule, compileObjectToLLVM, compileBufferToLLVM, compileLLVMArtifactFromKVM, compileLLVMArtifactFromObject };
