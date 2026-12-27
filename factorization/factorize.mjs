import { isDeepStrictEqual } from "node:util";
import { cloneRelation, objectToKIRP, relationBoundaryPropertyList, resolveRelation } from "../kir.mjs";
import { exportPatternGraph } from "../codecs/runtime/codec.mjs";
import { patternToPropertyList } from "../codecs/runtime/pattern-json.mjs";
import { mooreMinimize } from "../ktvm/schema.mjs";
import { closeGraph, ports } from "./patterns.mjs";

// Close each distinct typed use of a definition. Two calls to .x can
// expose entirely different structures at x, even in the same caller.
function instantiate(object, entry, maxInstances) {
  const memo = new Map();
  const rels = {};
  const instances = [];

  function request(ref, caller, roots) {
    const { name, rel } = resolveRelation(object, ref);
    if (rel.typeDerivation?.status !== "converged") {
      throw new TypeError(`Factorization requires a converged signature for ${name}`);
    }
    const signature = caller
      ? patternToPropertyList(exportPatternGraph(caller, ...roots))
      : relationBoundaryPropertyList(rel);
    const id = JSON.stringify([name, signature]);
    if (memo.has(id)) return memo.get(id);
    if (instances.length >= maxInstances) throw new RangeError("Factor instance limit exceeded");

    const copy = cloneRelation(rel);
    if (caller) {
      const graph = copy.typePatternGraph;
      const mapping = caller.clone(roots, graph);
      roots.forEach((root, i) => graph.unify(name, copy.def.patterns[i], mapping[root]));
      if (!isDeepStrictEqual(signature, relationBoundaryPropertyList(copy))) {
        throw new TypeError(`Instance of ${name} changes the caller's signature`);
      }
    }
    const key = "instance_" + instances.length;
    memo.set(id, key);
    instances.push({ key, name, signature });
    rels[key] = copy;
    return key;
  }

  const main = request(entry);
  // The worklist grows as we visit calls. Recursive calls can refer back
  // to an already registered instance before its body is complete.
  for (const { key } of instances) {
    const { def, typePatternGraph } = rels[key];
    function route(exp) {
      switch (exp.op) {
        case "ref": exp.ref = request(exp.ref, typePatternGraph, exp.patterns); break;
        case "comp": exp.comp.forEach(route); break;
        case "union": exp.union.forEach(route); break;
        case "product": exp.product.forEach(field => route(field.exp)); break;
      }
    }
    route(def);
  }
  return { main, rels, instances };
}

// Check the original ports before distinct variables acquire the same
// representation. The closed graph supports the very same instructions.
function checkBody(expr, input, output, graph) {
  function requirePorts(condition) {
    if (!condition) throw new TypeError(`Inconsistent ports for ${expr.op}`);
  }
  function edge(parent, kind, label, child) {
    const [shape, edges] = graph[parent];
    requirePorts(shape.endsWith(kind) && edges.some(([l, id]) => l === label && id === child));
  }
  requirePorts(expr.patterns[0] === input && expr.patterns[1] === output);
  switch (expr.op) {
    case "dot":
      return edge(input, "-product", expr.label, output);
    case "product":
      requirePorts(graph[output][0] === "closed-product" && graph[output][1].length === expr.fields.length);
      for (const { label, expr: child } of expr.fields) {
        const value = child.patterns[1];
        edge(output, "-product", label, value);
        checkBody(child, input, value, graph);
      }
      return;
    case "comp": {
      let from = input;
      for (const item of expr.items) {
        const to = item.patterns[1];
        checkBody(item, from, to, graph);
        from = to;
      }
      return requirePorts(from === output);
    }
    case "union":
      for (const item of expr.items) checkBody(item, input, output, graph);
      return;
    case "identity":
      return requirePorts(input === output);
    case "vid":
      return edge(output, "-union", expr.tag, input);
    case "div":
      return edge(input, "-union", expr.tag, output);
    case "empty":
    case "ref": // Both ports were checked when requesting this instance.
      return;
    default:
      throw new TypeError(`Unsupported factor operation ${expr.op}`);
  }
}

function closeRelation(rel, graph) {
  const structure = rel.patternGraph.nodes.map(({ kind, code, edges = [] }) => [
    kind === "type" ? "closed-" + graph.findCode(code).code : kind,
    edges.map(({ label, target }) => [label, target])
  ]);
  checkBody(rel.body, rel.inputPattern, rel.outputPattern, structure);
  const nodes = closeGraph(structure);
  rel.patternGraph = { nodes: nodes.map(([kind, edges], id) => ({
    id, kind, edges: edges.map(([label, target]) => ({ label, target }))
  })) };
}

export function factorize(object, entry = null, { maxInstances = 256 } = {}) {
  const { main, rels, instances } = instantiate(object, entry, maxInstances);
  const factor = objectToKIRP({ format: "k-object", main, rels });
  for (const { key } of instances) closeRelation(factor.rels[key], rels[key].typePatternGraph);

  const signature = instances[0].signature;
  const { input, output } = ports(signature);
  const nodes = closeGraph(signature);
  // Only the two closed wire layouts may merge equivalent nodes. The
  // original joint graph still distinguishes roles for saving spans.
  const inputPattern = mooreMinimize(nodes, input).plist;
  const outputPattern = mooreMinimize(nodes, output).plist;
  return { signature, factor, instances, inputPattern, outputPattern };
}
