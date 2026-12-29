/**
 * Strictly iterative k-wire boundary codecs and resumable 1-state DPDA steppers.
 *
 * Guarantees zero host call-stack recursion (handles arbitrarily deep 4,096+ bit
 * values cleanly) and 100% bit-exact conformance with codecs/WIRE_FORMAT.md and
 * codecs/runtime/prefix-codec.mjs.
 */

import { Value, isProduct, isVariant, setOwnField } from "../Value.mjs";
import {
  encodeToWire,
  decodeWire,
  choiceWidth,
  propertyListToPattern,
  patternToPropertyList,
  CORE_PATTERN_PROPERTY_LIST
} from "../codecs/runtime/prefix-codec.mjs";
import {
  textToStringValue,
  stringValueToText
} from "../codecs/runtime/unicode-string.mjs";
import { BitDeque } from "./bit-deque.mjs";
import {
  compareLabels,
  fixedSchemaBitWidth,
  normalizeNodeList,
  nodeListComplete,
  stepNodeListTag
} from "./schema.mjs";

export const DPDA_RESULT = Object.freeze({
  DONE: "DONE",
  NEED_BITS: "NEED_BITS",
  FAILED: "FAILED"
});

/**
 * Strictly iterative Value -> BitDeque encoder under closed property-list `plist`.
 */
export function encodePayloadToDeque(value, plist, deque, rootId = 0) {
  const stack = [{ val: value, nodeId: rootId }];
  while (stack.length > 0) {
    const { val, nodeId } = stack.pop();
    const [kind, edges] = plist[nodeId];
    if (kind === "closed-product") {
      if (!isProduct(val)) {
        throw new Error(`Expected product value at schema node ${nodeId}`);
      }
      // Push children in reverse canonical order so LIFO emits them in canonical order.
      for (let i = edges.length - 1; i >= 0; i--) {
        const [label, targetId] = edges[i];
        if (!(label in val.product)) {
          throw new Error(`Product value missing field '${label}' at schema node ${nodeId}`);
        }
        stack.push({ val: val.product[label], nodeId: targetId });
      }
    } else if (kind === "closed-union") {
      if (!isVariant(val)) {
        throw new Error(`Expected variant value at schema node ${nodeId}`);
      }
      const ord = edges.findIndex(([l]) => l === val.tag);
      if (ord < 0) {
        throw new Error(`Variant tag '${val.tag}' not in closed union at node ${nodeId}`);
      }
      const w = choiceWidth(edges.length);
      if (w > 0) deque.pushBits(ord, w);
      stack.push({ val: val.value, nodeId: edges[ord][1] });
    } else {
      throw new Error(`Cannot encode payload under non-closed schema kind '${kind}'`);
    }
  }
}

/**
 * Strictly iterative BitDeque -> Value decoder under closed property-list `plist`.
 * Rejects truncation, invalid union ordinals, and leftover unconsumed bits.
 */
export function decodeDequeToValue(deque, plist, rootId = 0, { exact = true } = {}) {
  const results = [];
  // Frames: { kind: "decode", nodeId } | { kind: "build_product", labels } | { kind: "build_variant", tag }
  const frames = [{ kind: "decode", nodeId: rootId }];

  while (frames.length > 0) {
    const frame = frames.pop();
    if (frame.kind === "build_product") {
      const n = frame.labels.length;
      const vals = new Array(n);
      for (let i = n - 1; i >= 0; i--) {
        vals[i] = results.pop();
      }
      const fields = {};
      for (let i = 0; i < n; i++) {
        setOwnField(fields, frame.labels[i], vals[i]);
      }
      results.push(Value.product(fields));
      continue;
    }
    if (frame.kind === "build_variant") {
      const payload = results.pop();
      results.push(Value.variant(frame.tag, payload));
      continue;
    }

    const [kind, edges] = plist[frame.nodeId];
    if (kind === "closed-product") {
      if (edges.length === 0) {
        results.push(Value.product({}));
      } else {
        frames.push({ kind: "build_product", labels: edges.map(([l]) => l) });
        for (let i = edges.length - 1; i >= 0; i--) {
          frames.push({ kind: "decode", nodeId: edges[i][1] });
        }
      }
    } else if (kind === "closed-union") {
      if (edges.length === 0) {
        throw new Error("Cannot decode empty union");
      }
      const w = choiceWidth(edges.length);
      let ord = 0;
      if (w > 0) {
        if (!deque.hasBits(w)) {
          throw new Error(`Truncated k-wire stream: needed ${w} bits at union node ${frame.nodeId}`);
        }
        ord = deque.shiftBits(w);
      }
      if (ord >= edges.length) {
        throw new Error(`Invalid union ordinal ${ord} (expected < ${edges.length}) at node ${frame.nodeId}`);
      }
      const [tag, targetId] = edges[ord];
      frames.push({ kind: "build_variant", tag });
      frames.push({ kind: "decode", nodeId: targetId });
    } else {
      throw new Error(`Cannot decode payload under non-closed schema kind '${kind}'`);
    }
  }

  if (exact && deque.length !== 0) {
    throw new Error(`Trailing unconsumed bits in BitDeque (${deque.length} bits remaining)`);
  }
  return results[0];
}

