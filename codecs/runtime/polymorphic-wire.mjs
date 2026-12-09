import { Buffer } from "node:buffer";
import { intersectPropertyListPatterns } from "./codec.mjs";
import { choiceWidth, readBitsAt } from "./prefix-codec.mjs";
import { propertyListToPattern } from "./pattern-json.mjs";
import { BitDeque } from "../../ktvm/bit-deque.mjs";
import { compareLabels, schemasEquivalent, subPlist } from "../../ktvm/schema.mjs";
import {
  createDpdaCoerce, frameEnvelopedWire, scanBufferAlignedOffset,
  splitWireHeaderOnly, stepDpdaCoerce, DPDA_RESULT
} from "../../ktvm/wire.mjs";

const HANDLE_LABELS = ["\u0000uvm0", "\u0000uvm1", "\u0000uvmEnd"];
const OTHER_LABEL = "\u0000uvmOther";
const ROW_LABEL = "\u0000uvmRow";
const UNIT = ["closed-product", []];
export const ABSENT_LABEL = "\u0000uvmAbsent";
export const PRESENT_LABEL = "\u0000uvmPresent";

export function isPolymorphicAdapterLabel(label) {
  return HANDLE_LABELS.includes(label) || label === OTHER_LABEL || label === ROW_LABEL ||
    label === ABSENT_LABEL || label === PRESENT_LABEL;
}

export class UnsupportedPolymorphicRelationError extends TypeError {}
export class PolymorphicSchemaError extends TypeError {}

function reachable(graph, root) {
  const seen = new Set();
  const pending = [root];
  while (pending.length) {
    const id = pending.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const [, child] of graph[id][1]) pending.push(child);
  }
  return seen;
}

function closeKind(kind) {
  if (kind === "open-union") return "closed-union";
  if (kind === "open-product") return "closed-product";
  return kind;
}

function insertRowField(fields, task) {
  const index = fields.findIndex(([label]) => compareLabels(label, ROW_LABEL) >= 0);
  fields.splice(index < 0 ? fields.length : index, 0, [ROW_LABEL, task]);
}

function jointInput(pattern) {
  return [
    ["closed-product", [["input", 1], ["output", pattern.length + 1]]],
    ...pattern.map(([kind, edges]) => [kind, edges.map(([label, target]) => [label, target + 1])]),
    ["any", []]
  ];
}

export function buildPolymorphicPlan(contract, version = 2) {
  propertyListToPattern(contract);
  if (contract[0]?.[0] !== "closed-product" || contract[0][1].length !== 2 ||
      contract[0][1][0][0] !== "input" || contract[0][1][1][0] !== "output") {
    throw new TypeError("Invalid polymorphic input/output contract");
  }
  for (const [, edges] of contract) {
    if (edges.some(([label]) => isPolymorphicAdapterLabel(label) &&
      (version === 2 || (label !== ABSENT_LABEL && label !== PRESENT_LABEL)))) {
      throw new TypeError("The contract uses an internal handle carrier label");
    }
  }
  const [, [[, input], [, output]]] = contract[0];
  const inputNodes = reachable(contract, input);
  const outputNodes = reachable(contract, output);
  // A field that can be absent keeps the same representation wherever
  // that label occurs in a product, including constructed values and calls.
  const presenceLabels = new Set();
  if (version === 2) {
    for (const id of inputNodes) {
      const [kind, edges] = contract[id];
      // Even a closed contract can intersect an open wire envelope that
      // mentions only some of its fields.
      if (closeKind(kind) !== "closed-product") continue;
      for (const [label] of edges) presenceLabels.add(label);
    }
  }
  for (const id of outputNodes) {
    const [kind] = contract[id];
    if (kind === "any" && !inputNodes.has(id)) {
      throw new UnsupportedPolymorphicRelationError(
        "Handle compilation requires every opaque output schema to be bound by the input"
      );
    }
  }
  const handle = contract.length;
  const unit = handle + 1;
  const handleNode = ["closed-union", HANDLE_LABELS.map((label, i) => [label, i === 2 ? unit : handle])];
  const presenceNodes = new Map();
  function presenceNode(child) {
    if (!presenceNodes.has(child)) {
      presenceNodes.set(child, unit + 1 + presenceNodes.size);
    }
    return presenceNodes.get(child);
  }
  const carrier = contract.map(([kind, edges], id) => {
    if (kind === "any") return handleNode;
    if (kind === "open-union" && inputNodes.has(id)) {
      return ["closed-union", [...edges, [OTHER_LABEL, handle]].sort(([a], [b]) => compareLabels(a, b))];
    }
    if (closeKind(kind) === "closed-product") {
      const fields = edges.map(([label, child]) => [
        label, presenceLabels.has(label) ? presenceNode(child) : child
      ]);
      if (kind === "open-product" && inputNodes.has(id) && outputNodes.has(id)) {
        insertRowField(fields, handle);
      }
      return ["closed-product", fields];
    }
    return [closeKind(kind), edges];
  });
  carrier.push(handleNode, UNIT);
  for (const child of presenceNodes.keys()) {
    carrier.push(["closed-union", [[ABSENT_LABEL, unit], [PRESENT_LABEL, child]]]);
  }

  return {
    contract, carrier, input, output, version, presenceLabels,
    inputPattern: subPlist(carrier, input),
    outputPattern: subPlist(carrier, output)
  };
}

