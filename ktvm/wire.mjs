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
  patternToKValue,
  CORE_PATTERN_PROPERTY_LIST
} from "../codecs/runtime/prefix-codec.mjs";
import { stringValueToText } from "../codecs/runtime/unicode-string.mjs";
import { BitDeque } from "./bit-deque.mjs";
import {
  compareLabels,
  fixedSchemaBitWidth,
  normalizeNodeList,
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
      const vals = results.splice(results.length - frame.labels.length);
      const fields = {};
      frame.labels.forEach((label, i) => setOwnField(fields, label, vals[i]));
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
    const width = Math.min(rem, 8);
    deque.pushBits(bytes[i] >>> (8 - width), width);
    rem -= width;
  }
}

/**
 * Drain a BitDeque into a zero-padded Uint8Array (exact k-wire byte framing).
 */
export function dequeToPaddedBytes(deque) {
  const out = Buffer.alloc(Math.ceil(deque.length / 8));
  for (let i = 0; i < out.length; i++) {
    const width = Math.min(deque.length, 8);
    out[i] = deque.shiftBits(width) << (8 - width);
  }
  return out;
}

/**
 * Shift the pattern header off `deque`, using K's CORE_PATTERN_PROPERTY_LIST.
 *
 * Concrete k-wire headers may tag value-derived variants/products as `open-union` /
 * `open-product`, whose wire encoding is identical to `closed-union` / `closed-product`
 * over their listed edges, so `plist` has the closed kinds.
 */