/**
 * Push a byte buffer into a BitDeque (MSB-first per byte), stripping trailing
 * zero-padding beyond `totalBits` if specified.
 */
export function writeBytesToDeque(bytes, deque, totalBits = bytes.length * 8) {
  let rem = totalBits;
  for (let i = 0; i < bytes.length && rem > 0; i++) {
    if (rem >= 8) {
      deque.pushBits(bytes[i], 8);
      rem -= 8;
    } else {
      deque.pushBits(bytes[i] >>> (8 - rem), rem);
      rem = 0;
    }
  }
}

/**
 * Drain a BitDeque into a zero-padded Uint8Array (exact k-wire byte framing).
 */
export function dequeToPaddedBytes(deque) {
  const totalBits = deque.length;
  const byteLen = Math.ceil(totalBits / 8);
  const out = Buffer.alloc(byteLen);
  let byteIdx = 0;
  let rem = totalBits;
  while (rem >= 8) {
    out[byteIdx++] = deque.shiftBits(8);
    rem -= 8;
  }
  if (rem > 0) {
    out[byteIdx++] = (deque.shiftBits(rem) << (8 - rem)) & 0xff;
  }
  return out;
}

/**
 * Decode the k-wire envelope header without reading the payload. The raw
 * property list retains open markers. The layout property list treats
 * the listed edges as the concrete wire layout.
 */
export function splitWireHeaderOnly(buffer, { quota = null } = {}) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const full = new BitDeque(-1, { quota });
  const totalBits = bytes.length * 8;
  writeBytesToDeque(bytes, full, totalBits);

  const patternValue = decodeDequeToValue(full, CORE_PATTERN_PROPERTY_LIST, 0, { exact: false });
  const headerBitLen = totalBits - full.length;
  full.release();

  const rawPlist = patternValueToPropertyList(patternValue);
  let canonicalOrder = true;
  const plist = rawPlist.map(([kind, edges]) => {
    for (let i = 1; i < edges.length; i++) {
      if (compareLabels(edges[i - 1][0], edges[i][0]) >= 0) {
        canonicalOrder = false;
        break;
      }
    }
    if (kind === "open-union") return ["closed-union", edges];
    if (kind === "open-product") return ["closed-product", edges];
    return [kind, edges];
  });

  return { plist, rawPlist, headerBitLen, canonicalOrder };
}

/**
 * Decode an enveloped k-wire byte buffer (`encode(pattern_value) encode(payload)`)
 * strictly iteratively into `{ plist, payloadDeque }`.
 *
 * Rejects malformed headers, truncated streams, invalid ordinals, and nonzero
 * trailing padding bits (matching WIRE_FORMAT.md).
 */