function appendSpan(bits, wire, start, end) {
  for (let pos = start; pos < end; pos += 32) {
    const width = Math.min(32, end - pos);
    bits.pushBits(readBitsAt(wire, pos, width), width);
  }
}

function writeHandle(bits, id) {
  while (id) {
    bits.pushBits(id % 2, 2);
    id = Math.floor(id / 2);
  }
  bits.pushBits(2, 2);
}

function readHandle(cursor, handles) {
  let id = 0;
  for (let weight = 1; weight <= 2 ** 32; weight *= 2) {
    const part = readBitsAt(cursor.wire, cursor.pos, 2);
    cursor.pos += 2;
    if (part === 2 && handles[id]) return handles[id];
    if (part > 1) break;
    id += part * weight;
  }
  throw new Error("Compiled relation returned an invalid opaque handle");
}

function computeFixedBitWidths(layout) {
  const n = layout.length;
  // state: 0 = unvisited, 1 = visiting (cycle -> variable), 2 = computed
  const state = new Uint8Array(n);
  const widths = new Int32Array(n).fill(-1);

  function solve(id) {
    if (state[id] === 2) return widths[id];
    if (state[id] === 1) return -1;
    state[id] = 1;
    const [kind, edges] = layout[id];
    let result = -1;
    if (kind === "closed-product") {
      let sum = 0;
      for (const [, target] of edges) {
        const cw = solve(target);
        if (cw < 0 || sum + cw > 0x3fffffff) {
          sum = -1;
          break;
        }
        sum += cw;
      }
      result = sum;
    } else if (kind === "closed-union" && edges.length > 0) {
      const tagBits = choiceWidth(edges.length);
      let common = -2;
      for (const [, target] of edges) {
        const cw = solve(target);
        if (cw < 0 || (common !== -2 && cw !== common)) {
          common = -1;
          break;
        }
        common = cw;
      }
      if (common >= 0 && tagBits + common <= 0x3fffffff) {
        result = tagBits + common;
      }
    }
    state[id] = 2;
    widths[id] = result;
    return result;
  }

  for (let i = 0; i < n; i++) solve(i);
  return widths;
}

function scan(cursor, node) {
  const result = scanBufferAlignedOffset(cursor.wire, cursor.pos, cursor.layout, node);
  if (!result.ok) throw new TypeError(`Invalid k-wire payload: ${result.reason}`);
  cursor.pos = result.bitOffset;
}

function hasRemainingCursorTasks(tasks) {
  for (let i = tasks.length - 1; i >= 0; i--) {
    const t = tasks[i];
    if (!t.leave && !t.writeRow && t.presence !== false) return true;
  }
  return false;
}

function scanOpaqueOrExtra(cursor, node, trusted, tasks) {
  const start = cursor.pos;
  if (!trusted) {
    scan(cursor, node);
    return { source: node, start, end: cursor.pos };
  }
  const fixed = cursor.fixedBits[node];
  if (fixed >= 0) {
    if (start + fixed > cursor.wire.length * 8) {
      throw new TypeError("Invalid k-wire payload: Unexpected EOF");
    }
    cursor.pos = start + fixed;
    return { source: node, start, end: cursor.pos };
  }
  if (!hasRemainingCursorTasks(tasks)) {
    return { source: node, start, end: -1 };
  }
  scan(cursor, node);
  return { source: node, start, end: cursor.pos };
}

function readTag(cursor, node) {
  const edges = cursor.layout[node][1];
  const width = choiceWidth(edges.length);
  const ordinal = readBitsAt(cursor.wire, cursor.pos, width);
  cursor.pos += width;
  if (ordinal >= edges.length) throw new TypeError("Invalid union ordinal in k-wire payload");
  return edges[ordinal];
}

function writeTag(bits, edges, label) {
  const ordinal = edges.findIndex(([candidate]) => candidate === label);
  if (ordinal < 0) throw new TypeError(`Output layout cannot represent variant '${label}'`);
  const width = choiceWidth(edges.length);
  if (width) bits.pushBits(ordinal, width);
  return edges[ordinal][1];
}

