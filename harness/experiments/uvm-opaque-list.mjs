import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { Value } from "../../Value.mjs";
import { isMainEntrypoint } from "../../codecs/runtime/cli-entry.mjs";
import { parse as parseIntValue, print as printIntValue } from "../../codecs/int.mjs";
import { propertyListToPattern } from "../../codecs/runtime/pattern-json.mjs";
import { decodeWire, encodeToWire, readBitsAt } from "../../codecs/runtime/prefix-codec.mjs";
import { relationPatternPropertyList } from "../../kir.mjs";
import { BitDeque } from "../../ktvm/bit-deque.mjs";
import { isClosedPlist, schemasEquivalent } from "../../ktvm/schema.mjs";
import { dequeToPaddedBytes, scanBufferAlignedOffset, splitWireHeaderOnly } from "../../ktvm/wire.mjs";
import { compileObjectBuffer, decodeObject } from "../../object.mjs";
import { compileUVMTarget } from "../../uvm/index.mjs";

// The selector itself is polymorphic in X. Its compiled entry instantiates X
// with handle[] so nth and select can route elements without examining them.
const selectorSource = `
  index[] = < {} here, I next > = I;
  handle[] = < H 0, H 1, {} _ > = H;
  list[X] = < { X car, L cdr } cons, {} nil > = L;

  nth = ?{ index[] n, list[X] xs } <
    { .n /here guard, .xs /cons .car result } .result,
    { .n /next n, .xs /cons .cdr xs } nth
  > ?X;

  select = ?{ list[index[]] indices, list[X] xs } <
    .indices /nil |nil,
    {
      { .indices /cons .car n, .xs xs } nth car,
      { .indices /cons .cdr indices, .xs xs } select cdr
    } |cons
  > ?list[X];

  ?{ list[index[]] indices, list[handle[]] xs } select
`;

const UNIT = Value.product({});
const NIL = Value.variant("nil", UNIT);

function makeList(items) {
  let list = NIL;
  for (let i = items.length - 1; i >= 0; i--) {
    list = Value.variant("cons", Value.product({ car: items[i], cdr: list }));
  }
  return list;
}

function makeIndex(index) {
  let value = Value.variant("here", UNIT);
  for (let i = 0; i < index; i++) value = Value.variant("next", value);
  return value;
}

function locateElements(wire) {
  // The packed scanner uses 32-bit offsets. Use the UVM frame limit here too.
  if (wire.length >= 0x10000000) throw new RangeError("k-wire list frame exceeds UVM input limit");
  const { plist, headerBitLen, canonicalOrder } = splitWireHeaderOnly(wire);
  if (!canonicalOrder || !isClosedPlist(plist)) {
    throw new TypeError("Expected a concrete list envelope with canonical wire labels");
  }
  propertyListToPattern(plist);
  const [kind, tags] = plist[0];
  if (kind !== "closed-union" || tags.length !== 2 || tags[0][0] !== "cons" || tags[1][0] !== "nil") {
    throw new TypeError("Expected a list with cons and nil tags");
  }
  const [consKind, fields] = plist[tags[0][1]];
  const [nilKind, nilFields] = plist[tags[1][1]];
  if (consKind !== "closed-product" || fields.length !== 2 ||
      fields[0][0] !== "car" || fields[1][0] !== "cdr" ||
      nilKind !== "closed-product" || nilFields.length !== 0 ||
      !schemasEquivalent(plist, 0, plist, fields[1][1])) {
    throw new TypeError("Expected list[X] with car, recursive cdr, and unit nil");
  }

  const spans = [];
  let offset = headerBitLen;
  while (readBitsAt(wire, offset++, 1) === 0) {
    const end = scanBufferAlignedOffset(wire, offset, plist, fields[0][1]);
    if (!end.ok) throw new TypeError(`Invalid list element ${spans.length}: ${end.reason}`);
    spans.push({ start: offset, end: end.bitOffset });
    offset = end.bitOffset;
  }
  const padding = wire.length * 8 - offset;
  if (padding >= 8 || readBitsAt(wire, offset, padding) !== 0) {
    throw new TypeError("Invalid trailing padding in k-wire list");
  }
  return { headerBitLen, spans };
}

function appendBits(output, source, start, end) {
  for (let offset = start; offset < end; offset += 32) {
    const width = Math.min(32, end - offset);
    output.pushBits(readBitsAt(source, offset, width), width);
  }
}