export function splitEnvelopedWire(buffer, { quota = null, trusted = false } = {}) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const full = new BitDeque(-1, { quota });
  writeBytesToDeque(bytes, full, bytes.length * 8);

  // Decode the pattern header using K's CORE_PATTERN_PROPERTY_LIST
  const patternValue = decodeDequeToValue(full, CORE_PATTERN_PROPERTY_LIST, 0, { exact: false });
  const rawPlist = patternValueToPropertyList(patternValue);
  // Concrete k-wire headers may tag value-derived variants/products as `open-union` /
  // `open-product`, whose wire
  // encoding is identical to `closed-union` / `closed-product` over their listed edges.
  const plist = rawPlist.map(([kind, edges]) => {
    if (kind === "open-union") return ["closed-union", edges];
    if (kind === "open-product") return ["closed-product", edges];
    return [kind, edges];
  });

  const payloadDeque = new BitDeque(-2, { prodSchema: plist, consSchema: plist, quota });
  if (trusted) {
    const fixed = fixedSchemaBitWidth(plist, 0);
    if (fixed >= 0) {
      if (full.length < fixed) {
        full.release();
        payloadDeque.release();
        throw new Error("Malformed k-wire envelope payload (truncated)");
      }
      let rem = fixed;
      while (rem > 0) {
        const chunk = rem > 32 ? 32 : rem;
        payloadDeque.pushBits(full.shiftBits(chunk), chunk);
        rem -= chunk;
      }
      full.release();
      payloadDeque.close();
      return { plist, payloadDeque };
    }
  }

  // Validate and extract exact payload bits by running DPDA copy into payloadDeque,
  // then (unless trusted) verify all remaining bits (< 8) are zero trailing byte padding.
  const copyState = createDpdaCopy(plist, 0);
  const res = stepDpdaCopy(full, payloadDeque, copyState);
  if (res !== DPDA_RESULT.DONE) {
    full.release();
    payloadDeque.release();
    throw new Error("Malformed k-wire envelope payload (truncated or invalid union ordinal)");
  }
  if (!trusted) {
    if (full.length >= 8) {
      const extra = full.length;
      full.release();
      payloadDeque.release();
      throw new Error(`Malformed k-wire envelope: ${extra} trailing bits after payload`);
    }
    if (full.length > 0) {
      const pad = full.shiftBits(full.length);
      if (pad !== 0) {
        full.release();
        payloadDeque.release();
        throw new Error(`Malformed k-wire envelope: nonzero trailing padding bits (0b${pad.toString(2)})`);
      }
    }
  }
  full.release();
  payloadDeque.close();
  return { plist, payloadDeque };
}

/**
 * Frame a closed `plist` + payload `BitDeque` into a complete enveloped k-wire
 * `Uint8Array`, 100% bit-exact with `encodeToWire` in `codecs/runtime/prefix-codec.mjs`.
 */
export function frameEnvelopedWire(plist, payloadDeque) {
  const headerVal = propertyListToPatternValue(plist);
  const out = new BitDeque(-3);
  encodePayloadToDeque(headerVal, CORE_PATTERN_PROPERTY_LIST, out, 0);
  out.pushFromDeque(payloadDeque);
  const bytes = dequeToPaddedBytes(out);
  out.release();
  return bytes;
}

/**
 * Convenience bridge: encode a K `Value` under closed `plist` to enveloped k-wire bytes
 * using K's canonical `encodeToWire`.
 */
export function encodeValueToEnvelopedWire(value, plist) {
  return encodeToWire(value, plist);
}

export function decodeEnvelopedWireToValue(bytes) {
  return decodeWire(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));
}

// --- Pattern Value <-> Property List helpers (using K's canonical pattern codec) ---

function patternValueToPropertyList(patternValue) {
  // Reuse K's canonical decoder by encoding only header? Better: convert directly!
  // Pattern value matches CORE_PATTERN_PROPERTY_LIST (list of node variants).
  const nodes = [];
  let cur = patternValue;
  while (isVariant(cur) && cur.tag === "cons") {
    const nodeVal = cur.value.product.car;
    const kind = nodeVal.tag;
    const edges = [];
    if (kind !== "any") {
      let ecur = nodeVal.value;
      while (isVariant(ecur) && ecur.tag === "cons") {
        const edgeProd = ecur.value.product.car.product;
        const label = decodeKStringValue(edgeProd.label);
        const target = decodeKBitsUint(edgeProd.target);
        edges.push([label, target]);
        ecur = ecur.value.product.cdr;
      }
    }
    nodes.push([kind, edges]);
    cur = cur.value.product.cdr;
  }
  return nodes;
}