function shiftWireHeader(deque) {
  const patternValue = decodeDequeToValue(deque, CORE_PATTERN_PROPERTY_LIST, 0, { exact: false });
  const rawPlist = patternValueToPropertyList(patternValue);
  return { rawPlist, plist: rawPlist.map(([kind, edges]) => [kind.replace("open-", "closed-"), edges]) };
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

  const { rawPlist, plist } = shiftWireHeader(full);
  const headerBitLen = totalBits - full.length;
  full.release();

  const canonicalOrder = rawPlist.every(([, edges]) =>
    edges.every(([label], i) => i === 0 || compareLabels(edges[i - 1][0], label) < 0)
  );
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

  const { plist } = shiftWireHeader(full);

  const payloadDeque = new BitDeque(-2, { prodSchema: plist, consSchema: plist, quota });
  const reject = (reason) => {
    full.release();
    payloadDeque.release();
    throw new Error(`Malformed k-wire envelope${reason}`);
  };
  const fixed = trusted ? fixedSchemaBitWidth(plist, 0) : -1;
  if (fixed >= 0) {
    if (full.length < fixed) reject(" payload (truncated)");
    for (let rem = fixed; rem > 0; rem -= 32) {
      const chunk = Math.min(rem, 32);
      payloadDeque.pushBits(full.shiftBits(chunk), chunk);
    }
  } else {
    // Validate and extract exact payload bits by running DPDA copy into payloadDeque,
    // then (unless trusted) verify all remaining bits (< 8) are zero trailing byte padding.
    if (stepDpdaCopy(full, payloadDeque, createDpdaCopy(plist, 0)) !== DPDA_RESULT.DONE) {
      reject(" payload (truncated or invalid union ordinal)");
    }
    if (!trusted) {
      if (full.length >= 8) reject(`: ${full.length} trailing bits after payload`);
      const pad = full.shiftBits(full.length);
      if (pad !== 0) reject(`: nonzero trailing padding bits (0b${pad.toString(2)})`);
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
  const out = new BitDeque(-3);
  encodePayloadToDeque(patternToKValue(plist), CORE_PATTERN_PROPERTY_LIST, out, 0);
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

// --- Pattern Value -> Property List ---

function listItems(listValue) {
  const items = [];
  for (let cur = listValue; cur.tag === "cons"; cur = cur.value.product.cdr) {
    items.push(cur.value.product.car);
  }
  return items;
}

/** Property list of a value that conforms to CORE_PATTERN_PROPERTY_LIST (a list of node variants). */
function patternValueToPropertyList(patternValue) {
  return listItems(patternValue).map(({ tag, value }) => [
    tag,
    tag === "any"
      ? []
      : listItems(value).map(({ product }) => [stringValueToText(product.label), decodeKBitsUint(product.target)])
  ]);
}

function decodeKBitsUint(bitsVal) {
  // `bits[]` target indices in WIRE_FORMAT.md / prefix-codec.mjs are LSB-first (`01_` = 2)
  let acc = 0;
  let place = 1;
  for (let cur = bitsVal; cur.tag !== "_"; cur = cur.value) {
    if (cur.tag === "1") acc += place;
    place *= 2;
  }
  return acc;
}

// --- Strictly Iterative, Resumable 1-State Pushdown Steppers & Schema Cursor ---

/**
 * Create a resumable 1-state schema DPDA cursor initialized with a single node
 * ID or a front-to-back residual node list `[v_1, ..., v_k]`.
 *
 * Internally stores `stack` in LIFO order (head `v_1` at `stack[stack.length - 1]`).
 */
export function createSchemaCursor(plist, nodes = [0]) {
  return { plist, stack: (typeof nodes === "number" ? [nodes] : [...nodes]).reverse() };
}

/**
 * Return the cursor's current residual node list in front-to-back order `[v_1, ..., v_k]`.
 */
export function cursorNodeList(cursor) {
  return [...cursor.stack].reverse();
}

/** Shift the ordinal of a union with `count` tags, or return -1 when its bits are not there. */
function shiftOrdinal(srcDeque, count) {
  const width = choiceWidth(count);
  if (width === 0) return 0;
  if (!srcDeque.hasBits(width)) return -1;
  const ordinal = srcDeque.shiftBits(width);
  srcDeque.aligned = false;
  return ordinal;
}

function resultWithoutBits(srcDeque) {
  return srcDeque.isOpen ? DPDA_RESULT.NEED_BITS : DPDA_RESULT.FAILED;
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
      const ord = shiftOrdinal(srcDeque, edges.length);
      if (ord < 0) return resultWithoutBits(srcDeque);
      if (ord >= edges.length) return DPDA_RESULT.FAILED;
      if (dstDeque) dstDeque.pushBits(ord, choiceWidth(edges.length));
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
    const bit = (bytes[pos >>> 3] >>> (7 - (pos & 7))) & 1;
    val = ((val << 1) | bit) >>> 0;
  }
  return val;
}

const refuse = (reason) => ({ ok: false, reason });

/** `normalizeNodeList`, with a refusal in place of the exception. */
function tryNormalize(plist, nodes) {
  try {
    return normalizeNodeList(plist, nodes);
  } catch (err) {
    return refuse(err.message);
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
    return refuse(`startBitOffset ${startBitOffset} out of bounds [0..${limitBits}]`);
  }
  const list = typeof nodes === "number" ? [nodes] : [...nodes];
  if (mode === "tag") return scanTag(buf, startBitOffset, plist, list, limitBits);
  if (mode === "value") return scanValue(buf, startBitOffset, plist, list, limitBits, normalize);
  return refuse(`unknown scan mode '${mode}'`);
}

const truncated = (width, bitOffset) =>
  refuse(`truncated k-wire buffer: needed ${width} bits at bit offset ${bitOffset}`);

function scanTag(buf, startBitOffset, plist, list, limitBits) {
  const norm = tryNormalize(plist, list);
  if (norm.reason) return norm;
  if (norm.length === 0) return refuse("aligned offset is already at end of value");
  const headId = norm[0];
  const edges = plist[headId][1]; // a normalized list starts with a closed union
  if (edges.length === 0) return refuse(`empty closed-union at node ${headId}`);
  const w = choiceWidth(edges.length);
  const ord = readBitsFromBuffer(buf, startBitOffset, w, limitBits);
  if (ord < 0) return truncated(w, startBitOffset);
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

function scanValue(buf, startBitOffset, plist, list, limitBits, normalize) {
  if (list.length === 0) {
    return { ok: true, bitOffset: startBitOffset, headNodeId: null, nodes: [], complete: true };
  }
  const [headNodeId, ...rest] = list;
  const stack = [headNodeId];
  let bitOffset = startBitOffset;
  const zeroBitUnionSeen = new Set();

  while (stack.length > 0) {
    const nodeId = stack.pop();
    const node = plist[nodeId];
    if (!node) return refuse(`invalid schema node ${nodeId}`);
    const [kind, edges] = node;
    if (kind === "closed-product") {
      // Normalize leading products with cycle protection
      const normHead = tryNormalize(plist, [nodeId]);
      if (normHead.reason) return normHead;
      stack.push(...normHead.reverse());
    } else if (kind === "closed-union") {
      if (edges.length === 0) return refuse(`empty closed-union at node ${nodeId}`);
      const w = choiceWidth(edges.length);
      const ord = readBitsFromBuffer(buf, bitOffset, w, limitBits);
      if (ord < 0) return truncated(w, bitOffset);
      if (w > 0) {
        bitOffset += w;
        zeroBitUnionSeen.clear();
      } else {
        if (zeroBitUnionSeen.has(nodeId)) return refuse(`unguarded 0-bit union cycle at node ${nodeId}`);
        zeroBitUnionSeen.add(nodeId);
      }
      if (ord >= edges.length) {
        return refuse(`invalid union ordinal ${ord} (expected < ${edges.length}) at node ${nodeId}`);
      }
      stack.push(edges[ord][1]);
    } else {
      return refuse(`cannot scan non-closed schema kind '${kind}'`);
    }
  }

  const restNorm = tryNormalize(plist, rest);
  if (restNorm.reason) return restNorm;
  return {
    ok: true,
    bitOffset,
    headNodeId,
    nodes: normalize ? restNorm : rest,
    complete: restNorm.length === 0
  };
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
      const sOrd = shiftOrdinal(srcDeque, sEdges.length);
      if (sOrd < 0) return resultWithoutBits(srcDeque);
      if (sOrd >= sEdges.length) return DPDA_RESULT.FAILED;
      const [label, sNext] = sEdges[sOrd];
      const dOrd = dEdges.findIndex(([l]) => l === label);
      if (dOrd < 0) return DPDA_RESULT.FAILED;
      dstDeque.pushBits(dOrd, choiceWidth(dEdges.length));
      stack.pop();
      stack.push({ s: sNext, d: dEdges[dOrd][1] });
    } else {
      return DPDA_RESULT.FAILED;
    }
  }
  return DPDA_RESULT.DONE;
}
