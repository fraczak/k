/**
 * K pattern graph runtime helpers.
 */

import { Value, isProduct, isVariant, setOwnField } from "../../Value.mjs";
import { STRING_PATTERN_PROPERTY_LIST } from "./core-pattern.mjs";
import { TypePatternGraph } from "../../TypePatternGraph.mjs";
import { getCompressed } from "../../typing.mjs";
import { finalize as finalizeCodes } from "../../codes.mjs";
import {
  NAME_TO_NODE_KIND,
  PATTERN_KIND,
  compareLabels,
  isClosedPlist,
  patternToPropertyList,
  propertyListToPattern
} from "./pattern-json.mjs";

const NODE_KIND = Object.freeze({
  ANY: 0,
  OPEN_PRODUCT: 1,
  OPEN_UNION: 2,
  CLOSED_PRODUCT: 3,
  CLOSED_UNION: 4
});

function getNodeKindFromType(typeInfo) {
  switch (typeInfo.code) {
    case "product":
      return NODE_KIND.CLOSED_PRODUCT;
    case "union":
      return NODE_KIND.CLOSED_UNION;
    case "ref":
      throw new Error("Unexpected unresolved ref in closed pattern derivation");
    default:
      throw new Error(`Unsupported type code: ${typeInfo.code}`);
  }
}

function isProductKind(kind) {
  return kind === NODE_KIND.CLOSED_PRODUCT || kind === NODE_KIND.OPEN_PRODUCT;
}

// The pattern with these nodes. Its symbols are the labels of all edges, in wire order.
function patternOfNodes(nodes) {
  const dictionary = [...new Set(nodes.flatMap(({ edges }) => edges.map(({ label }) => label)))].sort(compareLabels);
  const symbolIds = new Map(dictionary.map((label, index) => [label, index]));
  return {
    dictionary,
    nodes: nodes.map(({ kind, edges }) => ({
      kind,
      edges: edges
        .map(({ label, target }) => ({ label, symbolId: symbolIds.get(label), target }))
        .sort((a, b) => a.symbolId - b.symbolId)
    }))
  };
}

function resolveConcreteType(typeInfo, resolveType) {
  if (typeof typeInfo === "string") {
    const resolved = resolveType(typeInfo);
    if (!resolved) throw new Error(`Unknown type: ${typeInfo}`);
    return resolved;
  }
  if (!typeInfo || typeof typeInfo !== "object") {
    throw new Error(`Invalid type info: ${typeInfo}`);
  }
  if (typeInfo.code === "ref") {
    return resolveConcreteType(typeInfo.ref, resolveType);
  }
  return typeInfo;
}

function deriveClosedPattern(rootTypeName, rootTypeInfo, resolveType) {
  const keyToId = new Map();
  const nodes = [];

  function visit(typeName, typeInfo) {
    const key = typeName || JSON.stringify(typeInfo);
    if (keyToId.has(key)) return keyToId.get(key);

    const concrete = resolveConcreteType(typeInfo ?? typeName, resolveType);
    const nodeId = nodes.length;
    keyToId.set(key, nodeId);
    const node = { kind: getNodeKindFromType(concrete), edges: [] };
    nodes.push(node);

    const edgeMap = concrete[concrete.code];
    for (const label of Object.keys(edgeMap).sort()) {
      const refName = edgeMap[label];
      const targetInfo = resolveConcreteType(refName, resolveType);
      node.edges.push({ label, target: visit(refName, targetInfo) });
    }

    return nodeId;
  }

  visit(rootTypeName, rootTypeInfo);
  return collapseClosedNodes(patternOfNodes(nodes));
}

