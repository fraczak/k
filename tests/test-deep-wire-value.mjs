import assert from "node:assert/strict";
import { Value } from "../Value.mjs";
import { decodeWire, encodeToWire } from "../codecs/runtime/prefix-codec.mjs";
import { splitWireHeaderOnly } from "../ktvm/wire.mjs";

const depth = 12000;
const pattern = [
  ["closed-union", [["+", 1]]],
  ["closed-union", [["_", 2], ["1", 1]]],
  ["closed-product", []]
];

let bits = Value.variant("_", Value.product({}));
for (let i = 0; i < depth; i++) {
  bits = Value.variant("1", bits);
}

const wire = encodeToWire(Value.variant("+", bits), pattern);
const decoded = decodeWire(wire).value;
assert.equal(decoded.tag, "+");

bits = decoded.value;
for (let i = 0; i < depth; i++) {
  assert.equal(bits.tag, "1");
  bits = bits.value;
}
assert.equal(bits.tag, "_");
assert.deepEqual(bits.value.product, {});

// The terminal product is the only open node. Discover it while eagerly
// building the same deep tree, without recursing on the JavaScript stack.
const open = [pattern[0], pattern[1], ["open-product", []]];
const framed = encodeToWire(decoded, open, { preserveOpenProducts: true });
assert.equal(splitWireHeaderOnly(framed).rawPlist[2][0], "open-product");
const eager = decodeWire(framed, { eager: true });
assert.deepEqual(eager.pattern, decoded.pattern);
assert.deepEqual(encodeToWire(eager.value), wire);

console.log("deep wire value: ok");
