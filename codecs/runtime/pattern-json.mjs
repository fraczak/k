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

export function compareLabels(a, b) {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

// Validate a structural graph without building runtime layout metadata.
export function checkedPropertyList(propertyList) {
  if (!Array.isArray(propertyList)) {
    throw new Error("Pattern property list must be an array");
  }

  return propertyList.map((entry, index) => {
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw new Error(`Pattern node ${index} must be [kind, edges]`);
    }
    const [kindName, rawEdges] = entry;
    const kind = NAME_TO_NODE_KIND[kindName];
    if (typeof kindName !== "string" || !Object.hasOwn(NAME_TO_NODE_KIND, kindName)) {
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
      // UTF-8 would silently map an unpaired surrogate to U+FFFD.
      if (/[\uD800-\uDFFF]/u.test(label)) {
        throw new Error(`Pattern node ${index} edge ${edgeIndex} label must be valid Unicode`);
      }
      if (!Number.isInteger(target) || target < 0 || target >= propertyList.length) {
        throw new Error(`Pattern node ${index} edge ${edgeIndex} has invalid target ${target}`);
      }
      return [label, target];
    }).sort((a, b) => compareLabels(a[0], b[0]));

    for (let i = 1; i < edges.length; i++) {
      if (edges[i - 1][0] === edges[i][0]) {
        throw new Error(`Pattern node ${index} has duplicate edge label '${edges[i][0]}'`);
      }
    }
    if (kind === NAME_TO_NODE_KIND.any && edges.length > 0) {
      throw new Error("Pattern node 'any' cannot have outgoing edges");
    }

    return [kindName, edges];
  });
}

function propertyListToPattern(propertyList) {
  const checked = checkedPropertyList(propertyList);
  const dictionary = [...new Set(checked.flatMap(([, edges]) => edges.map(([label]) => label)))].sort(compareLabels);
  const symbolIds = new Map(dictionary.map((label, index) => [label, index]));
  const nodes = checked.map(([kindName, edges]) => {
    const tagIndex = Object.create(null);
    for (let i = 0; i < edges.length; i++) {
      tagIndex[edges[i][0]] = i;
    }
    const choiceBits = edges.length <= 1
      ? 0
      : Math.ceil(Math.log2(edges.length));
    return {
      kind: NAME_TO_NODE_KIND[kindName],
      edges: edges.map(([label, target]) => ({
        label, target,
        symbolId: symbolIds.get(label)
      })),
      tagIndex,
      choiceBits
    };
  });

  computePatternBitWidths(nodes);

  return {
    dictionary,
    nodes
  };
}

function computePatternBitWidths(nodes) {
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (node.fixedBitWidth !== undefined) continue;

      if (node.kind === NAME_TO_NODE_KIND["closed-product"]) {
        if (node.edges.length === 0) {
          node.fixedBitWidth = 0;
          node.staticOffsets = [];
          changed = true;
        } else {
          let allKnown = true;
          let sum = 0;
          const offsets = new Array(node.edges.length);
          for (let j = 0; j < node.edges.length; j++) {
            const target = nodes[node.edges[j].target];
            if (target.fixedBitWidth === undefined) {
              allKnown = false;
              break;
            }
            offsets[j] = sum;
            sum += target.fixedBitWidth;
          }
          if (allKnown) {
            node.fixedBitWidth = sum;
            node.staticOffsets = offsets;
            changed = true;
          }
        }
      } else if (node.kind === NAME_TO_NODE_KIND["closed-union"]) {
        if (node.edges.length > 0) {
          const firstTarget = nodes[node.edges[0].target];
          const w = firstTarget.fixedBitWidth;
          if (w !== undefined) {
            let allSame = true;
            for (let j = 1; j < node.edges.length; j++) {
              if (nodes[node.edges[j].target].fixedBitWidth !== w) {
                allSame = false;
                break;
              }
            }
            if (allSame) {
              node.fixedBitWidth = node.choiceBits + w;
              changed = true;
            }
          }
        }
      }
    }
  }

  for (let i = 0; i < nodes.length; i++) {
    const edges = nodes[i].edges;
    for (let j = 0; j < edges.length; j++) {
      const target = nodes[edges[j].target];
      if (target.fixedBitWidth !== undefined) {
        edges[j].fixedTargetBitWidth = target.fixedBitWidth;
      }
    }
  }
}

export { patternToPropertyList, propertyListToPattern, NODE_KIND_TO_NAME, NAME_TO_NODE_KIND };
export default { patternToPropertyList, propertyListToPattern, NODE_KIND_TO_NAME, NAME_TO_NODE_KIND };
