import { mooreMinimize } from "../ktvm/schema.mjs";

export const LIVE_ABI_VERSION = 1;
export const LIVE_MANIFEST_SECTION = "k.uvm.live";

const OPAQUE = "opaque:";
const CLOSED = new Set(["closed-product", "closed-union"]);

export function isForeignTypeId(id) {
  return typeof id === "string" && /^[^\s/@]+(?:\/[^\s/@]+)+@[^\s/@]+$/u.test(id);
}

function normalizeLayout(layout) {
  if (!Array.isArray(layout) || !layout.length) throw new TypeError("Expected a closed live property list");
  const nodes = Array.from(layout, node => {
    if (!Array.isArray(node) || node.length !== 2) throw new TypeError("Invalid live layout node");
    const [kind, contents] = node;
    if (kind === "opaque" && isForeignTypeId(contents)) return [OPAQUE + contents, []];
    if (!CLOSED.has(kind) || !Array.isArray(contents)) throw new TypeError("Invalid closed live layout node");
    const labels = new Set();
    for (const edge of contents) {
      if (!Array.isArray(edge) || edge.length !== 2) throw new TypeError("Invalid live layout edge");
      const [label, target] = edge;
      if (typeof label !== "string" || labels.has(label) || !Number.isInteger(target) || target < 0 || target >= layout.length) {
        throw new TypeError("Invalid label or target in live layout");
      }
      labels.add(label);
    }
    // These ordinals occupy the non-fused half of the uVM object tag field.
    if (kind === "closed-union" && contents.length > 0x8000) throw new RangeError("Too many tags in a live layout");
    return [kind, contents];
  });
  const { plist, key } = mooreMinimize(nodes);
  // Between consumed variant tags there must be a finite product traversal.
  const visiting = new Set();
  const visited = new Set();
  function checkProduct(index) {
    if (visited.has(index) || plist[index][0] !== "closed-product") return;
    if (visiting.has(index)) throw new TypeError("A recursive live layout must cross a variant");
    visiting.add(index);
    for (const [, target] of plist[index][1]) checkProduct(target);
    visiting.delete(index);
    visited.add(index);
  }
  plist.forEach((_, index) => checkProduct(index));
  return { plist, key };
}

export function canonicalLiveLayout(layout) {
  return externalLayout(normalizeLayout(layout).plist);
}

function externalLayout(plist) {
  return plist.map(([kind, edges]) => kind.startsWith(OPAQUE)
    ? ["opaque", kind.slice(OPAQUE.length)] : [kind, edges]);
}

export function liveLayoutKey(layout) {
  return normalizeLayout(layout).key;
}

export function createLiveLayouts() {
  const nodes = [];
  const interned = new Map();

  function intern(plist) {
    const states = plist.map((_, i) => mooreMinimize(plist, i));
    const ids = states.map(state => {
      if (!interned.has(state.key)) {
        const id = nodes.length;
        interned.set(state.key, id);
        nodes.push({ plist: state.plist, edges: null });
      }
      return interned.get(state.key);
    });
    for (let i = 0; i < plist.length; i++) {
      const node = nodes[ids[i]];
      if (node.edges) continue;
      const [kind, edges] = plist[i];
      node.kind = kind.startsWith(OPAQUE) ? "opaque" : kind;
      node.type = node.kind === "opaque" ? kind.slice(OPAQUE.length) : null;
      node.edges = edges.map(([label, target]) => [label, ids[target]]);
    }
    return ids[0];
  }

  function subtree(id) {
    return externalLayout(nodes[id].plist);
  }

  function combine(kind, edges) {
    const graph = [[kind, edges.map(([label, id]) => [label, id + 1])]];
    for (const node of nodes) {
      graph.push([node.plist[0][0], node.edges.map(([label, id]) => [label, id + 1])]);
    }
    return intern(mooreMinimize(graph).plist);
  }

  function join(left, right) {
    if (left == null) return right;
    if (right == null || left === right) return left;
    const graph = [];
    const seen = new Map();
    function merge(a, b) {
      if (a == null) a = b;
      if (b == null) b = a;
      const key = `${a},${b}`;
      if (seen.has(key)) return seen.get(key);
      const l = nodes[a];
      const r = nodes[b];
      if (l.kind !== r.kind || (l.kind === "opaque" && l.type !== r.type)) {
        throw new TypeError("Incompatible live layouts");
      }
      const index = graph.length;
      seen.set(key, index);
      const cell = [l.plist[0][0], []];
      graph.push(cell);
      const leftEdges = new Map(l.edges);
      const rightEdges = new Map(r.edges);
      const labels = new Set([...leftEdges.keys(), ...rightEdges.keys()]);
      if (l.kind === "closed-product" &&
          (labels.size !== leftEdges.size || labels.size !== rightEdges.size)) {
        throw new TypeError("Incompatible live product fields");
      }
      cell[1] = [...labels].map(label => [label, merge(leftEdges.get(label), rightEdges.get(label))]);
      return index;
    }
    merge(left, right);
    return intern(mooreMinimize(graph).plist);
  }

  return {
    nodes,
    read: layout => intern(normalizeLayout(layout).plist),
    subtree,
    combine,
    join
  };
}
