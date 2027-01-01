import assert from "node:assert/strict";
import k from "../../index.mjs";
import { Value } from "../../Value.mjs";
import { encodeToWire, decodeWire } from "../../codecs/runtime/prefix-codec.mjs";
import { patternFromFilter } from "../../codecs/runtime/pattern-k.mjs";
import { BitDeque } from "../../ktvm/bit-deque.mjs";
import { frameEnvelopedWire, splitWireHeaderOnly } from "../../ktvm/wire.mjs";
import { executeObjectWithKTVM } from "../../ktvm/lower-kir.mjs";
import { compileObject, hydrateObject, objectToFunction, objectToConvergedFunction } from "../../object.mjs";
import { objectToKIRP } from "../../kir.mjs";
import { lowerKIRToKVM, executeKVM, specializeKVM } from "../../kvm.mjs";

function roundTrip(value, pattern, options) {
  const wire = encodeToWire(value, pattern, options);
  return decodeWire(wire, { eager: true }).value;
}

// A wire boundary between r and s must leave the unselected case refinable.
const unit = roundTrip(Value.product({}));
const r = "{} |ok ?<{} ok, {{} x, ...} other>";
const s = "?<{} ok, {{} x, {} y} other> ()";
const direct = k.compile(`r = ${r}; s = ${s}; r s`)(unit);
const mid = k.compile(r)(unit);
assert.deepEqual(mid.pattern, patternFromFilter("?<{} ok, {{} x, ...} other>"));
const forwarded = roundTrip(mid);
assert.deepEqual(forwarded.pattern, mid.pattern);
const result = k.compile(s)(forwarded);
assert.deepEqual(result.toJSON(), direct.toJSON());
assert.deepEqual(result.pattern, direct.pattern);

// Selecting other supplies the full field set, even when all fields cost zero bits.
const xy = Value.product({ x: unit, y: unit });
const other = Value.variant("other", xy);
assert.deepEqual(roundTrip(other, mid.pattern).pattern,
  patternFromFilter("?<{} ok, {{} x, {} y} other>"));
assert.throws(() => roundTrip(Value.variant("other", unit), mid.pattern), /missing required field 'x'/);

// The wire header P can be open. Both eager and lazy readers expose P_v.
const keep = { preserveOpenProducts: true };
function checkEnvelope(value, declared, effective) {
  const wire = encodeToWire(value, declared, keep);
  const before = Buffer.from(wire);
  const raw = splitWireHeaderOnly(wire).rawPlist;
  assert.ok(raw.some(([kind]) => kind === "open-product"));
  for (const options of [{}, { eager: true }, { trusted: true }, { validate: true }, { eager: true, trusted: true }]) {
    const decoded = decodeWire(wire, options);
    assert.deepEqual(decoded.pattern, effective);
    assert.deepEqual(decoded.value.pattern, effective);
    assert.deepEqual(JSON.parse(JSON.stringify(decoded.value)), JSON.parse(JSON.stringify(value)));
  }
  assert.deepEqual(before, wire);
}
checkEnvelope(other, mid.pattern, patternFromFilter("?<{} ok, {{} x, {} y} other>"));
checkEnvelope(mid, mid.pattern, mid.pattern);

// The edge a/other is unused, but its target P is also reached through b.
const shared = patternFromFilter("?{<{} ok, {{} x, ...} = P other> a, P b}");
const pair = Value.product({ a: mid, b: xy });
assert.deepEqual(roundTrip(pair, shared).pattern,
  patternFromFilter("?{<{} ok, {{} x, {} y} = P other> a, P b}"));
checkEnvelope(pair, shared, roundTrip(pair, shared).pattern);

// Visiting a shared node twice at the same offset is valid for siblings.
checkEnvelope(xy, patternFromFilter("?{{...} = X x, X y}"), patternFromFilter("?{{} x, {} y}"));

// Identical terminal values from different frames keep their own patterns.
for (const tag of ["0", "1"]) {
  const bit = Value.variant(tag, unit);
  const closed = decodeWire(encodeToWire(bit, patternFromFilter("?<{...} 0, {...} 1>"), keep));
  const open = decodeWire(encodeToWire(bit, patternFromFilter("?<{...} 0, {...} 1, ...>"), keep));
  assert.notDeepEqual(closed.pattern, open.pattern);
  assert.deepEqual(closed.value.pattern, closed.pattern);
  assert.deepEqual(open.value.pattern, open.pattern);
}

