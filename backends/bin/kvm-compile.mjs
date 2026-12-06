#!/usr/bin/env node

import { patternToPropertyList, propertyListToPattern } from "../../codecs/runtime/pattern-json.mjs";
import { objectToKVMArtifact, specializeKVM } from "../../kvm.mjs";
import { runCompilerCLI } from "../../objects/compiler-cli.mjs";
import { compileKVMToExecutable } from "../llvm/src/executable.mjs";
import { compilePolymorphicKVMWasm, compileWasmArtifactFromKVM } from "../wasm/src/wasm.mjs";
import { UnsupportedPolymorphicRelationError } from "../../codecs/runtime/polymorphic-wire.mjs";
import { relationPatternPropertyList, resolveRelation } from "../../kir.mjs";
import { isClosedPlist } from "../../ktvm/schema.mjs";

function canonicalPattern(plist) {
  return patternToPropertyList(propertyListToPattern(plist));
}

await runCompilerCLI("kvm", async (program, { target, outputPath, relation, inputPattern, isKVM, polymorphic }) => {
  if (polymorphic) return compilePolymorphicKVMWasm(program, relation);
  if (target === "wasm" && !inputPattern && !isKVM) {
    const { rel } = resolveRelation(program, relation);
    if (!isClosedPlist(relationPatternPropertyList(rel, 0))) {
      try {
        return await compilePolymorphicKVMWasm(program, relation);
      } catch (error) {
        if (!(error instanceof UnsupportedPolymorphicRelationError)) throw error;
        // Preserve the existing generic kVM path for relations outside the carrier subset.
      }
    }
  }
  let kvm = isKVM ? program : objectToKVMArtifact(program, relation, inputPattern);
  if (isKVM && kvm.format === "k-vm" && relation) {
    kvm = { ...kvm, entry: relation, relation };
  }
  if (isKVM && inputPattern) {
    if (kvm.layer !== "KVM-P") {
      throw new Error("--input-pattern requires source, a k-object, or a KVM-P artifact");
    }
    kvm = specializeKVM(kvm, inputPattern);
  }

  const entry = kvm.entry || relation || "__main__";
  const functions = kvm.functions ?? kvm;
  const main = functions[entry];
  if (!main) throw new Error(`No kVM entry function '${entry}' was produced`);
  const compiled = {
    ...functions,
    [entry]: {
      ...main,
      inputPattern: canonicalPattern(main.inputPattern),
      outputPattern: canonicalPattern(main.outputPattern)
    }
  };
  kvm = kvm.format === "k-vm" ? { ...kvm, functions: compiled } : compiled;

  if (target === "wasm") return compileWasmArtifactFromKVM(kvm, { entry });
  return compileKVMToExecutable(kvm, outputPath, { entry });
}, { acceptsKVM: true });
