/**
 * K pattern graph runtime helpers.
 */

import { Value, composePattern, isProduct, isVariant, setOwnField, withPattern } from "../../Value.mjs";
import { STRING_PATTERN_PROPERTY_LIST } from "./core-pattern.mjs";
import { TypePatternGraph } from "../../TypePatternGraph.mjs";
import { getCompressed } from "../../typing.mjs";
import { finalize as finalizeCodes } from "../../codes.mjs";
import { patternToPropertyList, propertyListToPattern } from "./pattern-json.mjs";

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
      const targetId = visit(refName, targetInfo);
      node.edges.push({ label, target: targetId });
    }

    return nodeId;
  }

  visit(rootTypeName, rootTypeInfo);

  const dictionary = [...new Set(nodes.flatMap((node) => node.edges.map((edge) => edge.label)))].sort();
  const symbolIds = new Map(dictionary.map((label, index) => [label, index]));

  return collapseClosedNodes({
    dictionary,
    nodes: nodes.map((node) => ({
      kind: node.kind,
      edges: node.edges.map((edge) => ({
        symbolId: symbolIds.get(edge.label),
        label: edge.label,
        target: edge.target
      }))
    }))
  });
}

function exportPatternGraph(typePatternGraph, rootPatternId, outputPatternId = null) {
  const tpg = typePatternGraph;
  const cache = new Map();

  function exportFromType(typeName) {
    const key = `type:${typeName}`;
    if (cache.has(key)) return cache.get(key);

    const typeInfo = tpg.findCode(typeName);
    if (!typeInfo || !typeInfo.code) {
      throw new Error(`Unknown type while exporting pattern graph: ${typeName}`);
    }

    const node = {
      kind: typeInfo.code === "product" ? NODE_KIND.CLOSED_PRODUCT : NODE_KIND.CLOSED_UNION,
      edges: []
    };
    cache.set(key, node);

    const edgeMap = typeInfo[typeInfo.code] || {};
    for (const label of Object.keys(edgeMap).sort()) {
      node.edges.push({ label, target: exportAny(edgeMap[label]) });
    }
    return node;
  }

  function exportFromPattern(patternId) {
    const repId = tpg.find(patternId);
    const key = `pattern:${repId}`;
    if (cache.has(key)) return cache.get(key);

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

    const kind = (() => {
      switch (pattern.pattern) {
        case "(...)": return NODE_KIND.ANY;
        case "{...}": return NODE_KIND.OPEN_PRODUCT;
        case "<...>": return NODE_KIND.OPEN_UNION;
        case "{}": return NODE_KIND.CLOSED_PRODUCT;
        case "<>": return NODE_KIND.CLOSED_UNION;
        default:
          throw new Error(`Unsupported pattern node kind '${pattern.pattern}'`);
      }
    })();

    const node = { kind, edges: [] };
    cache.set(key, node);

    const edgeMap = tpg.edges[repId] || {};
    for (const label of Object.keys(edgeMap).sort()) {
      const dests = Array.from(new Set((edgeMap[label] || []).map((dst) => tpg.find(dst))));
      if (dests.length !== 1) {
        throw new Error(`Pattern edge '${label}' from node ${repId} must have exactly one destination`);
      }
      node.edges.push({ label, target: exportFromPattern(dests[0]) });
    }
    return node;
  }

  function exportAny(ref) {
    if (typeof ref === "string") {
      return exportFromType(ref);
    }
    return exportFromPattern(ref);
  }

  const input = exportFromPattern(rootPatternId);
  // A joint root keeps shared input/output representatives in one property list.
  const rootNode = outputPatternId == null ? input : {
    kind: NODE_KIND.CLOSED_PRODUCT,
    edges: [
      { label: "input", target: input },
      { label: "output", target: exportFromPattern(outputPatternId) }
    ]
  };

  const discovered = [];
  const assigned = new Map();
  function assign(node) {
    if (assigned.has(node)) return;
    const id = discovered.length;
    assigned.set(node, id);
    discovered.push(node);
    const edges = [...node.edges].sort((a, b) => Buffer.compare(Buffer.from(a.label, "utf8"), Buffer.from(b.label, "utf8")));
    for (const edge of edges) {
      assign(edge.target);
    }
  }
  assign(rootNode);

  const dictionary = [...new Set(discovered.flatMap((node) => node.edges.map((edge) => edge.label)))].sort((a, b) =>
    Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"))
  );
  const symbolIds = new Map(dictionary.map((label, index) => [label, index]));

  return collapseClosedNodes({
    dictionary,
    nodes: discovered.map((node) => ({
      kind: node.kind,
      edges: [...node.edges]
        .sort((a, b) => symbolIds.get(a.label) - symbolIds.get(b.label))
        .map((edge) => ({
          label: edge.label,
          symbolId: symbolIds.get(edge.label),
          target: assigned.get(edge.target)
        }))
    }))
  });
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
  const base = normalizePattern(pattern);
  const { nodes } = base;
  const representative = nodes.map((_, index) => index);
  const state = new Array(nodes.length).fill("unseen");
  const cyclic = new Array(nodes.length).fill(false);
  const stack = [];
  const stackIndex = new Map();
  const canonicalClosed = new Map();

  // Collapse finite closed subtrees from the leaves up. Open nodes keep identity,
  // and recursive closed nodes are preserved because they are not value-tree leaves.
  function closedKey(node) {
    return JSON.stringify([
      node.kind,
      node.edges.map((edge) => [edge.label, representative[edge.target]])
    ]);
  }

  function visit(nodeId) {
    if (state[nodeId] === "done") return representative[nodeId];
    if (state[nodeId] === "visiting") {
      const cycleStart = stackIndex.get(nodeId);
      if (cycleStart != null) {
        for (let i = cycleStart; i < stack.length; i++) {
          cyclic[stack[i]] = true;
        }
      }
      return nodeId;
    }

    state[nodeId] = "visiting";
    stackIndex.set(nodeId, stack.length);
    stack.push(nodeId);
    const node = nodes[nodeId];
    for (const edge of node.edges) {
      visit(edge.target);
    }
    stack.pop();
    stackIndex.delete(nodeId);

    if ((node.kind === NODE_KIND.CLOSED_PRODUCT || node.kind === NODE_KIND.CLOSED_UNION) && !cyclic[nodeId]) {
      const key = closedKey(node);
      if (canonicalClosed.has(key)) {
        representative[nodeId] = canonicalClosed.get(key);
      } else {
        canonicalClosed.set(key, nodeId);
      }
    }

    state[nodeId] = "done";
    return representative[nodeId];
  }

  visit(0);

  const discovered = [];
  const assigned = new Map();

  function assign(oldNodeId) {
    const repId = representative[oldNodeId];
    if (assigned.has(repId)) return assigned.get(repId);

    const newNodeId = discovered.length;
    assigned.set(repId, newNodeId);
    const node = nodes[repId];
    const newNode = { kind: node.kind, edges: [] };
    discovered.push(newNode);
    newNode.edges = node.edges.map((edge) => ({
      label: edge.label,
      target: assign(edge.target)
    }));
    return newNodeId;
  }

  assign(0);

  const dictionary = [...new Set(discovered.flatMap((node) => node.edges.map((edge) => edge.label)))].sort((a, b) =>
    Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"))
  );
  const symbolIds = new Map(dictionary.map((label, index) => [label, index]));

  return {
    dictionary,
    nodes: discovered.map((node) => ({
      kind: node.kind,
      edges: node.edges
        .map((edge) => ({
          label: edge.label,
          symbolId: symbolIds.get(edge.label),
          target: edge.target
        }))
        .sort((a, b) => a.symbolId - b.symbolId)
    }))
  };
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

function addPropertyListToPatternGraph(graph, propertyList) {
  const kindToPattern = {
    any: "(...)",
    "open-product": "{...}",
    "open-union": "<...>",
    "closed-product": "{}",
    "closed-union": "<>"
  };
  const nodes = propertyList.map(([kind]) =>
    graph.addNewNode({ pattern: kindToPattern[kind] })
  );

  propertyList.forEach(([, edges], nodeIndex) => {
    for (const [label, target] of edges) {
      graph.edges[nodes[nodeIndex]][label] = [nodes[target]];
    }
  });

  return nodes[0];
}

function patternGraphFromPropertyList(propertyList) {
  const { registerCodeDef, findCode } = createLocalCodeRepository();
  const graph = new TypePatternGraph(registerCodeDef, findCode);
  addPropertyListToPatternGraph(graph, propertyList);
  return graph;
}

function compressPatternGraph(pattern) {
  const propertyList = patternToPropertyList(normalizePattern(pattern));
  return getCompressed(patternGraphFromPropertyList(propertyList));
}

function canonicalizePattern(pattern) {
  const collapsed = collapseClosedNodes(pattern);
  const compressed = compressPatternGraph(collapsed);
  return propertyListToPattern(patternToPropertyList(exportPatternGraph(compressed.typePatternGraph, compressed.remapping[0])));
}

function isSingletonPropertyList(propertyList) {
  return propertyList.every(([kind]) => kind === "closed-product" || kind === "closed-union");
}

function singletonMatchesPattern(singleton, pattern) {
  const mapped = new Map();
  const visiting = new Set();

  function visit(patternNodeId, singletonNodeId) {
    const mappedSingletonId = mapped.get(patternNodeId);
    if (mappedSingletonId != null) return mappedSingletonId === singletonNodeId;
    mapped.set(patternNodeId, singletonNodeId);

    const key = `${patternNodeId}|${singletonNodeId}`;
    if (visiting.has(key)) return true;
    visiting.add(key);

    const [patternKind, patternEdges] = pattern[patternNodeId];
    const [singletonKind, singletonEdges] = singleton[singletonNodeId];
    const singletonIsProduct = singletonKind === "closed-product";
    const singletonIsUnion = singletonKind === "closed-union";

    if (patternKind === "any") {
      visiting.delete(key);
      return true;
    }

    const patternIsProduct = patternKind === "open-product" || patternKind === "closed-product";
    const patternIsUnion = patternKind === "open-union" || patternKind === "closed-union";
    if ((patternIsProduct && !singletonIsProduct) || (patternIsUnion && !singletonIsUnion)) {
      visiting.delete(key);
      return false;
    }

    const singletonTargets = new Map(singletonEdges.map(([label, target]) => [label, target]));
    if (patternKind === "closed-product" || patternKind === "closed-union") {
      if (patternEdges.length !== singletonEdges.length) {
        visiting.delete(key);
        return false;
      }
    }

    for (const [label, patternTarget] of patternEdges) {
      const singletonTarget = singletonTargets.get(label);
      if (singletonTarget == null || !visit(patternTarget, singletonTarget)) {
        visiting.delete(key);
        return false;
      }
    }

    visiting.delete(key);
    return true;
  }

  return visit(0, 0);
}

function intersectPropertyListPatterns(left, right) {
  if (!left || left.length === 0) return right;
  if (!right || right.length === 0) return left;
  if (left[0]?.[0] === "any") return right;
  if (right[0]?.[0] === "any") return left;
  if (left === right) return left;

  if (isSingletonPropertyList(left) && singletonMatchesPattern(left, right)) return left;
  if (isSingletonPropertyList(right) && singletonMatchesPattern(right, left)) return right;
  if (JSON.stringify(left) === JSON.stringify(right)) return left;

  const { registerCodeDef, findCode } = createLocalCodeRepository();
  const graph = new TypePatternGraph(registerCodeDef, findCode);
  const leftRoot = addPropertyListToPatternGraph(graph, patternToPropertyList(propertyListToPattern(left)));
  const rightRoot = addPropertyListToPatternGraph(graph, patternToPropertyList(propertyListToPattern(right)));

  graph.unify("pattern-intersection", leftRoot, rightRoot);
  const root = graph.find(leftRoot);
  const compressed = getCompressed(graph);
  return patternToPropertyList(exportPatternGraph(compressed.typePatternGraph, compressed.remapping[root]));
}

// Bind the two roots together. An input occurrence can fix the layout
// of an output occurrence even when the evaluator erases all envelopes.
export function bindEnvelopePattern(signature, input) {
  const actual = composePattern("closed-product", [
    ["input", input], ["output", [["any", []]]]
  ]);
  return intersectPropertyListPatterns(signature, actual);
}

// Keep the recursive string schema at literal positions, including empty
// strings. The refinement graph uses node references instead of indices.
const stringNodes = propertyListToPattern(STRING_PATTERN_PROPERTY_LIST).nodes;
for (const node of stringNodes) {
  for (const edge of node.edges) edge.target = stringNodes[edge.target];
}

// At a JS entry point the value can have more fields than its declaration.
// Use the same witnesses as the wire writer before meeting any constraint.
export function withEffectiveProducts(value) {
  if (!value?.pattern?.some(([kind]) => kind === "open-product")) return value;
  const refined = refinePatternForValue(propertyListToPattern(value.pattern), value);
  return withPattern(value, patternToPropertyList(refined));
}

function refinePatternForValue(pattern, value, { preserveOpenProducts = false } = {}) {
  const base = normalizePattern(pattern);
  const occurrences = new Map();
  const extraEdges = new Map();

  function pushOccurrence(patternNodeId, currentValue) {
    if (!occurrences.has(patternNodeId)) occurrences.set(patternNodeId, []);
    occurrences.get(patternNodeId).push(currentValue);
  }

  function pushExtra(patternNodeId, label, currentValue) {
    if (!extraEdges.has(patternNodeId)) extraEdges.set(patternNodeId, new Map());
    const labelMap = extraEdges.get(patternNodeId);
    if (!labelMap.has(label)) labelMap.set(label, []);
    labelMap.get(label).push(currentValue);
  }

  function collect(patternNodeId, currentValue) {
    const stack = [{ patternNodeId, currentValue }];

    while (stack.length > 0) {
      const frame = stack.pop();
      if (frame.extra) {
        pushExtra(frame.patternNodeId, frame.label, frame.currentValue);
        continue;
      }

      const patternNode = base.nodes[frame.patternNodeId];
      if (!patternNode) {
        throw new Error(`Unknown pattern node ${frame.patternNodeId}`);
      }
      pushOccurrence(frame.patternNodeId, frame.currentValue);

      switch (patternNode.kind) {
        case NODE_KIND.ANY:
          break;

        case NODE_KIND.CLOSED_PRODUCT:
        case NODE_KIND.OPEN_PRODUCT: {
          if (!isProduct(frame.currentValue)) {
            throw new Error(`Expected Product for pattern node ${frame.patternNodeId}`);
          }
          const actualLabels = Object.keys(frame.currentValue.product).sort();
          const explicit = patternNode.edges.map((edge) => edge.label);
          if (patternNode.kind === NODE_KIND.CLOSED_PRODUCT) {
            if (actualLabels.length !== explicit.length || actualLabels.some((label, idx) => label !== explicit[idx])) {
              throw new Error(`Closed product pattern does not match value fields [${actualLabels.join(", ")}]`);
            }
          } else {
            for (const label of explicit) {
              if (!(label in frame.currentValue.product)) {
                throw new Error(`Open product pattern is missing required field '${label}'`);
              }
            }
          }

          const explicitTargets = new Map(patternNode.edges.map((edge) => [edge.label, edge.target]));
          for (let i = actualLabels.length - 1; i >= 0; i--) {
            const label = actualLabels[i];
            if (explicitTargets.has(label)) {
              stack.push({
                patternNodeId: explicitTargets.get(label),
                currentValue: frame.currentValue.product[label]
              });
            } else if (patternNode.kind === NODE_KIND.OPEN_PRODUCT) {
              stack.push({
                extra: true,
                patternNodeId: frame.patternNodeId,
                label,
                currentValue: frame.currentValue.product[label]
              });
            } else {
              throw new Error(`Unexpected extra field '${label}' for closed product pattern`);
            }
          }
          break;
        }

        case NODE_KIND.CLOSED_UNION:
        case NODE_KIND.OPEN_UNION: {
          if (!isVariant(frame.currentValue)) {
            throw new Error(`Expected Variant for pattern node ${frame.patternNodeId}`);
          }
          const explicitTargets = new Map(patternNode.edges.map((edge) => [edge.label, edge.target]));
          if (explicitTargets.has(frame.currentValue.tag)) {
            stack.push({
              patternNodeId: explicitTargets.get(frame.currentValue.tag),
              currentValue: frame.currentValue.value
            });
            break;
          }
          if (patternNode.kind === NODE_KIND.OPEN_UNION) {
            pushExtra(frame.patternNodeId, frame.currentValue.tag, frame.currentValue.value);
            break;
          }
          throw new Error(`Unexpected variant tag '${frame.currentValue.tag}' for closed union pattern`);
        }

        default:
          throw new Error(`Unknown pattern node kind: ${patternNode.kind}`);
      }
    }
  }

  function sameSortedKeys(values, kindName, getter) {
    if (values.length === 0) return [];
    const expected = getter(values[0]).sort();
    for (let i = 1; i < values.length; i++) {
      const actual = getter(values[i]).sort();
      if (actual.length !== expected.length || actual.some((label, idx) => label !== expected[idx])) {
        throw new Error(`Cannot refine shared ${kindName}: observed incompatible shapes`);
      }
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

    const allProducts = values.every(isProduct);
    const allVariants = values.every(isVariant);
    if (!allProducts && !allVariants) {
      throw new Error("Cannot refine pattern from mixed product/union values");
    }

    if (allProducts) {
      const labels = sameSortedKeys(values, "product pattern", (node) => Object.keys(node.product));
      const node = { kind: NODE_KIND.CLOSED_PRODUCT, edges: [] };
      for (const label of labels) {
        node.edges.push({
          label,
          target: synthesizeClosed(values.map((v) => v.product[label]))
        });
      }
      return node;
    }

    const tagSet = [...new Set(values.map((node) => node.tag))].sort((a, b) =>
      Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"))
    );
    const node = { kind: NODE_KIND.OPEN_UNION, edges: [] };
    for (const tag of tagSet) {
      node.edges.push({
        label: tag,
        target: synthesizeClosed(values.filter((v) => v.tag === tag).map((v) => v.value))
      });
    }
    return node;
  }

  collect(0, value);

  const memo = new Map();

  function refineExisting(patternNodeId) {
    if (memo.has(patternNodeId)) return memo.get(patternNodeId);
    const baseNode = base.nodes[patternNodeId];
    const result = { kind: baseNode.kind, edges: [] };
    memo.set(patternNodeId, result);

    if (baseNode.kind === NODE_KIND.ANY) {
      const values = occurrences.get(patternNodeId) || [];
      if (values.length === 0) {
        return result;
      }
      const synthesized = synthesizeClosed(values);
      memo.set(patternNodeId, synthesized);
      return synthesized;
    }

    if (baseNode.kind === NODE_KIND.CLOSED_PRODUCT || baseNode.kind === NODE_KIND.OPEN_PRODUCT) {
      const values = occurrences.get(patternNodeId) || [];
      const explicit = new Map(baseNode.edges.map((edge) => [edge.label, edge.target]));
      let labels = [...explicit.keys()].sort();
      if (values.length > 0) {
        // Only an actual occurrence fixes the field set. A node under an
        // unselected tag can still have an occurrence through a shared edge.
        if (!preserveOpenProducts) result.kind = NODE_KIND.CLOSED_PRODUCT;
        const actual = sameSortedKeys(values, "product pattern", (node) => {
          if (!isProduct(node)) throw new Error("Expected Product while refining product pattern");
          return Object.keys(node.product);
        });
        if (baseNode.kind === NODE_KIND.CLOSED_PRODUCT) {
          if (actual.length !== labels.length || actual.some((label, idx) => label !== labels[idx])) {
            throw new Error("Closed product pattern does not match observed values");
          }
        } else {
          for (const label of labels) {
            if (!actual.includes(label)) {
              throw new Error(`Open product pattern is missing required field '${label}'`);
            }
          }
          labels = actual;
        }
      }
      result.edges = labels.map((label) => ({
        label,
        target: explicit.has(label)
          ? refineExisting(explicit.get(label))
          : synthesizeClosed((extraEdges.get(patternNodeId)?.get(label)) || [])
      }));
      return result;
    }

    if (baseNode.kind === NODE_KIND.CLOSED_UNION || baseNode.kind === NODE_KIND.OPEN_UNION) {
      const values = occurrences.get(patternNodeId) || [];
      const explicit = new Map(baseNode.edges.map((edge) => [edge.label, edge.target]));
      let tags = [...explicit.keys()].sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
      if (values.length > 0) {
        const observed = [...new Set(values.map((node) => {
          if (!isVariant(node)) throw new Error("Expected Variant while refining union pattern");
          return node.tag;
        }))].sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
        if (baseNode.kind === NODE_KIND.CLOSED_UNION) {
          for (const tag of observed) {
            if (!explicit.has(tag)) {
              throw new Error(`Closed union pattern does not match observed tag '${tag}'`);
            }
          }
        } else {
          tags = [...new Set([...tags, ...observed])].sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
        }
      }
      result.edges = tags.map((label) => ({
        label,
        target: explicit.has(label)
          ? refineExisting(explicit.get(label))
          : synthesizeClosed((extraEdges.get(patternNodeId)?.get(label)) || [])
      }));
      return result;
    }

    throw new Error(`Unknown pattern node kind: ${baseNode.kind}`);
  }

  const root = refineExisting(0);

  const discovered = [];
  const assigned = new Map();
  function assign(node) {
    if (assigned.has(node)) return;
    const id = discovered.length;
    assigned.set(node, id);
    discovered.push(node);
    const edges = [...(node.edges || [])].sort((a, b) => Buffer.compare(Buffer.from(a.label, "utf8"), Buffer.from(b.label, "utf8")));
    for (const edge of edges) {
      assign(edge.target);
    }
  }
  assign(root);

  const dictionary = [...new Set(discovered.flatMap((node) => (node.edges || []).map((edge) => edge.label)))].sort((a, b) =>
    Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"))
  );
  const symbolIds = new Map(dictionary.map((label, index) => [label, index]));

  return canonicalizePattern({
    dictionary,
    nodes: discovered.map((node) => ({
      kind: node.kind,
      edges: [...(node.edges || [])]
        .sort((a, b) => symbolIds.get(a.label) - symbolIds.get(b.label))
        .map((edge) => ({
          label: edge.label,
          symbolId: symbolIds.get(edge.label),
          target: assigned.get(edge.target)
        }))
    }))
  });
}

function coerceValueForPattern(pattern, value) {
  const base = normalizePattern(pattern);
  let result;
  const stack = [{
    patternNodeId: 0,
    currentValue: value,
    assign(coercedValue) {
      result = coercedValue;
    }
  }];

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame.passthrough) {
      frame.assign();
      continue;
    }
    const patternNode = base.nodes[frame.patternNodeId];
    if (!patternNode) {
      throw new Error(`Unknown pattern node ${frame.patternNodeId}`);
    }

    switch (patternNode.kind) {
      case NODE_KIND.ANY:
        frame.assign(frame.currentValue);
        break;

      case NODE_KIND.CLOSED_PRODUCT:
      case NODE_KIND.OPEN_PRODUCT: {
        let productValue = frame.currentValue;
        if (isVariant(frame.currentValue)) {
          productValue = Value.product({ [frame.currentValue.tag]: frame.currentValue.value });
        }
        if (!isProduct(productValue)) {
          throw new Error(`Expected Product for pattern node ${frame.patternNodeId}`);
        }

        const explicitTargets = new Map(patternNode.edges.map((edge) => [edge.label, edge.target]));
        const product = {};
        frame.assign(Value.product(product));
        const entries = Object.entries(productValue.product);
        for (let i = entries.length - 1; i >= 0; i--) {
          const [label, childValue] = entries[i];
          const target = explicitTargets.get(label);
          if (target == null) {
            stack.push({
              assign() {
                setOwnField(product, label, childValue);
              },
              passthrough: true
            });
          } else {
            stack.push({
              patternNodeId: target,
              currentValue: childValue,
              assign(coercedValue) {
                setOwnField(product, label, coercedValue);
              }
            });
          }
        }
        break;
      }

      case NODE_KIND.CLOSED_UNION:
      case NODE_KIND.OPEN_UNION: {
        if (!isVariant(frame.currentValue)) {
          throw new Error(`Expected Variant for pattern node ${frame.patternNodeId}`);
        }
        const target = patternNode.edges.find((edge) => edge.label === frame.currentValue.tag)?.target;
        const variant = Value.variant(frame.currentValue.tag, undefined);
        frame.assign(variant);
        if (target == null) {
          variant.value = frame.currentValue.value;
        } else {
          stack.push({
            patternNodeId: target,
            currentValue: frame.currentValue.value,
            assign(coercedValue) {
              variant.value = coercedValue;
            }
          });
        }
        break;
      }

      default:
        throw new Error(`Unknown pattern node kind: ${patternNode.kind}`);
    }
  }

  return result;
}

export { deriveClosedPattern, exportPatternGraph, refinePatternForValue, coerceValueForPattern, canonicalizePattern, intersectPropertyListPatterns, NODE_KIND };
export default { deriveClosedPattern, exportPatternGraph, refinePatternForValue, coerceValueForPattern, canonicalizePattern, intersectPropertyListPatterns, NODE_KIND };
