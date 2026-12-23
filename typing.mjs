import { TypePatternGraph } from "./TypePatternGraph.mjs";

function getCompressed(typePatternGraph) {
  const emptyGraph = () => new TypePatternGraph(typePatternGraph.registerCodeDef, typePatternGraph.findCode);
  const rootPatternIds = (graph) => graph.patterns.nodes.map((x, i) => i).filter((i) => graph.find(i) == i);

  const newTypePatternGraph = emptyGraph();
  const renamedRoots = {};
  for (const oldId of rootPatternIds(typePatternGraph)) {
    renamedRoots[oldId] = newTypePatternGraph.importPattern(typePatternGraph.get_pattern(oldId));
  }
  typePatternGraph.copyEdges(newTypePatternGraph, renamedRoots, (dst) => renamedRoots[typePatternGraph.find(dst)]);
  newTypePatternGraph.turnSingletonPatternsIntoCodes();

  const equivalence = rootPatternIds(newTypePatternGraph).reduce( (equivalence,i) => {
    const pattern = newTypePatternGraph.get_pattern(i);
    switch (pattern.pattern) {
      case 'type':
      case '(...)':
      case '{...}':
      case '<...>':
        equivalence.push([i]);
        break; 
      default:
        equivalence[0].push(i);
    };
    return equivalence;
  }, [[]]).filter(x => x.length > 0);

  const reps = equivalence.reduce( (reps,eqClass) => {
    eqClass.forEach( x => reps[x] = eqClass);
    return reps;
  }, {});
  
  const areDifferent = (i1,i2) => {
    const p1 = newTypePatternGraph.get_pattern(i1);
    const p2 = newTypePatternGraph.get_pattern(i2);
    if (p1.pattern != p2.pattern) return true;
    const e1 = newTypePatternGraph.edges[i1];
    const e2 = newTypePatternGraph.edges[i2];
    if (Object.keys(e1).length != Object.keys(e2).length) return true;
    for (const lab in e1) {
      if (!Object.hasOwn(e2, lab)) return true;
      const dests1 = Object.values(e1[lab])[0];
      const dests2 = Object.values(e2[lab])[0];
      if (reps[dests1] != reps[dests2]) return true;
    }
    return false;
  }
  let changed = true;
  while (changed) {
    changed = false;
    const equivalenceSize = equivalence.length;
    for (let eqClassPos = 0; eqClassPos < equivalenceSize; eqClassPos++) {
      const eqClass = equivalence[eqClassPos];
      const oldClass = [eqClass[0]];
      const newClass = [];
      for (let i = 1; i < eqClass.length; i++) {
        if (areDifferent(oldClass[0],eqClass[i])) {
          newClass.push(eqClass[i]);
        } else {
          oldClass.push(eqClass[i]);
        }
      }
      if (newClass.length > 0) {
        changed = true;
        equivalence.push(newClass);
        equivalence[eqClassPos] = oldClass;
        for (const i of newClass) {
          reps[i] = newClass;
        }
        for (const i of oldClass) {
          reps[i] = oldClass;
        }
      }
    }
  }

  const compressedTypePatternGraph = emptyGraph();
  const newIds = {};
  for (const [oldId] of equivalence) {
    newIds[oldId] = compressedTypePatternGraph.importPattern(newTypePatternGraph.get_pattern(oldId));
  }
  const compressedId = (id) => newIds[reps[newTypePatternGraph.find(id)][0]];
  newTypePatternGraph.copyEdges(compressedTypePatternGraph, newIds, compressedId);

  const remapping = {};
  for (let id = 0; id < typePatternGraph.patterns.nodes.length; id++) {
    remapping[id] = compressedId(renamedRoots[typePatternGraph.find(id)]);
  }
  
  return {typePatternGraph: compressedTypePatternGraph, remapping};
}

export { TypePatternGraph, getCompressed };
export default { TypePatternGraph, getCompressed };
