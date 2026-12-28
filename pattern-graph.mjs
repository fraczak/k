// Finite deterministic labeled graphs. The caller supplies the node alphabet
// and puts outgoing edges in a consistent label order before refinement.
export function partition(nodes, isRigid) {
  const initial = new Map();
  let classes = nodes.map(([kind, edges], id) => {
    const key = isRigid(kind) ? id : JSON.stringify([kind, edges.map(([label]) => label)]);
    if (!initial.has(key)) initial.set(key, initial.size);
    return initial.get(key);
  });
  let count = initial.size;
  while (count < nodes.length) {
    const groups = new Map();
    classes = nodes.map(([, edges], id) => {
      const key = JSON.stringify([classes[id], ...edges.map(([, target]) => classes[target])]);
      if (!groups.has(key)) groups.set(key, groups.size);
      return groups.get(key);
    });
    if (groups.size === count) break;
    count = groups.size;
  }

  return classes;
}

// Runtime pattern variables and open nodes carry identity. A live layout can
// also contain opaque leaves whose kind includes the complete host type ID.
export function quotientGraph(nodes) {
  const classes = partition(nodes, kind =>
    kind === "any" || kind === "open-product" || kind === "open-union");
  const quotient = [];
  nodes.forEach(([kind, edges], id) => {
    quotient[classes[id]] ??= [kind, edges.map(([label, target]) => [label, classes[target]])];
  });
  return quotient;
}

// Index reachable nodes by first visit. A supplied comparator is needed
// only when the caller has not yet ordered the edges.
export function orderGraph(nodes, rootId, compareLabels) {
  if (!Number.isInteger(rootId) || !nodes[rootId]) throw new Error("Invalid pattern root");
  const ids = new Map();
  const ordered = [];
  const stack = [rootId];
  while (stack.length) {
    const id = stack.pop();
    if (ids.has(id)) continue;
    ids.set(id, ids.size);
    const [kind, outgoing] = nodes[id];
    const edges = compareLabels ? [...outgoing].sort(([a], [b]) => compareLabels(a, b)) : outgoing;
    ordered.push([kind, edges]);
    for (let i = edges.length - 1; i >= 0; i--) stack.push(edges[i][1]);
  }
  return ordered.map(([kind, edges]) => {
    return [kind, edges.map(([label, target]) => [label, ids.get(target)])];
  });
}
