// All reachable structural graphs on one or two nodes. Preserve the
// reverse edge order in the two-label mode to exercise canonicalization.
export function patternShapes(twoLabels = false) {
  function choices(n) {
    const variants = [["any", []]];
    for (const kind of ["open-product", "open-union", "closed-product", "closed-union"]) {
      for (let a = -1; a < n; a++) {
        for (let b = -1; b < (twoLabels ? n : 0); b++) {
          variants.push([kind, [["b", b], ["a", a]].filter(([, id]) => id >= 0)]);
        }
      }
    }
    return variants;
  }

  const shapes = choices(1).map(node => [node]);
  const two = choices(2);
  for (const root of two) {
    if (!root[1].some(([, id]) => id === 1)) continue;
    for (const child of two) shapes.push([root, child]);
  }
  return shapes;
}

// Nodes 0 and 2 are equal. DFS reaches 2 while 0 is still active.
// Before minimization this discovers the unit before the v union.
// In the quotient the back edge returns immediately, reversing that order.
export function recursiveAlias() {
  const branch = (a, b) => ["closed-union", [["a", a], ["b", b]]];
  return [branch(1, 3), branch(2, 4), branch(1, 3),
    ["closed-product", []], ["closed-union", [["v", 3]]]];
}
