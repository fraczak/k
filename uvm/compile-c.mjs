import { compileObjectBuffer, decodeObject, hydrateObject, isHydratedObject } from "../object.mjs";
import { patternToPropertyList } from "../codecs/runtime/pattern-json.mjs";
import { UnsupportedPolymorphicRelationError } from "../codecs/runtime/polymorphic-wire.mjs";
import { compileObjectToKTVM } from "../ktvm/lower-kir.mjs";
import { optimizeKTVM, simplifyProcs } from "../ktvm/optimize/index.mjs";
import { schemasEquivalent } from "../ktvm/schema.mjs";
import { planPolymorphicRelation } from "../objects/polymorphic.mjs";
import { compileMonoModuleToUVMC } from "./codegen-c.mjs";
import { buildWireProviderSlots, normalizeWireProviderPolicy } from "./wire-providers.mjs";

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
    return isHydratedObject(sourceOrObject) ? sourceOrObject : hydrateObject(sourceOrObject);
  }
  throw new TypeError("UVM expected K source string, .ko Buffer, or decoded k-object");
}

export function generateUVMC(
  sourceOrObject,
  inputPattern,
  {
    relation = null,
    fuse = true,
    tables = true,
    budgetBytes = undefined,
    validate = true,
    verifyTables = true,
    runtimeHeader = undefined,
    expectedOutputPattern = null,
    wireProviderHashes = []
  } = {}
) {
  const kObj = normalizeKObject(sourceOrObject);
  const inPlist = normalizeInputPlist(inputPattern);
  const entryRel = relation || kObj.main || "__main__";
  const policy = normalizeWireProviderPolicy(wireProviderHashes);

  const lowered = compileObjectToKTVM(kObj, entryRel, inPlist, {
    validate, preserveCallOrder: policy.length > 0
  });
  if (expectedOutputPattern && !schemasEquivalent(lowered.outputPlist, 0, expectedOutputPattern, 0)) {
    throw new UnsupportedPolymorphicRelationError(
      "UVM handle compilation inferred an output that differs from the closed adapter plan"
    );
  }
  const providerSlots = buildWireProviderSlots(lowered.relationContracts, policy);
  if (providerSlots.byProc.size) {
    // Inlining a caller preserves its spawns. The other optimizations reason
    // about callee bodies and can erase or speculate an externally visible call.
    const hosted = simplifyProcs(lowered.module, {
      noInline: new Set(providerSlots.byProc.keys()),
      deforest: false,
      specToSwitch: false,
      extractLoops: false,
      strictAccumulators: false
    });
    const emitted = new Set(hosted.module.procs.map(proc => proc.name));
    const keptSlots = buildWireProviderSlots(
      lowered.relationContracts.filter(contract => emitted.has(contract.proc)), policy
    );
    return compileMonoModuleToUVMC(hosted.module, {
      entry: lowered.entry, validate, verifyTables: false, runtimeHeader, providerSlots: keptSlots
    });
  }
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

  return compileMonoModuleToUVMC(opt.module, {
    entry: lowered.entry,
    validate,
    verifyTables: false, // already verified by optimizeKTVM above
    runtimeHeader
  });
}

export function generateUVMWasmC(sourceOrObject, inputPattern, options = {}) {
  if (inputPattern != null) return generateUVMC(sourceOrObject, inputPattern, options);
  if (normalizeWireProviderPolicy(options.wireProviderHashes).length) {
    throw new TypeError("UVM wire providers require a closed input pattern");
  }
  const object = normalizeKObject(sourceOrObject);
  const plan = planPolymorphicRelation(object, options.relation);
  const generated = generateUVMC(plan.carrierObject, plan.inputPattern, {
    ...options,
    relation: plan.relation,
    expectedOutputPattern: plan.outputPattern
  });
  return { ...generated, plan };
}