/** Compile one selector and reuse it for requests over different list element schemas. */
export async function compileOpaqueListSelector({ target = "wasm" } = {}) {
  const object = decodeObject(compileObjectBuffer(selectorSource));
  const inputPattern = relationPatternPropertyList(object.rels[object.main], 0);
  const runner = await compileUVMTarget(object, inputPattern, { target });

  return {
    async select(input, indices) {
      if (!(input instanceof Uint8Array)) throw new TypeError("Expected a k-wire byte buffer");
      if (!Array.isArray(indices)) throw new TypeError("Expected an array of selection indices");
      // Keep the backing bytes stable while the compiled request is in flight.
      const wire = Buffer.from(input);
      const { headerBitLen, spans } = locateElements(wire);
      const indexValues = Array.from(indices, index => {
        if (!Number.isSafeInteger(index) || index < 0) throw new RangeError("Invalid list index");
        // Every index at or above the length has the same K failure behavior.
        return makeIndex(Math.min(index, spans.length));
      });
      const handles = spans.map((_, index) => parseIntValue(String(index)).value);
      const result = await runner.execute(encodeToWire(Value.product({
        indices: makeList(indexValues),
        xs: makeList(handles)
      }), inputPattern));
      if (result.status !== "OK") return result;

      const selected = [];
      const output = new BitDeque(-1);
      try {
        // The result has the same list schema. Copy its full header, including
        // unselected element alternatives, and emit cons cells in result order.
        appendBits(output, wire, 0, headerBitLen);
        let list = decodeWire(result.wire, { eager: true }).value;
        while (list.tag === "cons") {
          const index = Number(printIntValue(Value.variant("+", list.value.product.car)));
          if (!Number.isSafeInteger(index) || index < 0 || index >= spans.length) {
            throw new RangeError("The selector returned an invalid element handle");
          }
          selected.push(index);
          output.pushBits(0, 1);
          appendBits(output, wire, spans[index].start, spans[index].end);
          list = list.value.product.cdr;
        }
        assert.equal(list.tag, "nil", "The selector must return a list of handles");
        output.pushBits(1, 1);
        return { ...result, wire: Buffer.from(dequeToPaddedBytes(output)), handles: selected };
      } finally {
        output.release();
      }
    },
    close: runner.close
  };
}

function listPattern(elementPattern) {
  return [
    ["closed-union", [["cons", 1], ["nil", 2]]],
    ["closed-product", [["car", 3], ["cdr", 0]]],
    ["closed-product", []],
    ...elementPattern.map(([kind, edges]) => [kind, edges.map(([label, target]) => [label, target + 3])])
  ];
}

async function demo(target) {
  const selector = await compileOpaqueListSelector({ target });
  try {
    const tags = [["closed-union", [["blue", 1], ["green", 1], ["red", 1]]], ["closed-product", []]];
    const variants = ["red", "green", "blue"].map(tag => Value.variant(tag, UNIT));
    const cases = [
      ["variants", listPattern(tags), variants],
      ["nested lists", listPattern(listPattern(tags)), [makeList(variants), NIL, makeList([variants[1]])]],
      ["zero-bit elements", listPattern([["closed-product", []]]), [UNIT, UNIT, UNIT]]
    ];
    for (const [name, pattern, values] of cases) {
      const input = encodeToWire(makeList(values), pattern);
      const indices = [2, 0, 2];
      const result = await selector.select(input, indices);
      assert.equal(result.status, "OK");
      assert.deepEqual(result.handles, indices);
      assert.deepEqual(result.wire, encodeToWire(makeList(indices.map(i => values[i])), pattern));
      assert.equal(result.stats.liveRcObjects, 0);
      console.log(`${target} ${name} [${indices}] → ${JSON.stringify(decodeWire(result.wire).value)}`);
      assert.equal((await selector.select(input, [3])).status, "FAILED");
      assert.deepEqual((await selector.select(input, [])).wire, encodeToWire(NIL, pattern));
    }

    const pattern = listPattern(tags);
    const mutable = encodeToWire(makeList(variants), pattern);
    const pending = selector.select(mutable, [2]);
    mutable.fill(0);
    assert.deepEqual((await pending).wire, encodeToWire(makeList([variants[2]]), pattern));

    const empty = encodeToWire(NIL, pattern);
    assert.deepEqual((await selector.select(empty, [])).wire, empty);
    assert.equal((await selector.select(empty, [0])).status, "FAILED");
    const malformed = encodeToWire(makeList(variants), pattern);
    const { spans } = locateElements(malformed);
    for (let bit = spans[1].start; bit < spans[1].end; bit++) {
      malformed[Math.floor(bit / 8)] |= 0x80 >>> (bit % 8);
    }
    await assert.rejects(() => selector.select(malformed, [0]), /invalid union ordinal/);
    console.log(`${target} checks passed for empty lists, bad indices, and a malformed discarded element`);
  } finally {
    await selector.close();
  }
}

if (isMainEntrypoint(import.meta.url, process.argv[1])) {
  const { values } = parseArgs({ options: { target: { type: "string", default: "wasm" } } });
  await demo(values.target);
}
