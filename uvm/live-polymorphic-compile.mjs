import { liveCarrierLayout } from "../codecs/runtime/polymorphic-wire.mjs";
import { compileObjectToKTVM } from "../ktvm/lower-kir.mjs";
import { planPolymorphicRelation } from "../objects/polymorphic.mjs";
import { normalizeKObject } from "./compile-c.mjs";
import { generateUVMLiveC } from "./live-codegen.mjs";

function carrierSignatures(plan) {
  // Use the existing specialization pass for concrete layout inference. Runtime
  // operations are separately compiled against live leaves before packing.
  const { relationContracts } = compileObjectToKTVM(
    plan.carrierObject, plan.relation, plan.inputPattern, { preserveCallOrder: true }
  );
  const specializations = new Map();
  for (const { hash, input, output } of relationContracts) {
    if (!specializations.has(hash)) specializations.set(hash, []);
    specializations.get(hash).push({
      input: liveCarrierLayout({ carrier: input }, 0),
      output: liveCarrierLayout({ carrier: output }, 0)
    });
  }
  return specializations;
}

export function generateUVMLivePolymorphicC(source, { relation } = {}) {
  const plan = planPolymorphicRelation(normalizeKObject(source), relation);
  const input = liveCarrierLayout(plan, plan.input);
  const expectedOutput = liveCarrierLayout(plan, plan.output);
  const generated = generateUVMLiveC(plan.carrierObject, input, {
    relation: plan.relation, specializations: carrierSignatures(plan), output: expectedOutput
  });
  return { ...generated, plan };
}