function propertyListToPatternValue(plist) {
  // Use K's own `encodeToWire` header or direct conversion via `patternToPropertyList`.
  // Build canonical pattern[] Value directly matching CORE_PATTERN_PROPERTY_LIST!
  let listVal = Value.variant("nil", Value.product({}));
  for (let i = plist.length - 1; i >= 0; i--) {
    const [kind, edges] = plist[i];
    let nodeVal;
    if (kind === "any") {
      nodeVal = Value.variant("any", Value.product({}));
    } else {
      let edgeList = Value.variant("nil", Value.product({}));
      for (let j = edges.length - 1; j >= 0; j--) {
        const [label, target] = edges[j];
        const edgeProd = Value.product({
          label: encodeKStringValue(label),
          target: encodeKBitsUint(target)
        });
        edgeList = Value.variant("cons", Value.product({ car: edgeProd, cdr: edgeList }));
      }
      nodeVal = Value.variant(kind, edgeList);
    }
    listVal = Value.variant("cons", Value.product({ car: nodeVal, cdr: listVal }));
  }
  return listVal;
}

function decodeKBitsUint(bitsVal) {
  // `bits[]` target indices in WIRE_FORMAT.md / prefix-codec.mjs are LSB-first (`01_` = 2)
  let acc = 0;
  let place = 1;
  let cur = bitsVal;
  while (isVariant(cur) && cur.tag !== "_") {
    if (cur.tag === "1") acc += place;
    place *= 2;
    cur = cur.value;
  }
  return acc;
}

function encodeKBitsUint(n) {
  const unit = Value.product({});
  if (n === 0) return Value.variant("_", unit);
  const bits = [];
  let v = n;
  while (v > 0) {
    bits.push(v & 1 ? "1" : "0");
    v = Math.floor(v / 2);
  }
  let cur = Value.variant("_", unit);
  for (let i = bits.length - 1; i >= 0; i--) {
    cur = Value.variant(bits[i], cur);
  }
  return cur;
}

function decodeKStringValue(strVal) {
  return stringValueToText(strVal);
}

function encodeKStringValue(str) {
  return textToStringValue(str);
}

// --- Strictly Iterative, Resumable 1-State Pushdown Steppers & Schema Cursor ---

/**
 * Create a resumable 1-state schema DPDA cursor initialized with a single node
 * ID or a front-to-back residual node list `[v_1, ..., v_k]`.
 *
 * Internally stores `stack` in LIFO order (head `v_1` at `stack[stack.length - 1]`).
 */
export function createSchemaCursor(plist, nodes = [0]) {
  const list = typeof nodes === "number" ? [nodes] : [...nodes];
  const stack = new Array(list.length);
  for (let i = 0; i < list.length; i++) {
    stack[i] = list[list.length - 1 - i];
  }
  return { plist, stack };
}

/**
 * Return the cursor's current residual node list in front-to-back order `[v_1, ..., v_k]`.
 */
export function cursorNodeList(cursor) {
  const { stack } = cursor;
  const out = new Array(stack.length);
  for (let i = 0; i < stack.length; i++) {
    out[i] = stack[stack.length - 1 - i];
  }
  return out;
}

/**
 * Unified strictly iterative 1-state schema DPDA stepper.
 *
 * Advances `cursor` across `srcDeque` according to the node-list prefix
 * derivative rules; if `dstDeque` is provided, mirrors every shifted tag code
 * into `dstDeque` (providing both `dpda_skip` and `dpda_copy` from one core loop).
 */
export function stepSchemaCursor(srcDeque, cursor, dstDeque = null) {
  const { plist, stack } = cursor;
  while (stack.length > 0) {
    const nodeId = stack[stack.length - 1];
    const node = plist[nodeId];
    if (!node) return DPDA_RESULT.FAILED;
    const [kind, edges] = node;
    if (kind === "closed-product") {
      stack.pop();
      for (let i = edges.length - 1; i >= 0; i--) {
        stack.push(edges[i][1]);
      }
    } else if (kind === "closed-union") {
      if (edges.length === 0) return DPDA_RESULT.FAILED;
      const w = choiceWidth(edges.length);
      let ord = 0;
      if (w > 0) {
        if (!srcDeque.hasBits(w)) {
          return srcDeque.isOpen ? DPDA_RESULT.NEED_BITS : DPDA_RESULT.FAILED;
        }
        ord = srcDeque.shiftBits(w);
        srcDeque.aligned = false;
      }
      if (ord >= edges.length) return DPDA_RESULT.FAILED;
      if (dstDeque && w > 0) dstDeque.pushBits(ord, w);
      stack.pop();
      stack.push(edges[ord][1]);
    } else {
      return DPDA_RESULT.FAILED;
    }
  }
  return DPDA_RESULT.DONE;
}

