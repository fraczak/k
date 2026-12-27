import { Buffer } from "node:buffer";
import { choiceWidth, effectiveWirePattern, readBitsAt } from "../codecs/runtime/prefix-codec.mjs";
import { BitDeque } from "../ktvm/bit-deque.mjs";
import { schemasEquivalent } from "../ktvm/schema.mjs";
import {
  createDpdaCoerce, decodeDequeToValue, DPDA_RESULT, encodePayloadToDeque, frameEnvelopedWire,
  splitEnvelopedWire, splitWireHeaderOnly, stepDpdaCoerce
} from "../ktvm/wire.mjs";
import { bind, ports, privateLabel } from "./patterns.mjs";

function frame(pattern, write) {
  const bits = new BitDeque(-1);
  try {
    write(bits);
    return Buffer.from(frameEnvelopedWire(pattern, bits));
  } finally {
    bits.release();
  }
}

function writeTag(bits, ordinal, count) {
  const width = choiceWidth(count);
  if (width) bits.pushBits(ordinal, width);
}

// Least significant digit first, terminated by the third alternative.
function writeHandle(bits, index) {
  while (index) {
    bits.pushBits(index % 2, 2);
    index = Math.floor(index / 2);
  }
  bits.pushBits(2, 2);
}

function readHandle(value) {
  let index = 0;
  let place = 1;
  while (value.tag !== "_") {
    if (!Number.isSafeInteger(place) || (value.tag === "0" && value.value.tag === "_")) {
      throw new TypeError("Invalid handle encoding");
    }
    index += Number(value.tag) * place;
    place *= 2;
    value = value.value;
  }
  return index;
}

export function prepare(plan, input) {
  const wire = Buffer.from(input);
  const { rawPlist, plist: layout, headerBitLen, canonicalOrder } = splitWireHeaderOnly(wire);
  if (!canonicalOrder) throw new TypeError("Input labels are out of wire order");
  const binding = bind(plan.signature, effectiveWirePattern(wire, rawPlist, headerBitLen));
  const entries = [];
  let pos = headerBitLen;
  const active = new Set();

  function readTag(edges) {
    const width = choiceWidth(edges.length);
    const ordinal = readBitsAt(wire, pos, width);
    pos += width;
    if (!edges[ordinal]) throw new TypeError("Invalid input tag");
    return edges[ordinal];
  }

  function write(bits) {
    function reserve(entry) {
      writeHandle(bits, entries.length);
      entries.push(entry);
      return entry;
    }

    // A span for an unlisted variant includes its source ordinal.
    function union(s, d, edges, kind, listed) {
      const start = pos;
      const [label, child] = readTag(edges);
      const ordinal = listed.findIndex(([l]) => l === label);
      const count = listed.length + Number(kind === "open-union");
      if (ordinal >= 0) {
        writeTag(bits, ordinal, count);
        visit(child, listed[ordinal][1]);
      } else {
        if (kind !== "open-union") throw new TypeError("Unexpected input tag");
        writeTag(bits, listed.length, count);
        const span = reserve({ role: d, source: s, start });
        visit(child);
        span.end = pos;
      }
    }

    function product(d, edges, kind, listed) {
      const expected = new Map(listed);
      // One remainder per occurrence of an open signature node. Extra
      // fields can straddle listed fields, so each needs its own span.
      const remainder = kind === "open-product" ? { role: d, fields: new Map() } : null;
      for (const [label, child] of edges) {
        if (expected.has(label)) {
          visit(child, expected.get(label));
        } else {
          if (!remainder) throw new TypeError("Unexpected input field");
          const start = pos;
          visit(child);
          remainder.fields.set(label, { source: child, start, end: pos });
        }
      }
      // The private field sorts last and is present even for an empty map.
      if (remainder) reserve(remainder);
    }

    // With no declared node, consume exactly one source subtree silently.
    // A repeated node at the same offset is a cycle only on the active path.
    function visit(s, d = null) {
      const key = s + ":" + pos;
      if (active.has(key)) throw new TypeError("Zero-bit cycle in input");
      active.add(key);
      // Read using the witnessed input, before unification changes tag sets.
      const [kind, edges] = binding.input[s];
      const [declared, listed] = d === null ? [] : plan.signature[d];
      if (kind === "any") throw new TypeError("Input visits an unresolved pattern");
      if (d === null || declared === "any") {
        const span = d === null ? null : reserve({ role: d, source: s, start: pos });
        if (kind === "closed-product") {
          for (const [, child] of edges) visit(child);
        } else {
          visit(readTag(edges)[1]);
        }
        if (span) span.end = pos;
      } else if (kind === "closed-product") {
        product(d, edges, declared, listed);
      } else {
        union(s, d, edges, declared, listed);
      }
      active.delete(key);
    }

    visit(0, ports(plan.signature).input);
    const padding = wire.length * 8 - pos;
    if (padding >= 8 || readBitsAt(wire, pos, padding)) throw new TypeError("Invalid input padding");
  }

  const closed = frame(plan.inputPattern, write);
  return { wire: closed, entries, binding, source: { wire, layout }, signature: plan.signature };
}