function checkPadding(cursor) {
  const padding = cursor.wire.length * 8 - cursor.pos;
  if (padding >= 8 || readBitsAt(cursor.wire, cursor.pos, padding) !== 0) {
    throw new TypeError("Invalid k-wire padding");
  }
}

function readFrame(wire, trusted = false) {
  const { rawPlist, plist, headerBitLen, canonicalOrder } = splitWireHeaderOnly(wire);
  if (!canonicalOrder) throw new TypeError("The handle adapter requires canonical label order");
  propertyListToPattern(rawPlist);
  const fixedBits = trusted ? computeFixedBitWidths(plist) : null;
  return { wire, rawPlist, layout: plist, fixedBits, pos: headerBitLen };
}

export function adaptPolymorphicInput(plan, input, options = {}) {
  const trusted = Boolean(options?.trusted);
  if (!(input instanceof Uint8Array)) throw new TypeError("Expected k-wire bytes");
  if (input.byteLength >= 0x10000000) throw new RangeError("k-wire frame exceeds handle adapter input limit");
  const cursor = readFrame(Buffer.from(input), trusted);
  let bound;
  try {
    bound = intersectPropertyListPatterns(plan.contract, jointInput(cursor.rawPlist));
  } catch (cause) {
    throw new PolymorphicSchemaError(
      `Type Error: Input envelope contradicts the relation contract: ${cause.message}`, { cause }
    );
  }
  const outputPattern = subPlist(bound, bound[0][1][1][1]);
  const handles = [];
  const active = new Map();
  const tasks = [{ source: 0, contract: plan.input }];
  const bits = new BitDeque(-1);

  function save(entry) {
    writeHandle(bits, handles.length);
    handles.push(entry);
  }

  try {
    while (tasks.length) {
      const task = tasks.pop();
      const { source } = task;
      if (task.writeRow) {
        save({ fields: task.writeRow });
        continue;
      }
      if (task.presence !== undefined) {
        bits.pushBits(task.presence ? 1 : 0, 1);
        if (!task.presence) continue;
      }
      if (task.leave) {
        if (task.previous === undefined) active.delete(source);
        else active.set(source, task.previous);
        continue;
      }
      const start = cursor.pos;
      if (task.contract === undefined) {
        const span = scanOpaqueOrExtra(cursor, source, trusted, tasks);
        task.row?.set(task.label, span);
        continue;
      }
      const [kind, edges] = plan.contract[task.contract];
      if (kind === "any") {
        save(scanOpaqueOrExtra(cursor, source, trusted, tasks));
        continue;
      }

      const previous = active.get(source);
      if (previous === start) throw new TypeError("Unguarded zero-bit cycle in k-wire payload");
      active.set(source, start);
      tasks.push({ leave: true, source, previous });

      const [sourceKind, sourceEdges] = cursor.layout[source];
      if (sourceKind !== closeKind(kind)) throw new TypeError("Input value has incompatible wire layout");
      if (sourceKind === "closed-product") {
        const required = new Map(edges);
        const sourceLabels = new Set(sourceEdges.map(([label]) => label));
        const missing = edges.filter(([label]) => !sourceLabels.has(label));
        const openEnvelope = cursor.rawPlist[source][0] === "open-product";
        if (missing.some(([label]) => !openEnvelope || !plan.presenceLabels.has(label))) {
          throw new UnsupportedPolymorphicRelationError(
            "The handle adapter cannot represent a missing input product field"
          );
        }
        const carriesRow = plan.carrier[task.contract][1].some(([label]) => label === ROW_LABEL);
        const row = carriesRow ? new Map() : null;
        const fields = sourceEdges.map(([label, target]) => [
          label, {
            source: target, contract: required.get(label), row, label,
            presence: required.has(label) && plan.presenceLabels.has(label) ? true : undefined
          }
        ]);
        for (const [label] of missing) fields.push([label, { presence: false }]);
        if (missing.length) fields.sort(([a], [b]) => compareLabels(a, b));
        if (row) insertRowField(fields, { writeRow: row });
        for (let i = fields.length - 1; i >= 0; i--) {
          tasks.push(fields[i][1]);
        }
      } else {
        const [label, target] = readTag(cursor, source);
        const child = edges.find(([tag]) => tag === label);
        const carrierEdges = plan.carrier[task.contract][1];
        if (child) {
          writeTag(bits, carrierEdges, label);
          tasks.push({ source: target, contract: child[1] });
        } else {
          writeTag(bits, carrierEdges, OTHER_LABEL);
          const payloadSpan = scanOpaqueOrExtra(cursor, target, trusted, tasks);
          save({ source, start, end: payloadSpan.end });
        }
      }
    }
    if (!trusted) checkPadding(cursor);
    return {
      wire: frameEnvelopedWire(plan.inputPattern, bits),
      source: cursor,
      handles,
      outputPattern
    };
  } finally {
    bits.release();
  }
}

