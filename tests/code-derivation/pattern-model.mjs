// Independent finite model. Run with --exhaustive for both labels.
import assert from "node:assert/strict";
import { unifyPatterns, minimizePattern, canonicalizePlistOrder } from "../../codecs/runtime/pattern-operations.mjs";
import { exportPatternGraph } from "../../codecs/runtime/codec.mjs";
import { patternToPropertyList } from "../../codecs/runtime/pattern-json.mjs";
import { getCompressed, TypePatternGraph } from "../../typing.mjs";
import codes from "../../codes.mjs";
import { intersectPatterns } from "../../run.mjs";

// Saturate root and matching-edge equations by rescanning equivalence classes.
function solve(left, right) {
  const offset = left.length;
  const nodes = left.concat(right.map(([kind, edges]) =>
    [kind, edges.map(([label, id]) => [label, offset + id])]));
  const classes = nodes.map((_, i) => i);
  classes[offset] = 0;
  let changed;
  do {
    changed = false;
    for (const rep of new Set(classes)) {
      const seen = new Map();
      for (const [i, [, edges]] of nodes.entries()) {
        if (classes[i] !== rep) continue;
        for (const [label, target] of edges) {
          if (!seen.has(label)) seen.set(label, target);
          const a = classes[seen.get(label)];
          const b = classes[target];
          if (a === b) continue;
          for (const [j, value] of classes.entries()) if (value === b) classes[j] = a;
          changed = true;
        }
      }
    }
  } while (changed);

  const reps = [...new Set(classes)];
  const result = [];
  for (const rep of reps) {
    const group = nodes.filter(([kind], i) => classes[i] === rep && kind !== "any");
    const kinds = new Set(group.map(([kind]) => kind.split("-")[1]));
    if (kinds.size > 1) return null;
    const edges = new Map(group.flatMap(([, fields]) =>
      fields.map(([label, target]) => [label, reps.indexOf(classes[target])])));
    const fixed = group.filter(([kind]) => kind.startsWith("closed-"));
    if (fixed.some(([, fields]) => fields.length !== edges.size)) return null;
    const kind = group.length ? (fixed.length ? "closed-" : "open-") + [...kinds][0] : "any";
    result.push([kind, [...edges]]);
  }
  return result;
}

// Check a candidate pair by exploring its synchronized unfolding. Variables
// and open nodes are equal only to themselves in this one graph.
function equivalent(nodes, a, b, seen = new Set()) {
  if (a === b) return true;
  const key = a * nodes.length + b;
  if (seen.has(key)) return true;
  seen.add(key);
  const [kind, edges] = nodes[a];
  const [other, fields] = nodes[b];
  if (kind !== other || !kind.startsWith("closed-") || edges.length !== fields.length) return false;
  const targets = new Map(fields);
  return edges.every(([label, child]) =>
    targets.has(label) && equivalent(nodes, child, targets.get(label), seen));
}

// Number by recursive first visit. With merge enabled, reuse the first
// equivalent node instead of computing a partition.
function ordered(nodes, merge) {
  const visited = [];
  const result = [];
  function visit(id) {
    const known = visited.findIndex(old => merge ? equivalent(nodes, old, id) : old === id);
    if (known >= 0) return known;
    const [kind, edges] = nodes[id];
    const next = visited.push(id) - 1;
    result.push([kind, []]);
    for (const [label, child] of [...edges].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
      result[next][1].push([label, visit(child)]);
    }
    return next;
  }
  visit(0);
  return result;
}

// Compiler compaction may give a closed subgraph a canonical name.
// Expanding the result must recover the same quotient at the root.
function checkCompiler(nodes) {
  const syntax = {
    any: "(...)", "open-product": "{...}", "open-union": "<...>",
    "closed-product": "{}", "closed-union": "<>"
  };
  const graph = new TypePatternGraph(codes.register, codes.find);
  for (const [kind] of nodes) graph.addNewNode({ pattern: syntax[kind] });
  nodes.forEach(([, edges], i) => {
    for (const [label, target] of edges) graph.edges[i][label] = [target];
  });
  const { typePatternGraph, remapping } = getCompressed(graph);
  const expected = ordered(nodes, true);
  assert.equal(new Set(Object.values(remapping)).size, expected.length);
  assert.deepEqual(patternToPropertyList(exportPatternGraph(typePatternGraph, remapping[0])), expected);
}

const exhaustive = process.argv.includes("--exhaustive");
function choices(n) {
  const variants = [["any", []]];
  for (const kind of ["open-product", "open-union", "closed-product", "closed-union"]) {
    for (let a = -1; a < n; a++) {
      for (let b = -1; b < (exhaustive ? n : 0); b++) {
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
assert.equal(shapes.length, exhaustive ? 757 : 61);
const original = structuredClone(shapes);
let accepted = 0;
for (const a of shapes) {
  checkCompiler(a);
  for (const b of shapes) {
    try {
      const expected = solve(a, b);
      if (expected === null) {
        assert.throws(() => unifyPatterns(a, b), /Unification rule .*\n - Cannot unify/);
        if (!exhaustive) assert.equal(intersectPatterns(a, b), null);
        continue;
      }
      const solved = unifyPatterns(a, b);
      assert.deepEqual(canonicalizePlistOrder(solved), ordered(expected, false));
      const minimal = ordered(expected, true);
      assert.deepEqual(canonicalizePlistOrder(minimizePattern(solved)), minimal);
      if (!exhaustive) assert.deepEqual(ordered(intersectPatterns(a, b), true), minimal);
      accepted++;
    } catch (cause) {
      throw new Error(`Pattern pair ${JSON.stringify([a, b])}`, { cause });
    }
  }
}
assert.deepEqual(shapes, original);
console.log(`${shapes.length ** 2} pattern pairs, ${accepted} solutions agree with the model`);
