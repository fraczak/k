import assert from "node:assert/strict";

import { Value, isProduct, isVariant, isValue } from "../Value.mjs";
import { INT_PATTERN, print as printInt } from "../codecs/int.mjs";
import { print as printUnit } from "../codecs/unit.mjs";
import { valueToK } from "../codecs/runtime/show-value.mjs";
import { decodeWire, encodeToWire } from "../codecs/runtime/prefix-codec.mjs";

const foreign = await import("../Value.mjs?structural-values-regression");

assert.notEqual(foreign.Value, Value);

const foreignUnit = foreign.Value.product({});
const foreignTwo = foreign.Value.variant("+",
  foreign.Value.variant("1",
    foreign.Value.variant("0",
      foreign.Value.variant("_", foreignUnit))));

assert.equal(isProduct(foreignUnit), true);
assert.equal(isVariant(foreignTwo), true);
assert.equal(isValue(foreignTwo), true);
assert.equal(printUnit(foreignUnit), "{}");
assert.equal(printInt(foreignTwo), "2");
assert.equal(valueToK(foreignTwo), "{}|_|0|1|+");

const decoded = decodeWire(encodeToWire(foreignTwo, INT_PATTERN)).value;
assert.equal(printInt(decoded), "2");

const { INT_LIST_PATTERN, parse: parseIntCodec } = await import("../codecs/int.mjs");
const { valueWithEnvelopeToK } = await import("../codecs/runtime/show-value.mjs");

const parsedList = parseIntCodec("[0,1,2]");
const listWire = encodeToWire(parsedList, INT_LIST_PATTERN);
const decodedList = decodeWire(listWire).value;
assert.equal(
  valueWithEnvelopeToK(decodedList),
  "{{}|_|+ car, {{}|_|1|+ car, {{}|_|0|1|+ car, {}|nil cdr}|cons cdr}|cons cdr}|cons ?<{<<X1 0, X1 1, {}=X2 _>=X1 +, X1 -> car, X0 cdr} cons, X2 nil>=X0"
);
assert.equal(printInt(decodedList), "[0,1,2]");

const emptyList = parseIntCodec("[]");
const emptyWire = encodeToWire(emptyList, INT_LIST_PATTERN);
const decodedEmpty = decodeWire(emptyWire).value;
assert.equal(printInt(decodedEmpty), "[]");

// A packed value keeps its source alive and independent of the caller's buffer.
const ownedFrame = Buffer.from(listWire);
const ownedList = decodeWire(ownedFrame).value;
ownedFrame.fill(0);
assert.equal(printInt(ownedList), "[0,1,2]");

const choice = [["closed-union", [["a", 1], ["b", 1], ["c", 1]]], ["closed-product", []]];
const frameFor = tag => encodeToWire(Value.variant(tag, Value.product({})), choice);
const malformedChoice = Buffer.from(frameFor("b"));
const otherChoice = frameFor("c");
for (let i = 0; i < malformedChoice.length; i++) malformedChoice[i] |= otherChoice[i];
assert.throws(() => decodeWire(malformedChoice, { validate: true }), /choice/i);
assert.throws(() => decodeWire(Buffer.concat([listWire, Buffer.from([1])]), { validate: true }), /padding/);

const zero = Value.variant("0", Value.product({}));
const bitSchema = [["closed-union", [["0", 1], ["1", 1]]], ["closed-product", []]];
const firstZero = decodeWire(encodeToWire(zero, bitSchema));
const otherZero = decodeWire(encodeToWire(zero));
assert.notDeepEqual(firstZero.pattern, otherZero.pattern);
assert.deepEqual(firstZero.value.pattern, firstZero.pattern);
