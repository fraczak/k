import { TypePatternGraph } from "./TypePatternGraph.mjs";
import { partition } from "./pattern-graph.mjs";

function getCompressed(typePatternGraph) {
  const newTypePatternGraph = new TypePatternGraph(typePatternGraph.registerCodeDef, typePatternGraph.findCode);

  const rootPatternIds = typePatternGraph.patterns.nodes
    .map((x, i) => i)
    .filter((i) => typePatternGraph.find(i) == i);

  const renamedRoots = {};
  for (const oldId of rootPatternIds) {
    const pattern = typePatternGraph.get_pattern(oldId);
    renamedRoots[oldId] = (pattern.pattern == "type")
      ? newTypePatternGraph.getTypeId(pattern.type)
      : newTypePatternGraph.patterns.addNewNode(pattern);
  }

  for (const oldId of rootPatternIds) {
    const newId = renamedRoots[oldId];
    const pattern = typePatternGraph.get_pattern(oldId);
    if (pattern.pattern == "type") {
      continue;
    }
    const edges = typePatternGraph.edges[oldId];
    newTypePatternGraph.edges[newId] = Object.create(null);
    for (const lab in edges) {
      const mapped = [];
      const seen = new Set();
      for (const dst of edges[lab]) {
        const mappedId = renamedRoots[typePatternGraph.find(dst)];
        if (!seen.has(mappedId)) {
          seen.add(mappedId);
          mapped.push(mappedId);
        }
      }
      newTypePatternGraph.edges[newId][lab] = mapped;
    }
  }

  const renamed = {};
  for (let id = 0; id < typePatternGraph.patterns.nodes.length; id++) {
    renamed[id] = renamedRoots[typePatternGraph.find(id)];
  }

  newTypePatternGraph.turnSingletonPatternsIntoCodes();

  // Registration redirects closed children to named representatives.
  // Resolve *every edge* before partitioning, including those of parents
  // with open descendants, which were not registered themselves.
  const graph = newTypePatternGraph;
  const roots = graph.patterns.nodes.map((_, i) => i).filter(i => graph.find(i) === i);
  const index = new Map(roots.map((id, i) => [id, i]));
  const position = id => index.get(graph.find(id));
  const nodes = roots.map(id => {
    const kind = graph.get_pattern(id).pattern;
    if (kind === "type") return [kind, []];
    const fields = graph.edges[id];
    const edges = Object.keys(fields).sort().map(label => {
      const targets = fields[label];
      const target = position(targets[0]);
      if (targets.some(t => position(t) !== target)) {
        throw new Error(`Unresolved pattern edge '${label}' at node ${id}`);
      }
      return [label, target];
    });
    return [kind, edges];
  });
  const classes = partition(nodes, kind => kind !== "{}" && kind !== "<>");
  const result = new TypePatternGraph(graph.registerCodeDef, graph.findCode);
  const ids = [];
  const representatives = [];
  roots.forEach((id, i) => {
    const group = classes[i];
    if (ids[group] != null) return;
    const pattern = graph.get_pattern(id);
    ids[group] = pattern.pattern === "type"
      ? result.getTypeId(pattern.type)
      : result.addNewNode(pattern);
    representatives[group] = i;
  });
  representatives.forEach((i, group) => {
    for (const [label, target] of nodes[i][1]) {
      result.edges[ids[group]][label] = [ids[classes[target]]];
    }
  });

  const remapping = {};
  for (const id in renamed) {
    remapping[id] = ids[classes[position(renamed[id])]];
  }
  return { typePatternGraph: result, remapping };
}

export { TypePatternGraph, getCompressed };
export default { TypePatternGraph, getCompressed };
