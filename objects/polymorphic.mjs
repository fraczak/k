import { relationBoundaryPropertyList, resolveRelation } from "../kir.mjs";
import {
  buildPolymorphicPlan, isPolymorphicAdapterLabel, UnsupportedPolymorphicRelationError
} from "../codecs/runtime/polymorphic-wire.mjs";
import { schemasEquivalent } from "../ktvm/schema.mjs";

function checkDerivation(object, entry) {
  const relations = new Map();
  const pending = [entry];
  while (pending.length) {
    const { name, rel } = pending.pop();
    if (relations.has(name)) continue;
    relations.set(name, rel);
    if (rel.typeDerivation?.status !== "converged") {
      throw new UnsupportedPolymorphicRelationError(
        `Handle compilation requires converged type derivation for '${name}'`
      );
    }
    for (const edges of Object.values(rel.typePatternGraph.edges)) {
      if (edges && Object.keys(edges).some(isPolymorphicAdapterLabel)) {
        throw new TypeError("Relation uses an internal handle carrier label");
      }
    }
    const expressions = [rel.def];
    while (expressions.length) {
      const exp = expressions.pop();
      switch (exp.op) {
        case "ref":
          pending.push(resolveRelation(object, exp.ref));
          break;
        case "comp":
        case "union":
          for (const child of exp[exp.op]) expressions.push(child);
          break;
        case "product":
          for (const field of exp.product) expressions.push(field.exp);
          break;
      }
    }
  }
}

export function planPolymorphicRelation(object, relation) {
  const entry = resolveRelation(object, relation);
  checkDerivation(object, entry);
  const plan = buildPolymorphicPlan(relationBoundaryPropertyList(entry.rel));
  return { ...plan, relation: entry.name, carrierObject: object };
}

export function checkCarrierInterface(plan, input, output) {
  // A backend can infer an open witness whose listed edges match the carrier.
  const layout = (pattern) => pattern.map(([kind, edges]) => [
    kind.replace(/^open-/, "closed-"), edges
  ]);
  if (!schemasEquivalent(layout(input), 0, plan.inputPattern, 0) ||
      !schemasEquivalent(layout(output), 0, plan.outputPattern, 0)) {
    throw new UnsupportedPolymorphicRelationError(
      "Compiled relation's wire layouts differ from the handle adapter plan"
    );
  }
}
