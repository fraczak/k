import { parse } from "../parser.mjs";
import { expandPatternsInRels } from "../named-patterns.mjs";
import { relationSourceHash, resolveRelation } from "../kir.mjs";
import { createLiveLayouts, isForeignTypeId, LIVE_ABI_VERSION } from "./live-layout.mjs";

/** Specialize K expressions against concrete live contracts at the KIR boundary. */
export function lowerLiveRelation(source, input, {
  imports = {}, signatures = {}, specializations: knownSignatures = new Map(), relation = "__main__", output = null
} = {}) {
  const object = source?.format === "k-object" ? source : null;
  let definitions;
  if (object) {
    definitions = object.rels;
  } else {
    if (typeof source !== "string") throw new TypeError("Expected K source or object for live lowering");
    const { defs, exp } = parse(source);
    definitions = { ...defs.rels, __main__: { def: exp } };
    expandPatternsInRels(definitions, defs.patterns);
  }

  const layouts = createLiveLayouts();
  const { nodes, read, subtree, combine, join } = layouts;
  const unit = read([["closed-product", []]]);
  const declarations = new Map();
  const declaredIds = new Set();
  const slots = [];
  const procedures = [];
  const specializations = new Map();

  for (const [name, description] of Object.entries(imports)) {
    if (!isForeignTypeId(description?.id) || declaredIds.has(description.id)) {
      throw new TypeError(`Expected a unique qualified operation ID for ${name}`);
    }
    declaredIds.add(description.id);
    const ins = read(description.input);
    const out = read(description.output);
    if (description.maySuspend !== undefined && typeof description.maySuspend !== "boolean") {
      throw new TypeError(`Invalid suspension declaration for ${name}`);
    }
    declarations.set(name, { id: description.id, input: ins, output: out, maySuspend: description.maySuspend === true });
  }

  function accepts(actual, expected, name) {
    if (join(actual, expected) !== expected) throw new TypeError(`Incompatible live contract for ${name}`);
  }

  function call(name, inputId) {
    // As in K scope resolution, a local declaration shadows an imported name.
    if (object && !Object.hasOwn(definitions, name) && Object.hasOwn(object.relAlias ?? {}, name)) {
      name = resolveRelation(object, name).name;
    }
    if (Object.hasOwn(definitions, name)) {
      const hash = object && relationSourceHash(object, name);
      const candidates = knownSignatures.get(hash) ?? [];
      const declared = Object.hasOwn(signatures, name)
        ? signatures[name] : candidates.find(signature => read(signature.input) === inputId);
      const routineInput = declared ? read(declared.input) : inputId;
      accepts(inputId, routineInput, name);
      const key = JSON.stringify([name, routineInput]);
      let procedure = specializations.get(key);
      if (!procedure) {
        procedure = {
          index: procedures.length, input: routineInput,
          output: declared ? read(declared.output) : null, body: null
        };
        procedures.push(procedure);
        specializations.set(key, procedure);
        const body = lower(definitions[name].def, routineInput);
        if (declared) accepts(body.output, procedure.output, name);
        else procedure.output = body.output;
        procedure.body = body;
      } else if (procedure.body == null && !declared) {
        throw new TypeError(`Recursive live relation ${name} requires an input and output signature`);
      }
      return { op: "call", input: inputId, output: procedure.output, procedure };
    }
    const imported = declarations.get(name);
    if (!imported) throw new TypeError(`Unknown live relation ${name}`);
    accepts(inputId, imported.input, imported.id);
    if (imported.index == null) {
      imported.index = slots.length;
      slots.push(imported);
    }
    return { op: "foreign", input: inputId, output: imported.output, slot: imported };
  }

  function lower(expression, inputId) {
    const inputNode = nodes[inputId];
    const inst = { input: inputId, op: expression.op };
    switch (expression.op) {
      case "identity":
        return { ...inst, output: inputId };
      case "dot": {
        const index = inputNode.kind === "closed-product"
          ? inputNode.edges.findIndex(([name]) => name === expression.dot) : -1;
        if (index === -1) throw new TypeError(`Missing live product field ${expression.dot}`);
        return { ...inst, index, output: inputNode.edges[index][1] };
      }
      case "div": {
        if (inputNode.kind !== "closed-union") throw new TypeError("A live tag test requires a variant");
        const index = inputNode.edges.findIndex(([name]) => name === expression.div);
        return index === -1
          ? { ...inst, op: "fail", output: null }
          : { ...inst, index, output: inputNode.edges[index][1] };
      }
      case "vid":
        return { ...inst, output: combine("closed-union", [[expression.vid, inputId]]) };
      case "product": {
        const fields = [];
        for (const { label, exp: field } of expression.product) {
          const value = lower(field, inputId);
          fields.push({ label, value });
          if (value.output == null) return { ...inst, output: null, fields };
        }
        return {
          ...inst, fields, output: combine("closed-product", fields.map(({ label, value }) => [label, value.output]))
        };
      }
      case "comp": {
        let output = inputId;
        const steps = [];
        for (const step of expression.comp) {
          const typed = lower(step, output);
          steps.push(typed);
          output = typed.output;
          if (output == null) break;
        }
        return { ...inst, steps, output };
      }
      case "union": {
        const arms = expression.union.map(arm => lower(arm, inputId));
        const output = arms.reduce((current, arm) => join(current, arm.output), null);
        return { ...inst, arms, output };
      }
      case "ref":
        return call(expression.ref, inputId);
      default:
        throw new TypeError(`Live lowering has no rule for K ${expression.op}`);
    }
  }

  const entryCall = call(relation, read(input));
  const outputId = output ? read(output) : entryCall.output ?? unit;
  accepts(entryCall.output, outputId, relation);
  const entry = entryCall.output === outputId ? entryCall : {
    op: "coerce", input: entryCall.input, output: outputId, child: entryCall
  };
  return {
    nodes, entry, procedures, slots,
    manifest: {
      abiVersion: LIVE_ABI_VERSION,
      input: subtree(entry.input),
      output: subtree(entry.output),
      imports: slots.map(slot => ({
        id: slot.id, input: subtree(slot.input), output: subtree(slot.output), maySuspend: slot.maySuspend
      }))
    }
  };
}
