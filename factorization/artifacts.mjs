import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { checkedPropertyList } from "../codecs/runtime/pattern-json.mjs";
import { isClosedPlist, subPlist } from "../ktvm/schema.mjs";
import { validateKIRP } from "../objects/validate.mjs";
import { formatCFG, parseCFG } from "./cfg.mjs";
import { compileTransformations } from "./grammars.mjs";
import { bind, ports } from "./patterns.mjs";
import { prepare } from "./wire.mjs";

// Keep the KIR-P file byte-identical across bindings. A common digest in
// the two CFGs detects accidental mixing, even between equal closed ports.
function stamp(factor, input, output) {
  const hash = createHash("sha256");
  for (const text of [factor, input, output]) hash.update(text).update("\0");
  return "# set " + hash.digest("hex") + "\n";
}

function checkLayout(pattern) {
  if (!pattern?.length || !isDeepStrictEqual(checkedPropertyList(pattern), pattern)) {
    throw new TypeError("Expected a nonempty input graph in wire order");
  }
}

export function emitFactorArtifacts(plan, effectiveInput) {
  const { signature, inputPattern, outputPattern } = plan;
  if (effectiveInput === undefined) {
    effectiveInput = subPlist(signature, ports(signature).input);
    if (!isClosedPlist(effectiveInput)) {
      throw new TypeError("A polymorphic input needs an effective pattern or wire envelope");
    }
  }
  let binding, grammars;
  if (effectiveInput instanceof Uint8Array) {
    // Preparation validates the entire example and closes only visited products.
    ({ binding, grammars } = prepare(plan, effectiveInput));
  } else {
    checkLayout(effectiveInput);
    binding = bind(signature, effectiveInput);
    grammars = compileTransformations(signature, binding);
  }
  const factor = JSON.stringify(plan.factor, null, 2) + "\n";
  const input = formatCFG(grammars.input, {
    direction: "input", from: binding.input, to: inputPattern, signature
  });
  const output = formatCFG(grammars.output, {
    direction: "output", from: outputPattern, to: binding.output, signature
  });
  const id = stamp(factor, input, output);
  return { factor, input: id + input, output: id + output };
}

// Load trusted compiler output. Parse the productions themselves so using
// the saved pair requires neither source code nor grammar generation.
export function readFactorArtifacts(files) {
  const input = files.input.slice(files.input.indexOf("\n") + 1);
  const output = files.output.slice(files.output.indexOf("\n") + 1);
  const id = stamp(files.factor, input, output);
  if (!files.input.startsWith(id) || !files.output.startsWith(id)) {
    throw new TypeError("Factor and CFG artifact mismatch");
  }
  const factor = validateKIRP(JSON.parse(files.factor));
  if (!factor.main || Object.values(factor.rels).some(rel =>
    rel.patternGraph.nodes.some(n => n.kind !== "closed-product" && n.kind !== "closed-union"))) {
    throw new TypeError("Expected a monomorphic executable KIR-P factor");
  }
  const { contract: a, grammar: p } = parseCFG(input);
  const { contract: b, grammar: q } = parseCFG(output);
  checkLayout(a.from);
  const binding = bind(a.signature, a.from);
  if (a.direction !== "input" || b.direction !== "output" ||
      !isClosedPlist(a.to) || !isClosedPlist(b.from) ||
      !isDeepStrictEqual(a.signature, b.signature) || !isDeepStrictEqual(binding.output, b.to)) {
    throw new TypeError("Inconsistent factorization contracts");
  }
  const plan = { factor, signature: a.signature, inputPattern: a.to, outputPattern: b.from };
  return { plan, binding, grammars: { input: p, output: q } };
}
