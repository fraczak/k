/**
 * K pattern graph runtime helpers.
 */

import { Value, composePattern, isProduct, isVariant, setOwnField, withPattern } from "../../Value.mjs";
import { STRING_PATTERN_PROPERTY_LIST } from "./core-pattern.mjs";
import { unifyPatterns, patternNormalForm } from "./pattern-operations.mjs";
import { compareLabels, patternToPropertyList, propertyListToPattern } from "./pattern-json.mjs";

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
    for (const label of Object.keys(edgeMap).sort(compareLabels)) {
      const refName = edgeMap[label];
      const targetInfo = resolveConcreteType(refName, resolveType);
      const targetId = visit(refName, targetInfo);
      node.edges.push({ label, target: targetId });
    }

    return nodeId;
  }

  visit(rootTypeName, rootTypeInfo);

  return propertyListToPattern(patternNormalForm(patternToPropertyList({ nodes })));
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
    for (const label of Object.keys(edgeMap).sort(compareLabels)) {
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
    for (const label of Object.keys(edgeMap).sort(compareLabels)) {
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

  return patternFromRoot(rootNode);
}

// The compiler and the value refiner both use node references for edges.
// Assign temporary indices here. Only the final traversal sets wire order.
function patternFromRoot(root) {
  const ids = new Map([[root, 0]]);
  const nodes = [];
  for (const node of ids.keys()) {
    const edges = node.edges.map(({ label, target }) => {
      if (!ids.has(target)) ids.set(target, ids.size);
      return { label, target: ids.get(target) };
    });
    nodes.push({ kind: node.kind, edges });
  }
  return propertyListToPattern(patternNormalForm(patternToPropertyList({ nodes })));
}

function normalizePattern(pattern) {
  const nodes = pattern.nodes.map((node, index) => {
    const edges = (node.edges || []).map((edge) => {
      const label = edge.label ?? pattern.dictionary[edge.symbolId];
      if (label == null) {
        throw new Error(`Pattern node ${index} references unknown symbol`);
      }
      return {
        label,
        target: edge.target
      };
    }).sort((a, b) => compareLabels(a.label, b.label));

    for (let i = 1; i < edges.length; i++) {
      if (edges[i - 1].label === edges[i].label) {
        throw new Error(`Duplicate edge label in pattern node ${index}`);
      }
    }

    if (node.kind === NODE_KIND.ANY && edges.length > 0) {
      throw new Error("Pattern node (...) cannot have outgoing edges");
    }

    return { kind: node.kind, edges };
  });

  return { nodes };
}

function canonicalizePattern(pattern) {
  const nodes = patternToPropertyList(normalizePattern(pattern));
  return propertyListToPattern(patternNormalForm(nodes));
}

function intersectPropertyListPatterns(left, right) {
  if (left == null || (Array.isArray(left) && left.length === 0)) return right;
  if (right == null || (Array.isArray(right) && right.length === 0)) return left;
  return patternNormalForm(unifyPatterns(left, right));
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
          const actualLabels = Object.keys(frame.currentValue.product).sort(compareLabels);
          const explicit = patternNode.edges.map((edge) => edge.label);
          if (patternNode.kind === NODE_KIND.CLOSED_PRODUCT) {
            if (actualLabels.length !== explicit.length || actualLabels.some((label, idx) => label !== explicit[idx])) {
              throw new Error(`Closed product pattern does not match value fields [${actualLabels.join(", ")}]`);
            }
          } else {
            for (const label of explicit) {
              if (!Object.hasOwn(frame.currentValue.product, label)) {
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
    const expected = getter(values[0]).sort(compareLabels);
    for (let i = 1; i < values.length; i++) {
      const actual = getter(values[i]).sort(compareLabels);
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

    const tagSet = [...new Set(values.map((node) => node.tag))].sort(compareLabels);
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
      let labels = [...explicit.keys()].sort(compareLabels);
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
      let tags = [...explicit.keys()].sort(compareLabels);
      if (values.length > 0) {
        const observed = [...new Set(values.map((node) => {
          if (!isVariant(node)) throw new Error("Expected Variant while refining union pattern");
          return node.tag;
        }))].sort(compareLabels);
        if (baseNode.kind === NODE_KIND.CLOSED_UNION) {
          for (const tag of observed) {
            if (!explicit.has(tag)) {
              throw new Error(`Closed union pattern does not match observed tag '${tag}'`);
            }
          }
        } else {
          tags = [...new Set([...tags, ...observed])].sort(compareLabels);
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

  return patternFromRoot(refineExisting(0));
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