export function createDpdaSkip(plist, rootId = 0) {
  return createSchemaCursor(plist, rootId);
}

export function stepDpdaSkip(srcDeque, state) {
  return stepSchemaCursor(srcDeque, state, null);
}

export function createDpdaCopy(plist, rootId = 0) {
  return createSchemaCursor(plist, rootId);
}

export function stepDpdaCopy(srcDeque, dstDeque, state) {
  return stepSchemaCursor(srcDeque, state, dstDeque);
}

function readBitsFromBuffer(bytes, bitOffset, width, limitBits) {
  if (width <= 0) return 0;
  if (bitOffset < 0 || bitOffset + width > limitBits) return -1;
  let val = 0;
  for (let i = 0; i < width; i++) {
    const pos = bitOffset + i;
    const bit = (bytes[Math.floor(pos / 8)] >>> (7 - (pos & 7))) & 1;
    val = ((val << 1) | bit) >>> 0;
  }
  return val;
}

// Consume one complete value. The stack contains just the pending product
// fields and singleton alternatives. A multiway choice consumes input, so
// returning to it can never constitute a zero-bit cycle.
export function skipPackedValue(bytes, start, plist, root, limit = bytes.length * 8) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(limit) ||
      start < 0 || start > limit || limit > bytes.length * 8) {
    throw new RangeError("Invalid packed value bounds");
  }
  let pos = start;
  let id = root;
  const stack = [];
  const active = new Map();
  const empty = new Set();
  for (;;) {
    const node = plist[id];
    if (!node) throw new TypeError(`Invalid schema node ${id}`);
    const [kind, edges] = node;
    if (kind === "closed-union" && edges.length > 1) {
      const width = choiceWidth(edges.length);
      const ord = readBitsFromBuffer(bytes, pos, width, limit);
      if (ord < 0) throw new TypeError(`Truncated k-wire buffer at bit offset ${pos}`);
      if (ord >= edges.length) throw new TypeError(`Invalid union ordinal ${ord} at node ${id}`);
      pos += width;
      id = edges[ord][1];
      continue;
    }
    if (kind === "closed-union" && !edges.length) throw new TypeError("Invalid input tag in empty union");
    if (kind !== "closed-product" && kind !== "closed-union") {
      throw new TypeError(`Cannot scan unresolved or open node ${id}`);
    }
    if (edges.length && !empty.has(id)) {
      if (active.get(id) === pos) throw new TypeError(`Zero-bit cycle at node ${id}`);
      active.set(id, pos);
      stack.push({ id, start: pos, next: 1 });
      id = edges[0][1];
      continue;
    }
    while (stack.length) {
      const top = stack.at(-1);
      const children = plist[top.id][1];
      if (top.next < children.length) {
        id = children[top.next++][1];
        break;
      }
      // A completed zero-bit subtree always has the same empty encoding.
      // Its siblings are legal even when they start at the same position.
      if (top.start === pos) empty.add(top.id);
      active.delete(top.id);
      stack.pop();
    }
    if (!stack.length) return pos;
  }
}

/**
 * Scan an immutable packed `k-wire` byte buffer starting at any aligned bit
 * offset `(startBitOffset, nodes)` represented as a residual node list
 * `[v_1, ..., v_k]` of `plist` (Definition 2.3).
 *
 * Modes:
 * - `mode: "tag"`   — normalizes leading products, reads the head union tag at
 *                     `startBitOffset`, and returns the updated aligned offset
 *                     and normalized residual node list.
 * - `mode: "value"` — skips the complete sub-value conforming to `nodes[0]`
 *                     via the 1-state schema DPDA without copying into a
 *                     `BitDeque`, returning the new aligned offset and remaining
 *                     continuation `nodes.slice(1)` (normalized if `normalize: true`).
 */
