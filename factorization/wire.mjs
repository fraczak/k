import { isDeepStrictEqual } from "node:util";
import { Buffer } from "node:buffer";
import { checkedPropertyList } from "../codecs/runtime/pattern-json.mjs";
import { effectiveWirePattern, makeWireHeaderMatcher, readBitsAt } from "../codecs/runtime/prefix-codec.mjs";
import { BitDeque } from "../ktvm/bit-deque.mjs";
import { isClosedPlist, schemasEquivalent } from "../ktvm/schema.mjs";
import {
  createDpdaCoerce, decodeDequeToValue, DPDA_RESULT, encodePayloadToDeque, frameEnvelopedWire,
  skipPackedValue, splitWireHeaderOnly, stepDpdaCoerce
} from "../ktvm/wire.mjs";
import { bind } from "./patterns.mjs";
import { allocate, resolve } from "./actions.mjs";
import { compileTransformations } from "./grammars.mjs";

function frame(pattern, write) {
  const bits = new BitDeque(-1);
  try {
    write(bits);
    return Buffer.from(frameEnvelopedWire(pattern, bits));
  } finally {
    bits.release();
  }
}

function checkPadding(wire, end) {
  const padding = wire.length * 8 - end;
  if (padding < 0 || padding >= 8 || readBitsAt(wire, end, padding)) {
    throw new TypeError("Invalid wire padding");
  }
}

// The read side of a closed kTVM deque, bounded by a single saved value.
// Each use has its own cursor, even when the factor repeats a handle.
class SpanReader {
  constructor(wire, start, end) {
    this.wire = wire;
    this.pos = start;
    this.end = end;
    this.isOpen = false;
  }

  get length() { return this.end - this.pos; }
  hasBits(width) { return width <= this.length; }
  shiftBits(width) {
    if (!this.hasBits(width)) throw new TypeError("Truncated wire span");
    const value = readBitsAt(this.wire, this.pos, width);
    this.pos += width;
    return value;
  }
}

export function prepare(plan, input, fixed) {
  const wire = Buffer.from(input);
  const { rawPlist, plist: layout, headerBitLen, canonicalOrder } = splitWireHeaderOnly(wire);
  if (!canonicalOrder) throw new TypeError("Input labels are out of wire order");
  const effective = effectiveWirePattern(wire, rawPlist, headerBitLen);
  if (fixed && !isDeepStrictEqual(effective, fixed.binding.input)) {
    throw new TypeError("Unexpected effective input for compiled grammars");
  }
  const binding = fixed?.binding ?? bind(plan.signature, effective);
  const grammars = fixed?.grammars ?? compileTransformations(plan.signature, binding);
  let entries;
  const closed = frame(plan.inputPattern, bits => {
    const result = allocate(grammars.input, wire, headerBitLen, bits, fixed?.run);
    checkPadding(wire, result.end);
    entries = result.entries;
  });
  return { wire: closed, entries, binding, grammars, source: { wire, layout }, signature: plan.signature };
}

// A span always carries its source node. Even a saved tag can change
// both position and width in the destination union.
function recode(bits, source, span, target, dest) {
  const payload = new SpanReader(source.wire, span.start, span.end);
  const state = createDpdaCoerce(source.layout, span.source, target, dest);
  if (stepDpdaCoerce(payload, bits, state) !== DPDA_RESULT.DONE || payload.length) {
    throw new TypeError("Saved span cannot be written under the output pattern");
  }
}

export function writeClosedValue(pattern, value) {
  return frame(pattern, bits => encodePayloadToDeque(value, pattern, bits));
}

// The two fixed layouts belong to the compiled plan. Cache only their
// headers. An equivalent graph with different numbering still has to pass
// the structural comparison, and every payload is checked in either case.
const closedHeaders = new WeakMap();

function closedPayloadStart(pattern, wire) {
  let header = closedHeaders.get(pattern);
  if (!header) {
    header = makeWireHeaderMatcher(pattern);
    closedHeaders.set(pattern, header);
  }
  if (header.matches(wire)) return header.bitLength;

  const { rawPlist, canonicalOrder, headerBitLen } = splitWireHeaderOnly(wire);
  if (!canonicalOrder) throw new TypeError("Closed labels are out of wire order");
  if (!isClosedPlist(rawPlist) || !schemasEquivalent(pattern, 0, checkedPropertyList(rawPlist), 0)) {
    throw new TypeError("Unexpected closed pattern");
  }
  return headerBitLen;
}

export function readClosedValue(pattern, wire) {
  const start = closedPayloadStart(pattern, wire);
  const end = skipPackedValue(wire, start, pattern, 0);
  checkPadding(wire, end);
  return decodeDequeToValue(new SpanReader(wire, start, end), pattern);
}

export function restore(plan, prepared, wire, fixed) {
  const { signature, entries, binding, grammars, source } = prepared;
  if (signature !== plan.signature) throw new TypeError("Preparation belongs to a different factor");
  if (fixed && grammars !== fixed.grammars) throw new TypeError("Preparation belongs to different grammars");
  const start = closedPayloadStart(plan.outputPattern, wire);
  const target = binding.output.map(([kind, edges]) => [kind.replace("open-", "closed-"), edges]);
  return frame(binding.output, bits => {
    const end = resolve(grammars.output, wire, start, bits, entries,
      (span, dest) => recode(bits, source, span, target, dest), fixed?.run);
    checkPadding(wire, end);
  });
}