function exportPatternGraph(typePatternGraph, rootPatternId, outputPatternId = null) {
  const tpg = typePatternGraph;
  const nodes = [];
  const exported = new Map();

  function addNode(key, kind, labels, exportTarget) {
    const id = nodes.length;
    exported.set(key, id);
    const node = { kind, edges: [] };
    nodes.push(node);
    for (const label of labels.sort()) {
      node.edges.push({ label, target: exportTarget(label) });
    }
    return id;
  }

  function exportFromType(typeName) {
    const key = `type:${typeName}`;
    if (exported.has(key)) return exported.get(key);

    const typeInfo = tpg.findCode(typeName);
    if (!typeInfo || !typeInfo.code) {
      throw new Error(`Unknown type while exporting pattern graph: ${typeName}`);
    }

    const kind = typeInfo.code === "product" ? NODE_KIND.CLOSED_PRODUCT : NODE_KIND.CLOSED_UNION;
    const edgeMap = typeInfo[typeInfo.code] || {};
    return addNode(key, kind, Object.keys(edgeMap), (label) => {
      const target = edgeMap[label];
      return typeof target === "string" ? exportFromType(target) : exportFromPattern(target);
    });
  }

  function exportFromPattern(patternId) {
    const repId = tpg.find(patternId);
    const key = `pattern:${repId}`;
    if (exported.has(key)) return exported.get(key);

    const pattern = tpg.get_pattern(repId);
    if (!pattern) {
      throw new Error(`Unknown pattern node ${patternId}`);
    }

    if (pattern.pattern === "type") {
      return exportFromType(pattern.type);
    }
    if (pattern.pattern === "()") {
      throw new Error("Pattern node '()' is not supported by the binary format");
    }

    const kind = NAME_TO_NODE_KIND[PATTERN_KIND[pattern.pattern]];
    if (kind === undefined) {
      throw new Error(`Unsupported pattern node kind '${pattern.pattern}'`);
    }

    const edgeMap = tpg.edges[repId] || {};
    return addNode(key, kind, Object.keys(edgeMap), (label) => {
      const dests = Array.from(new Set((edgeMap[label] || []).map((dst) => tpg.find(dst))));
      if (dests.length !== 1) {
        throw new Error(`Pattern edge '${label}' from node ${repId} must have exactly one destination`);
      }
      return exportFromPattern(dests[0]);
    });
  }

  if (outputPatternId == null) {
    exportFromPattern(rootPatternId);
  } else {
    // A joint root keeps shared input/output representatives in one property list.
    const roots = { input: rootPatternId, output: outputPatternId };
    addNode("root", NODE_KIND.CLOSED_PRODUCT, Object.keys(roots), (label) => exportFromPattern(roots[label]));
  }
  return collapseClosedNodes(patternOfNodes(nodes));
}

function normalizePattern(pattern) {
  const dictionary = [...new Set(pattern.dictionary)].sort();
  const symbolIds = new Map(dictionary.map((label, index) => [label, index]));
  const nodes = pattern.nodes.map((node, index) => {
    const edges = (node.edges || []).map((edge) => {
      const label = edge.label ?? dictionary[edge.symbolId];
      if (label == null) {
        throw new Error(`Pattern node ${index} references unknown symbol`);
      }
      return {
        label,
        symbolId: symbolIds.get(label),
        target: edge.target
      };
    }).sort((a, b) => a.symbolId - b.symbolId);

    for (let i = 1; i < edges.length; i++) {
      if (edges[i - 1].symbolId === edges[i].symbolId) {
        throw new Error(`Duplicate edge label in pattern node ${index}`);
      }
    }

    if (node.kind === NODE_KIND.ANY && edges.length > 0) {
      throw new Error("Pattern node (...) cannot have outgoing edges");
    }

    return { kind: node.kind, edges };
  });

  return { dictionary, nodes };
}