export function scanBufferAlignedOffset(
  bytes,
  startBitOffset,
  plist,
  nodes = [0],
  { mode = "value", totalBits = null, normalize = false } = {}
) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const limitBits = totalBits === null ? buf.length * 8 : totalBits;
  if (!Number.isInteger(startBitOffset) || startBitOffset < 0 || startBitOffset > limitBits) {
    return {
      ok: false,
      reason: `startBitOffset ${startBitOffset} out of bounds [0..${limitBits}]`
    };
  }
  const list = typeof nodes === "number" ? [nodes] : [...nodes];

  if (mode === "tag") {
    let norm;
    try {
      norm = normalizeNodeList(plist, list);
    } catch (err) {
      return { ok: false, reason: err.message };
    }
    if (norm.length === 0) {
      return { ok: false, reason: "aligned offset is already at end of value" };
    }
    const headId = norm[0];
    const headNode = plist[headId];
    if (!headNode || headNode[0] !== "closed-union") {
      return {
        ok: false,
        reason: `expected closed-union at node ${headId}, got '${headNode ? headNode[0] : "missing"}'`
      };
    }
    const edges = headNode[1];
    if (edges.length === 0) {
      return { ok: false, reason: `empty closed-union at node ${headId}` };
    }
    const w = choiceWidth(edges.length);
    const ord = w > 0 ? readBitsFromBuffer(buf, startBitOffset, w, limitBits) : 0;
    if (ord < 0) {
      return {
        ok: false,
        reason: `truncated k-wire buffer: needed ${w} bits at bit offset ${startBitOffset}`
      };
    }
    const step = stepNodeListTag(plist, norm, ord);
    if (!step.ok) return step;
    return {
      ok: true,
      bitOffset: startBitOffset + w,
      headNodeId: step.headNodeId,
      label: step.label,
      ordinal: step.ordinal,
      width: step.width,
      targetId: step.targetId,
      nodes: step.nextNodes,
      complete: step.nextNodes.length === 0
    };
  }

  if (mode === "value") {
    if (list.length === 0) {
      return { ok: true, bitOffset: startBitOffset, headNodeId: null, nodes: [], complete: true };
    }
    const headNodeId = list[0];
    const rest = list.slice(1);
    let bitOffset;
    let outNodes;
    let complete;
    try {
      bitOffset = skipPackedValue(buf, startBitOffset, plist, headNodeId, limitBits);
      outNodes = normalize ? normalizeNodeList(plist, rest) : rest;
      complete = nodeListComplete(plist, outNodes);
    } catch (err) {
      return { ok: false, reason: err.message };
    }
    return {
      ok: true,
      bitOffset,
      headNodeId,
      nodes: outNodes,
      complete
    };
  }

  return { ok: false, reason: `unknown scan mode '${mode}'` };
}

export function createDpdaCoerce(srcPlist, srcRoot, dstPlist, dstRoot) {
  return { srcPlist, dstPlist, stack: [{ s: srcRoot, d: dstRoot }] };
}

export function stepDpdaCoerce(srcDeque, dstDeque, state) {
  const { srcPlist, dstPlist, stack } = state;
  while (stack.length > 0) {
    const { s, d } = stack[stack.length - 1];
    const [sKind, sEdges] = srcPlist[s];
    const [dKind, dEdges] = dstPlist[d];

    if (sKind === "closed-product" && dKind === "closed-product") {
      if (sEdges.length !== dEdges.length) return DPDA_RESULT.FAILED;
      stack.pop();
      for (let i = sEdges.length - 1; i >= 0; i--) {
        if (sEdges[i][0] !== dEdges[i][0]) return DPDA_RESULT.FAILED;
        stack.push({ s: sEdges[i][1], d: dEdges[i][1] });
      }
    } else if (sKind === "closed-union" && dKind === "closed-union") {
      if (sEdges.length === 0 || dEdges.length === 0) return DPDA_RESULT.FAILED;
      const sw = choiceWidth(sEdges.length);
      let sOrd = 0;
      if (sw > 0) {
        if (!srcDeque.hasBits(sw)) {
          return srcDeque.isOpen ? DPDA_RESULT.NEED_BITS : DPDA_RESULT.FAILED;
        }
        sOrd = srcDeque.shiftBits(sw);
        srcDeque.aligned = false;
      }
      if (sOrd >= sEdges.length) return DPDA_RESULT.FAILED;
      const [label, sNext] = sEdges[sOrd];
      const dOrd = dEdges.findIndex(([l]) => l === label);
      if (dOrd < 0) return DPDA_RESULT.FAILED;
      const dw = choiceWidth(dEdges.length);
      if (dw > 0) dstDeque.pushBits(dOrd, dw);
      stack.pop();
      stack.push({ s: sNext, d: dEdges[dOrd][1] });
    } else {
      return DPDA_RESULT.FAILED;
    }
  }
  return DPDA_RESULT.DONE;
}
