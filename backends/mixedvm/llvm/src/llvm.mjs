import fs from "node:fs";
import { decodeObject } from "@fraczak/k/object.mjs";
import { retypeObjectRelationForBackend, objectToKIRP } from "@fraczak/k/kir.mjs";
import { lowerKIRToKVM } from "@fraczak/k/kvm.mjs";
import { compileKVMModuleToLLVM } from "./kvm2llvm.mjs";

const ARTIFACT_FORMAT = "k-llvm";
const ARTIFACT_VERSION = 1;

function readPattern(inputPattern) {
  if (Array.isArray(inputPattern)) return inputPattern;
  if (typeof inputPattern !== "string" || inputPattern.length === 0) {
    throw new Error("compileToLLVM requires an input pattern property list");
  }
  const text = fs.existsSync(inputPattern) ? fs.readFileSync(inputPattern, "utf8") : inputPattern;
  return JSON.parse(text);
}

export function llvmIdentifier(name) {
  return String(name || "main").replace(/[^A-Za-z0-9_$.-]/g, "_");
}

export function emitLLVMModule(input, options = {}) {
  if (input?.format === "k-vm" || input?.functions) {
    const entry = input.entry || options.relation || "__main__";
    return compileKVMModuleToLLVM(entry, input.functions || input, options);
  }
  if (input && typeof input === "object" && !input.rels && !input.format) {
    const values = Object.values(input);
    if (values.length > 0 && values[0]?.body && Array.isArray(values[0].body)) {
      const entry = options.relation || "__main__";
      return compileKVMModuleToLLVM(entry, input, options);
    }
  }

  const functions = lowerKIRToKVM(input);
  return compileKVMModuleToLLVM(input.main || options.relation || "__main__", functions, options);
}

export function compileObjectToLLVM(object, options = {}) {
  const inputPattern = options.inputPattern
    ? readPattern(options.inputPattern)
    : null;
  const relation = options.relation || object.main;
  let targetObject = object;
  let entryInputPattern = inputPattern;
  let outputPattern = null;

  if (inputPattern) {
    const retyped = retypeObjectRelationForBackend(
      object, relation, inputPattern, {
        source: options.source || "<k-llvm>"
      }
    );
    targetObject = retyped.retypedObject;
    entryInputPattern = retyped.inputPattern;
    outputPattern = retyped.outputPattern;
  }

  const entry = relation || targetObject.main || "__main__";
  const retypedKir = objectToKIRP(targetObject);
  const functions = lowerKIRToKVM(retypedKir);

  const specializedKvm = {
    format: "k-vm",
    version: 1,
    entry,
    functions,
    inputPattern: entryInputPattern,
    outputPattern
  };

  const llvm = compileKVMModuleToLLVM(entry, functions, {
    ...options,
    relation,
    inputPattern: entryInputPattern,
    outputPattern
  });

  return {
    kir: retypedKir,
    kvm: specializedKvm,
    relation,
    inputPattern: entryInputPattern,
    outputPattern,
    llvm
  };
}

export function compileBufferToLLVM(buffer, options = {}) {
  return compileObjectToLLVM(decodeObject(buffer), options);
}

export function compileLLVMArtifactFromKVM(kvmInput, options = {}) {
  const entry = options.entry || kvmInput.entry || "__main__";
  const functions = kvmInput.functions || kvmInput;
  return compileKVMModuleToLLVM(entry, functions, options);
}

export function compileLLVMArtifactFromObject(object, options = {}) {
  return compileObjectToLLVM(object, options);
}

export {
  ARTIFACT_FORMAT,
  ARTIFACT_VERSION
};

export default {
  ARTIFACT_FORMAT,
  ARTIFACT_VERSION,
  compileBufferToLLVM,
  compileObjectToLLVM,
  compileLLVMArtifactFromKVM,
  compileLLVMArtifactFromObject,
  emitLLVMModule,
  llvmIdentifier
};