// All three headers decode to the same tree. An open union or an unused
// open product still needs polymorphic binding after the root is closed.
{
  const identity = hydrateObject(compileObject("()"));
  const missingField = hydrateObject(compileObject(".y"));
  const input = Value.product({ x: Value.variant("0", unit) });
  for (const union of ["<{} 0, {} 1>", "<{} 0, {} 1, ...>", "<{} 0, {...} 1>"]) {
    const declared = patternFromFilter(`?{${union} x, ...}`);
    const effective = patternFromFilter(`?{${union} x}`);
    checkEnvelope(input, declared, effective);
    const wire = encodeToWire(input, declared, keep);
    const result = executeObjectWithKTVM(identity, null, wire, { decodeValue: false });
    assert.equal(result.status, "OK");
    assert.deepEqual(result.outputPlist, effective);
    assert.deepEqual(Buffer.from(result.wire), encodeToWire(input, effective));
    assert.throws(() => executeObjectWithKTVM(missingField, null, wire),
      /missing required field|contradicts the relation contract/);
  }
}

// Visiting open products must preserve structural errors and the padding policy.
{
  const bits = new BitDeque(-1);
  try {
    const loop = Buffer.from(frameEnvelopedWire([["open-product", [["loop", 0]]]], bits));
    const header = patternFromFilter("?{<{} 0, {} 1, {} 2, ...> x, ...}");
    bits.pushBits(3, 2);
    const invalid = Buffer.from(frameEnvelopedWire(header, bits));
    const valid = encodeToWire(Value.product({ x: Value.variant("0", unit) }), header, keep);
    const extra = Buffer.concat([valid, Buffer.of(0)]);
    const padded = Buffer.from(valid);
    padded[padded.length - 1] |= 1;
    for (const options of [{ validate: true }, { trusted: false }, { eager: true }]) {
      assert.throws(() => decodeWire(loop, options), /Non-consuming recursive/);
      assert.throws(() => decodeWire(invalid, options), /Invalid choice 3/);
      assert.throws(() => decodeWire(extra, options), /Extra trailing bytes/);
      assert.throws(() => decodeWire(padded, options), /Non-zero trailing padding/);
    }
    assert.equal(decodeWire(extra, { eager: true, trusted: true }).value.product.x.tag, "0");
  } finally {
    bits.release();
  }
}

// An empty list leaves the cons product open and its element type free.
// A nonempty list fixes the same node even though its tail selects nil.
const list = patternFromFilter("?<{X car, L cdr, ...} cons, {} nil> = L");
const nil = Value.variant("nil", unit);
assert.deepEqual(roundTrip(nil, list).pattern, list);
const cons = Value.variant("cons", Value.product({ car: unit, cdr: nil }));
assert.deepEqual(roundTrip(cons, list).pattern,
  patternFromFilter("?<{{} car, L cdr} cons, {} nil> = L"));

checkEnvelope(nil, list, list);
checkEnvelope(cons, list, roundTrip(cons, list).pattern);

// Type contradictions are established before ordered choice.
const missing = k.compile("missing = < .x {} |yes, {} |no > /no; missing");
const empty = patternFromFilter("?{...}");
assert.throws(() => missing(roundTrip(unit, empty)), /does not intersect/);
assert.throws(() => missing(roundTrip(unit, empty, keep)), /does not intersect/);
assert.throws(() => missing(Value.product({}, empty)), /does not intersect/);
assert.equal(missing(roundTrip(xy, empty)), undefined);

// A closed root alone does not guarantee closed products at visited children.
const nested = Value.product({ a: unit });
const pattern = patternFromFilter("?{{...} a}");
const project = k.compile("?{{{} x} a} .a .x");
assert.throws(() => project(roundTrip(nested, pattern)), /does not intersect/);
assert.throws(() => project(roundTrip(nested, pattern, keep)), /does not intersect/);
assert.throws(() => project(Value.product({ a: unit }, pattern)), /does not intersect/);

