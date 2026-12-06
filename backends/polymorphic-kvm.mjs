import { objectToKVMArtifact } from "../kvm.mjs";
import { checkCarrierInterface, planPolymorphicRelation } from "../objects/polymorphic.mjs";

export function compilePolymorphicKVM(object, relation) {
  const plan = planPolymorphicRelation(object, relation);
  const artifact = objectToKVMArtifact(plan.carrierObject, plan.relation, plan.inputPattern);
  checkCarrierInterface(plan, artifact.inputPattern, artifact.outputPattern);

  // The native driver compares the entry property lists directly. Use the
  // exact graphs the adapter writes after verifying their wire equivalence.
  const { entry, functions } = artifact;
  const { inputPattern, outputPattern } = plan;
  const kvm = {
    ...artifact,
    inputPattern,
    outputPattern,
    functions: {
      ...functions,
      [entry]: { ...functions[entry], inputPattern, outputPattern }
    }
  };
  return { kvm, plan };
}