// A span always carries its source node. Even a saved tag can change
// both position and width in the destination union.
function recode(bits, source, span, target, dest) {
  const payload = new BitDeque(-1);
  try {
    for (let pos = span.start; pos < span.end; pos += 32) {
      const width = Math.min(32, span.end - pos);
      payload.pushBits(readBitsAt(source.wire, pos, width), width);
    }
    payload.close();
    const state = createDpdaCoerce(source.layout, span.source, target, dest);
    if (stepDpdaCoerce(payload, bits, state) !== DPDA_RESULT.DONE || payload.length) {
      throw new TypeError("Saved span cannot be written under the output pattern");
    }
  } finally {
    payload.release();
  }
}

export function writeClosedValue(pattern, value) {
  return frame(pattern, bits => encodePayloadToDeque(value, pattern, bits));
}

export function readClosedValue(pattern, wire) {
  const { plist, payloadDeque } = splitEnvelopedWire(wire);
  try {
    if (!schemasEquivalent(pattern, 0, plist, 0)) throw new TypeError("Unexpected closed pattern");
    return decodeDequeToValue(payloadDeque, plist);
  } finally {
    payloadDeque.release();
  }
}

export function restore(plan, prepared, wire) {
  const { signature, entries, binding, source } = prepared;
  if (signature !== plan.signature) throw new TypeError("Preparation belongs to a different factor");
  // A remainder handle follows listed fields, but saved fields can precede them
  // in the destination. Decode the closed result before writing in that order.
  const result = readClosedValue(plan.outputPattern, wire);
  const target = binding.output.map(([kind, edges]) => [kind.replace("open-", "closed-"), edges]);

  function lookup(value, role) {
    const entry = entries[readHandle(value)];
    if (entry?.role !== role) throw new TypeError("Unknown handle or wrong role");
    return entry;
  }

  return frame(binding.output, bits => {
    function emit(value, d, dest) {
      const [kind, listed] = signature[d];
      const [, edges] = target[dest];
      if (kind === "any") {
        recode(bits, source, lookup(value, d), target, dest);
      } else if (kind.endsWith("-union")) {
        const child = listed.find(([label]) => label === value.tag);
        if (!child) {
          recode(bits, source, lookup(value.value, d), target, dest);
          return;
        }
        const ordinal = edges.findIndex(([label]) => label === value.tag);
        if (ordinal < 0) throw new TypeError("Tag missing from output pattern");
        writeTag(bits, ordinal, edges.length);
        emit(value.value, child[1], edges[ordinal][1]);
      } else {
        const remainder = kind === "open-product"
          ? lookup(value.product[privateLabel(listed)], d) : null;
        const fields = new Map(listed);
        if (fields.size + (remainder?.fields.size ?? 0) !== edges.length) {
          throw new TypeError("Output product has different fields");
        }
        for (const [label, child] of edges) {
          if (fields.has(label)) {
            emit(value.product[label], fields.get(label), child);
          } else {
            const span = remainder?.fields.get(label);
            if (!span) throw new TypeError(`Missing output field '${label}'`);
            recode(bits, source, span, target, child);
          }
        }
      }
    }
    emit(result, ports(signature).output, 0);
  });
}