function collapseClosedNodes(pattern) {
  const { nodes } = normalizePattern(pattern);
  const representative = nodes.map((_, index) => index);
  const done = new Set();
  const active = new Set();
  const cyclic = new Set();
  const canonicalClosed = new Map();

  // Collapse finite closed subtrees from the leaves up. Open nodes keep identity,
  // and recursive closed nodes are preserved because they are not value-tree leaves.
  function visit(nodeId) {
    if (done.has(nodeId)) return;
    if (active.has(nodeId)) {
      const path = [...active];
      for (const id of path.slice(path.indexOf(nodeId))) cyclic.add(id);
      return;
    }

    active.add(nodeId);
    const { kind, edges } = nodes[nodeId];
    for (const edge of edges) {
      visit(edge.target);
    }
    active.delete(nodeId);

    if ((kind === NODE_KIND.CLOSED_PRODUCT || kind === NODE_KIND.CLOSED_UNION) && !cyclic.has(nodeId)) {
      const key = JSON.stringify([kind, edges.map((edge) => [edge.label, representative[edge.target]])]);
      if (canonicalClosed.has(key)) {
        representative[nodeId] = canonicalClosed.get(key);
      } else {
        canonicalClosed.set(key, nodeId);
      }
    }
    done.add(nodeId);
  }

  visit(0);

  const discovered = [];
  const assigned = new Map();

  function assign(oldNodeId) {
    const repId = representative[oldNodeId];
    if (assigned.has(repId)) return assigned.get(repId);

    const newNodeId = discovered.length;
    assigned.set(repId, newNodeId);
    const { kind, edges } = nodes[repId];
    const newNode = { kind };
    discovered.push(newNode);
    newNode.edges = edges.map(({ label, target }) => ({ label, target: assign(target) }));
    return newNodeId;
  }

  assign(0);
  return patternOfNodes(discovered);
}

function createLocalCodeRepository() {
  const repository = {};

  function registerCodeDef(newCodes) {
    const { codes, representatives } = finalizeCodes(newCodes);
    Object.assign(repository, codes);
    return representatives;
  }

  function findCode(codeName) {
    return JSON.parse(JSON.stringify(repository[codeName] || { code: "undefined" }));
  }

  return { registerCodeDef, findCode };
}

function newPatternGraph() {
  const { registerCodeDef, findCode } = createLocalCodeRepository();
  return new TypePatternGraph(registerCodeDef, findCode);
}

const KIND_PATTERN = Object.fromEntries(
  Object.entries(PATTERN_KIND).map(([pattern, kind]) => [kind, pattern])
);

export function addPropertyListToPatternGraph(graph, propertyList) {
  const nodes = propertyList.map(([kind]) =>
    graph.addNewNode({ pattern: KIND_PATTERN[kind] })
  );

  propertyList.forEach(([, edges], nodeIndex) => {
    for (const [label, target] of edges) {
      graph.edges[nodes[nodeIndex]][label] = [nodes[target]];
    }
  });

  return nodes[0];
}

function compressedPropertyList(graph, root) {
  const { typePatternGraph, remapping } = getCompressed(graph);
  return patternToPropertyList(exportPatternGraph(typePatternGraph, remapping[root]));
}

function canonicalizePattern(pattern) {
  const graph = newPatternGraph();
  const collapsed = normalizePattern(collapseClosedNodes(pattern));
  const root = addPropertyListToPatternGraph(graph, patternToPropertyList(collapsed));
  return propertyListToPattern(compressedPropertyList(graph, root));
}

function singletonMatchesPattern(singleton, pattern) {
  const mapped = new Map();

  function visit(patternNodeId, singletonNodeId) {
    if (mapped.has(patternNodeId)) return mapped.get(patternNodeId) === singletonNodeId;
    mapped.set(patternNodeId, singletonNodeId);

    const [patternKind, patternEdges] = pattern[patternNodeId];
    const [singletonKind, singletonEdges] = singleton[singletonNodeId];
    if (patternKind === "any") return true;
    if (patternKind.replace("open-", "closed-") !== singletonKind) return false;
    if (patternKind === singletonKind && patternEdges.length !== singletonEdges.length) return false;

    const singletonTargets = new Map(singletonEdges);
    return patternEdges.every(([label, target]) =>
      singletonTargets.has(label) && visit(target, singletonTargets.get(label))
    );
  }

  return visit(0, 0);
}

