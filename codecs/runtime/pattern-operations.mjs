// Structural K patterns. See DOCS/PATTERN_OPERATIONS.md for the three contracts.
import { orderGraph, quotientGraph } from "../../pattern-graph.mjs";
import { TypePatternGraph } from "../../TypePatternGraph.mjs";
import { checkedPropertyList } from "./pattern-json.mjs";

const notation = {
  any: "(...)",
  "open-product": "{...}",
  "open-union": "<...>",
  "closed-product": "{}",
  "closed-union": "<>"
};
const kinds = new Map(Object.entries(notation).map(([name, symbol]) => [symbol, name]));

function importOperand(graph, operand) {
  const nodes = checkedPropertyList(operand);
  if (!nodes.length) throw new Error("Pattern has no root");
  const ids = nodes.map(([kind]) => graph.addNewNode({ pattern: notation[kind] }));
  nodes.forEach(([, edges], i) => {
    for (const [label, target] of edges) graph.edges[ids[i]][label] = [ids[target]];
  });
  return ids[0];
}

// Solve only the equalities forced by the two roots. Give each operand a
// disjoint scope even if both arguments are the same JavaScript object.
export function unifyPatterns(left, right) {
  const graph = new TypePatternGraph();
  const a = importOperand(graph, left);
  const b = importOperand(graph, right);
  graph.unify("pattern-intersection", a, b);

  // Read back reachable representatives without identifying equal subgraphs.
  const ids = new Map([[graph.find(a), 0]]);
  const nodes = [];
  for (const id of ids.keys()) {
    const edges = [];
    for (const [label, targets] of Object.entries(graph.edges[id])) {
      const dest = graph.find(targets[0]);
      if (targets.some(t => graph.find(t) !== dest)) {
        throw new Error(`Unresolved pattern edge '${label}' at node ${id}`);
      }
      if (!ids.has(dest)) ids.set(dest, ids.size);
      edges.push([label, ids.get(dest)]);
    }
    nodes.push([kinds.get(graph.get_pattern(id).pattern), edges]);
  }
  return nodes;
}

// Closed nodes are compared by kind, labels and successor classes.
export function minimizePattern(plist) {
  return quotientGraph(checkedPropertyList(plist));
}

// Reindex only. Mark on first visit, so back edges never unfold a cycle.
export function canonicalizePlistOrder(plist, rootId = 0) {
  return orderGraph(checkedPropertyList(plist), rootId);
}

// The quotient already has checked, UTF-8 sorted edges.
export function patternNormalForm(plist) {
  return orderGraph(minimizePattern(plist), 0);
}
