import assert from "node:assert/strict";
import { Value } from "../Value.mjs";
import {
  adaptPolymorphicInputWords, PolymorphicSchemaError
} from "../codecs/runtime/polymorphic-wire.mjs";
import { decodeWire, encodeToWire } from "../codecs/runtime/prefix-codec.mjs";
import { splitWireHeaderOnly } from "../ktvm/wire.mjs";
import { planPolymorphicRelation } from "../objects/polymorphic.mjs";
import {
  compileUVMLivePolymorphicWasm, compileUVMTarget, instantiateUVMLivePolymorphicWasm, normalizeKObject
} from "../uvm/index.mjs";
import { PRESENCE_RELATION, presenceFixtures } from "./helpers/polymorphic-presence.mjs";

const unit = Value.product({});
const empty = ["closed-product", []];
const tag = label => Value.variant(label, unit);
const leaf = value => Value.variant("leaf", value);
const fork = (left, right) => Value.variant("fork", Value.product({ left, right }));

async function compare(source, cases) {
  const plan = planPolymorphicRelation(normalizeKObject(source));
  const { wasmBytes } = await compileUVMLivePolymorphicWasm(source);
  const direct = await instantiateUVMLivePolymorphicWasm(wasmBytes);
  const framed = await compileUVMTarget(source, null, { target: "wasm" });
  try {
    for (const input of cases) {
      const expected = await framed.execute(input);
      const actual = direct.execute(input);
      assert.equal(actual.status, expected.status);
      assert.deepEqual(actual.wire, expected.wire);
      assert.equal(actual.stats.liveRcObjects, 0);
    }
    const adapted = adaptPolymorphicInputWords(plan, cases[0]);
    assert.ok(!Object.hasOwn(adapted, "wire"));
    return { plan, direct };
  } finally {
    await framed.close();
  }
}

// Ordinal of b differs between the open input envelope and the closed carrier.
const openBZ = [["open-union", [["b", 1], ["z", 1]]], empty];
const b = encodeToWire(tag("b"), openBZ);
const z = encodeToWire(tag("z"), openBZ);
const recode = await compare("?<{} b, (...) c, ...> /b", [b, z]);
assert.notEqual(adaptPolymorphicInputWords(recode.plan, b).words[0], 0n);
assert.deepEqual(recode.direct.execute(b).wire, encodeToWire(unit, [empty]));
recode.direct.close();

const mirror = "< /leaf |leaf, /fork { .right mirror left, .left mirror right } |fork >";
const tree = [
  ["closed-union", [["fork", 1], ["leaf", 2]]],
  ["closed-product", [["left", 0], ["right", 0]]],
  ["closed-union", [["blue", 3], ["green", 3], ["red", 3]]],
  empty
];
const treeInput = encodeToWire(fork(fork(leaf(tag("red")), leaf(tag("green"))), leaf(tag("blue"))), tree);
const treeCase = await compare(
  `tree[X] = < { T left, T right } fork, X leaf > = T; mirror = ?tree[X] ${mirror} ?tree[X]; mirror`,
  [treeInput]
);
assert.deepEqual(treeCase.direct.execute(treeInput).wire,
  encodeToWire(fork(leaf(tag("blue")), fork(leaf(tag("green")), leaf(tag("red")))), tree));
treeCase.direct.close();

const fixtures = presenceFixtures();
const presence = await compare(PRESENCE_RELATION, [fixtures.openPresent, fixtures.present]);
assert.equal(decodeWire(presence.direct.execute(fixtures.openPresent).wire).value.tag, "found");
assert.throws(() => presence.direct.execute(fixtures.missing), PolymorphicSchemaError);
assert.throws(() => presence.direct.execute(fixtures.openEmpty), PolymorphicSchemaError);
assert.throws(() => presence.direct.execute(fixtures.closedMissing), PolymorphicSchemaError);
presence.direct.close();

const proj = await compare(".x", [fixtures.present]);
const extras = [
  ["closed-product", [["extra", 1], ["x", 2]]],
  ["closed-union", [["a", 2], ["b", 2], ["c", 2]]],
  empty
];
// The ignored extra field still needs a representable ordinal and zero padding.
const valid = encodeToWire(Value.product({ extra: tag("a"), x: unit }), extras);
const malformed = Buffer.from(valid);
const extraStart = splitWireHeaderOnly(valid).headerBitLen;
for (const bit of [extraStart, extraStart + 1]) malformed[bit >> 3] |= 1 << (7 - (bit & 7));
assert.throws(() => proj.direct.execute(malformed), /ordinal/);
assert.throws(() => proj.direct.execute(Buffer.concat([valid, Buffer.of(1)])), /padding/);
assert.deepEqual(proj.direct.execute(malformed, { trusted: true }).wire, encodeToWire(unit, [empty]));
assert.deepEqual(
  proj.direct.execute(Buffer.concat([valid, Buffer.of(1)]), { trusted: true }).wire,
  encodeToWire(unit, [empty])
);
assert.deepEqual(proj.direct.execute(valid).wire, encodeToWire(unit, [empty]));
proj.direct.close();

const row = encodeToWire(Value.product({ shade: tag("blue"), x: unit }), [
  ["open-product", [["shade", 1], ["x", 2]]],
  ["closed-union", [["blue", 2], ["red", 2]]],
  empty
], { preserveOpenProducts: true });
const rowCase = await compare("?{X x, ...} ()", [row]);
assert.equal(decodeWire(rowCase.direct.execute(row).wire).value.product.shade.tag, "blue");
rowCase.direct.close();

console.log("OK: direct live polymorphic carrier");