// JS callers can hand us the declaration and a value directly. In this
// case x is extra in the declaration but present in the map.
const pick = hydrateObject(compileObject("< .x {} |yes, {} |no >"));
const kir = objectToKIRP(pick);
const entry = lowerKIRToKVM(kir)[kir.main];
const bare = Value.product({}, empty);
const extra = Value.product({ x: unit }, empty);
for (const evaluate of [
  objectToFunction(pick), objectToConvergedFunction(pick),
  ...[true, false].map(envelopeFree => value => executeKVM(entry, value, { options: { envelopeFree } }))
]) {
  assert.throws(() => evaluate(bare), /does not intersect/);
  assert.equal(evaluate(extra).tag, "yes");
}
assert.deepEqual(empty, [["open-product", []]]);
assert.deepEqual(specializeKVM(entry, extra).inputPattern, patternFromFilter("?{{} x}"));
const nestedPick = objectToKIRP(hydrateObject(compileObject(".a .x")));
assert.throws(() => specializeKVM(lowerKIRToKVM(nestedPick)[nestedPick.main],
  Value.product({ a: unit }, pattern)), TypeError);

// Erasing intermediate envelopes must retain the joint entry binding.
for (const [expression, value] of [["()", bare], ["()", mid], [".x", extra], ["{ .x a, .x b }", extra]]) {
  const obj = hydrateObject(compileObject(expression));
  const ir = objectToKIRP(obj);
  const fn = lowerKIRToKVM(ir)[ir.main];
  const expected = objectToFunction(obj)(value).pattern;
  assert.deepEqual(objectToConvergedFunction(obj)(value).pattern, expected, expression);
  assert.deepEqual(executeKVM(fn, value, { options: { envelopeFree: true } }).pattern, expected, expression);
}
for (const value of [bare, extra]) {
  for (const input of [value, encodeToWire(value, empty, keep)]) {
    const execute = () => executeObjectWithKTVM(pick, null, input);
    if (value === bare) assert.throws(execute, /missing required field|contradicts the relation contract/);
    else {
      const result = execute();
      assert.equal(result.value.tag, "yes");
      for (const deque of result.outputDeques ?? []) deque.release();
    }
  }
}
const refineUnused = hydrateObject(compileObject(s));
for (const input of [mid, encodeToWire(mid)]) {
  const result = executeObjectWithKTVM(refineUnused, null, input);
  assert.equal(result.value.tag, "ok");
  assert.deepEqual(result.outputPlist ?? result.outputPlists[0], direct.pattern);
  for (const deque of result.outputDeques ?? []) deque.release();
}

// The input closes X even when its only output occurrence is unselected.
const retain = "?{X x, ...} {} |ok ?<{} ok, X other>";
const retainObject = hydrateObject(compileObject(retain));
const retainIR = objectToKIRP(retainObject);
const retainEntry = lowerKIRToKVM(retainIR)[retainIR.main];
const observed = roundTrip(Value.product({ x: Value.product({ a: unit }) }),
  patternFromFilter("?{{{} a, ...} x, ...}"), keep);
for (const evaluate of [
  k.compile(retain), objectToFunction(retainObject), objectToConvergedFunction(retainObject),
  ...[true, false].map(envelopeFree => value => executeKVM(retainEntry, value, { options: { envelopeFree } }))
]) {
  assert.deepEqual(evaluate(observed).pattern, patternFromFilter("?<{} ok, {{} a} other>"));
}

// Changing just the product marker must never close its open union.
// The missing tag z is an ordinary failed test, so choice can continue.
const choice = hydrateObject(compileObject("< .x /z {} |yes, {} |no >"));
const tagChoice = objectToKIRP(hydrateObject(compileObject("< /z {} |yes, {} |no >")));
const tagEntry = lowerKIRToKVM(tagChoice)[tagChoice.main];
for (const marker of ["open-product", "closed-product"]) {
  const tag = Value.variant("a", unit, [["open-union", [["a", 1]]], [marker, []]]);
  const specialized = specializeKVM(tagEntry, tag);
  assert.equal(executeKVM(specialized, tag, { options: { envelopeFree: true } })?.tag, "no");
  const header = [[marker, [["x", 1]]], ["open-union", [["a", 2]]], ["closed-product", []]];
  const value = Value.product({ x: Value.variant("a", unit) }, header);
  const expected = objectToFunction(choice)(value);
  assert.equal(expected.tag, "no");
  for (const input of [value, encodeToWire(value, header, keep)]) {
    const result = executeObjectWithKTVM(choice, null, input);
    assert.equal(result.value.tag, "no");
    assert.deepEqual(result.outputPlist ?? result.outputPlists[0], expected.pattern);
    for (const deque of result.outputDeques ?? []) deque.release();
  }
}