function intersectPropertyListPatterns(left, right) {
  if (!left || left.length === 0) return right;
  if (!right || right.length === 0) return left;
  if (left[0]?.[0] === "any") return right;
  if (right[0]?.[0] === "any") return left;
  if (left === right) return left;

  if (isClosedPlist(left) && singletonMatchesPattern(left, right)) return left;
  if (isClosedPlist(right) && singletonMatchesPattern(right, left)) return right;
  if (JSON.stringify(left) === JSON.stringify(right)) return left;

  const graph = newPatternGraph();
  const leftRoot = addPropertyListToPatternGraph(graph, patternToPropertyList(propertyListToPattern(left)));
  const rightRoot = addPropertyListToPatternGraph(graph, patternToPropertyList(propertyListToPattern(right)));

  graph.unify("pattern-intersection", leftRoot, rightRoot);
  return compressedPropertyList(graph, graph.find(leftRoot));
}

// Keep the recursive string schema at literal positions, including empty
// strings. The refinement graph uses node references instead of indices.
const stringNodes = propertyListToPattern(STRING_PATTERN_PROPERTY_LIST).nodes;
for (const node of stringNodes) {
  for (const edge of node.edges) edge.target = stringNodes[edge.target];
}

// The pattern of a graph of nodes whose edges refer to the target nodes themselves.
function patternOfNodeGraph(root) {
  const ids = new Map([[root, 0]]);
  const nodes = [];
  for (const { kind, edges } of ids.keys()) {
    nodes.push({
      kind,
      edges: edges.map(({ label, target }) => {
        if (!ids.has(target)) ids.set(target, ids.size);
        return { label, target: ids.get(target) };
      })
    });
  }
  return patternOfNodes(nodes);
}

function sameLabels(labels, expected) {
  return labels.length === expected.length && labels.every((label, index) => label === expected[index]);
}

// The labels of products that all have the same fields.
function commonLabels(values) {
  const [expected, ...others] = values.map((value) => Object.keys(value.product).sort());
  if (!others.every((labels) => sameLabels(labels, expected))) {
    throw new Error("Cannot refine shared product pattern: observed incompatible shapes");
  }
  return expected;
}

function synthesizeClosed(values) {
  if (values.length === 0) {
    return { kind: NODE_KIND.ANY, edges: [] };
  }

  if (values.every(value => value.pattern === STRING_PATTERN_PROPERTY_LIST)) {
    return stringNodes[0];
  }

  if (values.every(isProduct)) {
    return {
      kind: NODE_KIND.CLOSED_PRODUCT,
      edges: commonLabels(values).map((label) => ({ label, target: synthesizeClosed(fieldValues(values, label)) }))
    };
  }
  if (!values.every(isVariant)) {
    throw new Error("Cannot refine pattern from mixed product/union values");
  }
  const tags = [...new Set(values.map((value) => value.tag))].sort(compareLabels);
  return {
    kind: NODE_KIND.OPEN_UNION,
    edges: tags.map((label) => ({ label, target: synthesizeClosed(fieldValues(values, label)) }))
  };
}

// The values below `label` in products, or in variants, that have it.
function fieldValues(values, label) {
  return isProduct(values[0])
    ? values.map((value) => value.product[label])
    : values.filter((value) => value.tag === label).map((value) => value.value);
}

function nodeOfPattern(pattern, nodeId) {
  const node = pattern.nodes[nodeId];
  if (!node) {
    throw new Error(`Unknown pattern node ${nodeId}`);
  }
  return node;
}

