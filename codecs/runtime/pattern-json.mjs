const NODE_KIND_TO_NAME = Object.freeze({
  0: "any",
  1: "open-product",
  2: "open-union",
  3: "closed-product",
  4: "closed-union"
});

const NAME_TO_NODE_KIND = Object.freeze(
  Object.fromEntries(Object.entries(NODE_KIND_TO_NAME).map(([kind, name]) => [name, Number(kind)]))
);

// How type pattern graphs write each kind of node.
export const PATTERN_KIND = Object.freeze({
  "(...)": "any",
  "{...}": "open-product",
  "{}": "closed-product",
  "<...>": "open-union",
  "<>": "closed-union"
});

export function compareLabels(a, b) {
  // Packed field and tag positions follow the wire codec's UTF-8 order.
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function isClosedSchemaKind(kind) {
  return kind === "closed-product" || kind === "closed-union";
}

export function isClosedPlist(plist) {
  if (!Array.isArray(plist) || plist.length === 0) return false;
  for (const node of plist) {
    if (!Array.isArray(node) || node.length !== 2) return false;
    if (!isClosedSchemaKind(node[0])) return false;
  }
  return true;
}

function patternToPropertyList(pattern) {
  if (!pattern || !Array.isArray(pattern.nodes)) {
    throw new Error("Pattern must be an object with a nodes array");
  }

  return pattern.nodes.map((node, index) => {
    const kind = NODE_KIND_TO_NAME[node.kind];
    if (!kind) {
      throw new Error(`Unknown pattern node kind ${node.kind} at node ${index}`);
    }
    const edges = (node.edges || []).map((edge) => {
      if (typeof edge.label !== "string") {
        throw new Error(`Pattern node ${index} has an edge without a string label`);
      }
      if (!Number.isInteger(edge.target) || edge.target < 0 || edge.target >= pattern.nodes.length) {
        throw new Error(`Pattern node ${index} has invalid edge target ${edge.target}`);
      }
      return [edge.label, edge.target];
    });
    return [kind, edges];
  });
}

function propertyListToPattern(propertyList) {
  if (!Array.isArray(propertyList)) {
    throw new Error("Pattern property list must be an array");
  }

  const dictionary = [...new Set(propertyList.flatMap((entry) => {
    if (!Array.isArray(entry) || entry.length !== 2 || !Array.isArray(entry[1])) return [];
    return entry[1].map((edge) => edge[0]);
  }))].sort(compareLabels);
  const symbolIds = new Map(dictionary.map((label, index) => [label, index]));

  const nodes = propertyList.map((entry, index) => {
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw new Error(`Pattern node ${index} must be [kind, edges]`);
    }
    const [kindName, rawEdges] = entry;
    const kind = NAME_TO_NODE_KIND[kindName];
    if (kind == null) {
      throw new Error(`Unknown pattern node kind '${kindName}' at node ${index}`);
    }
    if (!Array.isArray(rawEdges)) {
      throw new Error(`Pattern node ${index} edges must be an array`);
    }

    const edges = rawEdges.map((edge, edgeIndex) => {
      if (!Array.isArray(edge) || edge.length !== 2) {
        throw new Error(`Pattern node ${index} edge ${edgeIndex} must be [label, target]`);
      }
      const [label, target] = edge;
      if (typeof label !== "string") {
        throw new Error(`Pattern node ${index} edge ${edgeIndex} label must be a string`);
      }
      if (!Number.isInteger(target) || target < 0 || target >= propertyList.length) {
        throw new Error(`Pattern node ${index} edge ${edgeIndex} has invalid target ${target}`);
      }
      return { label, target };
    }).sort((a, b) => compareLabels(a.label, b.label));

    for (let i = 1; i < edges.length; i++) {
      if (edges[i - 1].label === edges[i].label) {
        throw new Error(`Pattern node ${index} has duplicate edge label '${edges[i].label}'`);
      }
    }
    if (kind === NAME_TO_NODE_KIND.any && edges.length > 0) {
      throw new Error("Pattern node 'any' cannot have outgoing edges");
    }

    const tagIndex = Object.create(null);
    edges.forEach(({ label }, i) => {
      tagIndex[label] = i;
    });
    const choiceBits = edges.length <= 1
      ? 0
      : Math.ceil(Math.log2(edges.length));
    return {
      kind,
      edges: edges.map((edge) => ({
        ...edge,
        symbolId: symbolIds.get(edge.label)
      })),
      tagIndex,
      choiceBits
    };
  });

  computePatternBitWidths(nodes);
  return { dictionary, nodes };
}

function computePatternBitWidths(nodes) {
  const widthOf = (edge) => nodes[edge.target].fixedBitWidth;
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of nodes) {
      const { kind, edges } = node;
      if (node.fixedBitWidth !== undefined) continue;

      if (kind === NAME_TO_NODE_KIND["closed-product"]) {
        if (edges.some((edge) => widthOf(edge) === undefined)) continue;
        let sum = 0;
        const offsets = edges.map((edge) => {
          const offset = sum;
          sum += widthOf(edge);
          return offset;
        });
        node.fixedBitWidth = sum;
        node.staticOffsets = offsets;
        changed = true;
      } else if (kind === NAME_TO_NODE_KIND["closed-union"] && edges.length > 0) {
        const width = widthOf(edges[0]);
        if (width === undefined || edges.some((edge) => widthOf(edge) !== width)) continue;
        node.fixedBitWidth = node.choiceBits + width;
        changed = true;
      }
    }
  }

  for (const { edges } of nodes) {
    for (const edge of edges) {
      const width = widthOf(edge);
      if (width !== undefined) edge.fixedTargetBitWidth = width;
    }
  }
}

export { patternToPropertyList, propertyListToPattern, NODE_KIND_TO_NAME, NAME_TO_NODE_KIND };
export default { patternToPropertyList, propertyListToPattern, NODE_KIND_TO_NAME, NAME_TO_NODE_KIND };
