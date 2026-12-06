import { cloneRelation } from "../kir.mjs";
import { ABSENT_LABEL, PRESENT_LABEL } from "../codecs/runtime/polymorphic-wire.mjs";

function nodesWithPresence(graph, labels) {
  const parents = new Map();
  const changed = [];
  for (const [id, node] of graph.patterns.nodes.entries()) {
    if (graph.find(id) !== id) continue;
    const kind = node.pattern === "type" ? graph.findCode(node.type).code : node.pattern;
    const product = kind === "product" || kind === "{}" || kind === "{...}";
    for (const [label, targets] of Object.entries(graph.edges[id] || {})) {
      if (product && labels.has(label)) changed.push(id);
      for (const target of targets) {
        const child = graph.find(target);
        if (!parents.has(child)) parents.set(child, []);
        parents.get(child).push(id);
      }
    }
  }
  const affected = new Set(changed);
  for (let i = 0; i < changed.length; i++) {
    for (const parent of parents.get(changed[i]) || []) {
      if (affected.has(parent)) continue;
      affected.add(parent);
      changed.push(parent);
    }
  }
  return affected;
}

function hasAffectedCodeTest(exp, graph, affected) {
  switch (exp.op) {
    case "code":
      return affected.has(graph.find(exp.patterns[0]));
    case "comp":
    case "union":
      return exp[exp.op].some((child) => hasAffectedCodeTest(child, graph, affected));
    case "product":
      return exp.product.some(({ exp: child }) => hasAffectedCodeTest(child, graph, affected));
    default:
      return false;
  }
}

// Each selected field label has the same representation in projections,
// products and relation calls. Retaining a product retains its presence bits.
export function liftProductPresence(rel, labels) {
  const original = rel.typePatternGraph;
  const affected = nodesWithPresence(original, labels);
  if (affected.size === 0) return rel;
  if (hasAffectedCodeTest(rel.def, original, affected)) return null;

  const lifted = cloneRelation(rel);
  const graph = lifted.typePatternGraph;
  const unit = graph.addNewNode({ pattern: "{}" });
  const wrappers = new Map();

  function wrap(id) {
    const child = graph.find(id);
    if (!wrappers.has(child)) {
      wrappers.set(child, graph.addNewNode({ pattern: "<>" }, {
        [ABSENT_LABEL]: [unit],
        [PRESENT_LABEL]: [child]
      }));
    }
    return wrappers.get(child);
  }

  for (const id of affected) {
    const node = graph.patterns.nodes[id];
    if (node.pattern === "type") {
      const kind = graph.findCode(node.type).code;
      delete graph.codeId[node.type];
      graph.patterns.nodes[id] = { pattern: kind === "product" ? "{}" : "<>" };
    }
    if (!["{}", "{...}"].includes(graph.patterns.nodes[id].pattern)) continue;
    const edges = graph.edges[id];
    for (const label of labels) {
      if (Object.hasOwn(edges, label)) edges[label] = edges[label].map(wrap);
    }
  }

  function rewrite(exp) {
    switch (exp.op) {
      case "dot": {
        if (!labels.has(exp.dot)) return exp;
        const [input, output] = exp.patterns;
        const option = wrap(output);
        return { op: "comp", patterns: exp.patterns, comp: [
          { ...exp, patterns: [input, option] },
          { op: "div", div: PRESENT_LABEL, patterns: [option, output] }
        ] };
      }
      case "product": {
        return { ...exp, product: exp.product.map(({ label, exp: child }) => {
          const expression = rewrite(child);
          if (!labels.has(label)) return { label, exp: expression };
          const [fieldInput, payload] = expression.patterns;
          const option = wrap(payload);
          return { label, exp: { op: "comp", patterns: [fieldInput, option], comp: [
            expression,
            { op: "vid", vid: PRESENT_LABEL, patterns: [payload, option] }
          ] } };
        }) };
      }
      case "comp":
      case "union":
        return { ...exp, [exp.op]: exp[exp.op].map(rewrite) };
      default:
        return exp;
    }
  }

  lifted.def = rewrite(lifted.def);
  return lifted;
}