// The values that `value` has at each node of `pattern`.
function collectOccurrences(pattern, value) {
  const occurrences = pattern.nodes.map(() => []);
  const stack = [[0, value]];

  while (stack.length > 0) {
    const [nodeId, current] = stack.pop();
    const { kind, edges } = nodeOfPattern(pattern, nodeId);
    occurrences[nodeId].push(current);

    if (isProductKind(kind)) {
      if (!isProduct(current)) {
        throw new Error(`Expected Product for pattern node ${nodeId}`);
      }
      const { product } = current;
      if (kind === NODE_KIND.CLOSED_PRODUCT) {
        const labels = Object.keys(product).sort();
        if (!sameLabels(labels, edges.map(({ label }) => label))) {
          throw new Error(`Closed product pattern does not match value fields [${labels.join(", ")}]`);
        }
      }
      for (const { label } of edges) {
        if (!Object.hasOwn(product, label)) {
          throw new Error(`Open product pattern is missing required field '${label}'`);
        }
      }
      for (const { label, target } of [...edges].reverse()) {
        stack.push([target, product[label]]);
      }
    } else if (kind !== NODE_KIND.ANY) {
      if (!isVariant(current)) {
        throw new Error(`Expected Variant for pattern node ${nodeId}`);
      }
      const edge = edges.find(({ label }) => label === current.tag);
      if (edge) {
        stack.push([edge.target, current.value]);
      } else if (kind === NODE_KIND.CLOSED_UNION) {
        throw new Error(`Unexpected variant tag '${current.tag}' for closed union pattern`);
      }
    }
  }
  return occurrences;
}

function refinePatternForValue(pattern, value, { preserveOpenProducts = false } = {}) {
  const base = normalizePattern(pattern);
  const occurrences = collectOccurrences(base, value);
  const refined = new Map();

  function refine(nodeId) {
    if (refined.has(nodeId)) return refined.get(nodeId);
    const { kind, edges } = base.nodes[nodeId];
    const values = occurrences[nodeId];
    if (kind === NODE_KIND.ANY) {
      const synthesized = synthesizeClosed(values);
      refined.set(nodeId, synthesized);
      return synthesized;
    }

    const result = { kind, edges: [] };
    refined.set(nodeId, result);
    const targets = new Map(edges.map(({ label, target }) => [label, target]));
    let labels = [...targets.keys()];
    if (isProductKind(kind)) {
      if (!preserveOpenProducts) result.kind = NODE_KIND.CLOSED_PRODUCT;
      if (values.length > 0) labels = commonLabels(values);
    } else {
      labels = [...new Set([...labels, ...values.map((value) => value.tag)])].sort(compareLabels);
    }
    result.edges = labels.map((label) => ({
      label,
      target: targets.has(label) ? refine(targets.get(label)) : synthesizeClosed(fieldValues(values, label))
    }));
    return result;
  }

  return canonicalizePattern(patternOfNodeGraph(refine(0)));
}

function coerceValueForPattern(pattern, value) {
  const base = normalizePattern(pattern);
  const result = { value };
  const stack = [[0, value, result, "value"]];

  while (stack.length > 0) {
    const [nodeId, current, parent, key] = stack.pop();
    const { kind, edges } = nodeOfPattern(base, nodeId);

    if (isProductKind(kind)) {
      const source = isVariant(current) ? Value.product({ [current.tag]: current.value }) : current;
      if (!isProduct(source)) {
        throw new Error(`Expected Product for pattern node ${nodeId}`);
      }
      const targets = new Map(edges.map(({ label, target }) => [label, target]));
      const product = {};
      setOwnField(parent, key, Value.product(product));
      const entries = Object.entries(source.product);
      for (const [label, child] of entries) {
        setOwnField(product, label, child);
      }
      for (const [label, child] of entries.reverse()) {
        if (targets.has(label)) stack.push([targets.get(label), child, product, label]);
      }
    } else if (kind !== NODE_KIND.ANY) {
      if (!isVariant(current)) {
        throw new Error(`Expected Variant for pattern node ${nodeId}`);
      }
      const variant = Value.variant(current.tag, current.value);
      setOwnField(parent, key, variant);
      const edge = edges.find(({ label }) => label === current.tag);
      if (edge) stack.push([edge.target, current.value, variant, "value"]);
    }
  }

  return result.value;
}

export { deriveClosedPattern, exportPatternGraph, refinePatternForValue, coerceValueForPattern, canonicalizePattern, intersectPropertyListPatterns, NODE_KIND };
export default { deriveClosedPattern, exportPatternGraph, refinePatternForValue, coerceValueForPattern, canonicalizePattern, intersectPropertyListPatterns, NODE_KIND };