function restoreSpan(bits, state, span, dstLayout, dst, equivalent) {
  if (!span || span.source === undefined) throw new TypeError("Expected an opaque value handle");
  const { source } = state;
  if (span.end < 0) {
    const resolveCursor = { wire: source.wire, layout: source.layout, pos: span.start };
    scan(resolveCursor, span.source);
    span.end = resolveCursor.pos;
  }
  const key = `${span.source}:${dst}`;
  if (!equivalent.has(key)) {
    equivalent.set(key, schemasEquivalent(source.layout, span.source, dstLayout, dst));
  }
  if (equivalent.get(key)) {
    appendSpan(bits, source.wire, span.start, span.end);
    return;
  }

  const spanBits = new BitDeque(-1);
  try {
    appendSpan(spanBits, source.wire, span.start, span.end);
    const coerce = createDpdaCoerce(source.layout, span.source, dstLayout, dst);
    if (stepDpdaCoerce(spanBits, bits, coerce) !== DPDA_RESULT.DONE || spanBits.length !== 0) {
      throw new TypeError("Output layout cannot represent an opaque input value");
    }
  } finally {
    spanBits.release();
  }
}

function rowFields(cursor, sourceEdges, index, handles) {
  const lookahead = { ...cursor };
  for (let i = 0; i < index; i++) scan(lookahead, sourceEdges[i][1]);
  const row = readHandle(lookahead, handles).fields;
  if (!row) throw new TypeError("Expected an open product row handle");
  return row;
}

export function restorePolymorphicOutput(plan, state, wire) {
  const dstLayout = state.outputPattern.map(([kind, edges]) => [closeKind(kind), edges]);
  const equivalent = new Map();
  const cursor = readFrame(wire);
  const tasks = [{ output: 0, contract: plan.output, source: 0 }];
  const bits = new BitDeque(-1);
  try {
    while (tasks.length) {
      const task = tasks.pop();
      if (task.span) {
        restoreSpan(bits, state, task.span, dstLayout, task.output, equivalent);
        continue;
      }
      if (task.skipRow) {
        readHandle(cursor, state.handles);
        continue;
      }
      let sourceNode = task.source;
      if (task.presence) {
        const [tag, payload] = readTag(cursor, sourceNode);
        if (tag !== PRESENT_LABEL) {
          throw new TypeError(`Output layout requires absent field '${task.label}'`);
        }
        sourceNode = payload;
      }
      const [kind, edges] = plan.contract[task.contract];
      const [, dstEdges] = dstLayout[task.output];
      if (kind === "any") {
        restoreSpan(bits, state, readHandle(cursor, state.handles), dstLayout, task.output, equivalent);
      } else if (closeKind(kind) === "closed-product") {
        const [, sourceEdges] = cursor.layout[sourceNode];
        const rowIndex = sourceEdges.findIndex(([label]) => label === ROW_LABEL);
        const row = rowIndex < 0 ? null : rowFields(cursor, sourceEdges, rowIndex, state.handles);
        const fields = [];
        for (let i = 0; i < dstEdges.length; i++) {
          const [label, output] = dstEdges[i];
          const child = edges.find(([field]) => field === label);
          if (child) {
            const source = sourceEdges.find(([field]) => field === label)?.[1];
            if (source === undefined) throw new TypeError(`Output layout cannot restore field '${label}'`);
            fields.push([label, {
              output, contract: child[1], source, label,
              presence: plan.presenceLabels.has(label)
            }]);
          } else {
            const span = row?.get(label);
            if (!span) throw new TypeError(`Output layout cannot restore field '${label}'`);
            fields.push([label, { output, span }]);
          }
        }
        if (row) insertRowField(fields, { skipRow: true });
        for (let i = fields.length - 1; i >= 0; i--) {
          tasks.push(fields[i][1]);
        }
      } else {
        const [label, source] = readTag(cursor, sourceNode);
        if (label === OTHER_LABEL) {
          restoreSpan(bits, state, readHandle(cursor, state.handles), dstLayout, task.output, equivalent);
        } else {
          const output = writeTag(bits, dstEdges, label);
          const child = edges.find(([tag]) => tag === label);
          tasks.push({ output, contract: child[1], source });
        }
      }
    }
    checkPadding(cursor);
    return Buffer.from(frameEnvelopedWire(state.outputPattern, bits));
  } finally {
    bits.release();
  }
}
