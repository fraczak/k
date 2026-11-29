import { validateVM } from "../../vm-mode.mjs";
import * as kVM from "./kvm-executable.mjs";
import * as mixedVM from "../../mixedvm/llvm/src/executable.mjs";

export * from "./kvm-executable.mjs";

export function compileObjectToExecutable(object, outputPath, options = {}) {
  const backend = validateVM(options.vm) === "mixedVM" ? mixedVM : kVM;
  return backend.compileObjectToExecutable(object, outputPath, options);
}

export function compileKVMToExecutable(program, outputPath, options = {}) {
  const backend = validateVM(options.vm) === "mixedVM" ? mixedVM : kVM;
  return backend.compileKVMToExecutable(program, outputPath, options);
}

export function stdioDriverSource(options = {}) {
  return options.mixedValues ? mixedVM.stdioDriverSource(options) : kVM.stdioDriverSource(options);
}

function backendForIR(llvm, vm) {
  if (vm !== undefined) return validateVM(vm) === "mixedVM" ? mixedVM : kVM;
  // Earlier mixed artifacts identify their required runtime via this declaration.
  const requiresViews = llvm.includes("declare ptr @k_value_outer(ptr)");
  return llvm.startsWith("; mixedVM LLVM artifact") || requiresViews ? mixedVM : kVM;
}

export function compileLLVMToExecutable(llvm, outputPath, options = {}) {
  return backendForIR(llvm, options.vm).compileLLVMToExecutable(llvm, outputPath, options);
}

export function compileAndRunLLVM(llvm, options = {}) {
  return backendForIR(llvm, options.vm).compileAndRunLLVM(llvm, options);
}

export function compileObjectAndRun(object, options = {}) {
  const backend = validateVM(options.vm) === "mixedVM" ? mixedVM : kVM;
  return backend.compileObjectAndRun(object, options);
}
