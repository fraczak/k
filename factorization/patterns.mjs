import { bindEnvelopePattern } from "../codecs/runtime/codec.mjs";
import { propertyListToPattern } from "../codecs/runtime/pattern-json.mjs";
import { compareLabels, subPlist } from "../ktvm/schema.mjs";

export function ports(signature) {
  const [, [[, input], [, output]]] = signature[0];
  return { input, output };
}

// Preserve node numbers and back edges. A product keeps every listed
// field directly. Only the private representation of handles adds nodes.
export function closeGraph(graph) {
  const handle = graph.length;
  const handleNode = ["closed-union", [["0", handle], ["1", handle], ["_", handle + 1]]];
  const nodes = graph.map(([kind, edges]) => {
    if (kind === "any") return handleNode;
    const closed = edges.slice().sort(([a], [b]) => compareLabels(a, b));
    if (kind.startsWith("open-")) {
      // A strict extension of the last listed label is fresh and sorts last.
      closed.push([privateLabel(closed), handle]);
    }
    return [kind.replace("open-", "closed-"), closed];
  });
  if (graph.some(([kind]) => !kind.startsWith("closed-"))) {
    nodes.push(handleNode, ["closed-product", []]);
  }
  return nodes;
}

// Unify both ports together so every shared node is instantiated just once.
// The actual input still has to be read in its own original layout.
export function bind(signature, input) {
  propertyListToPattern(input);
  let unified;
  try {
    unified = bindEnvelopePattern(signature, input);
  } catch (cause) {
    throw new TypeError("Incompatible input pattern", { cause });
  }
  return { input, unified, output: subPlist(unified, ports(unified).output) };
}

export function privateLabel(edges) {
  return (edges.at(-1)?.[0] ?? "") + "_";
}
