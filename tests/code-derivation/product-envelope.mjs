import assert from "node:assert/strict";
import k from "../../index.mjs";
import { Value } from "../../Value.mjs";
import { encodeToWire, decodeWire } from "../../codecs/runtime/prefix-codec.mjs";
import { patternFromFilter } from "../../codecs/runtime/pattern-k.mjs";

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

// The explicit preservation option is used when passing an existing open
// envelope to a polymorphic adapter. It still records the observed fields.
const keep = { preserveOpenProducts: true };
const preserved = roundTrip(other, mid.pattern, keep);
assert.deepEqual(preserved.pattern, patternFromFilter("?<{} ok, {{} x, {} y, ...} other>"));

// The edge a/other is unused, but its target P is also reached through b.
const shared = patternFromFilter("?{<{} ok, {{} x, ...} = P other> a, P b}");
const pair = Value.product({ a: mid, b: xy });
assert.deepEqual(roundTrip(pair, shared).pattern,
  patternFromFilter("?{<{} ok, {{} x, {} y} = P other> a, P b}"));

// An empty list leaves the cons product open and its element type free.
// A nonempty list fixes the same node even though its tail selects nil.
const list = patternFromFilter("?<{X car, L cdr, ...} cons, {} nil> = L");
const nil = Value.variant("nil", unit);
assert.deepEqual(roundTrip(nil, list).pattern, list);
const cons = Value.variant("cons", Value.product({ car: unit, cdr: nil }));
assert.deepEqual(roundTrip(cons, list).pattern,
  patternFromFilter("?<{{} car, L cdr} cons, {} nil> = L"));

// The general interface can still carry an explicitly open header. Only
// that case allows a missing projection to reach the second alternative.
const missing = k.compile("missing = < .x {} |yes, {} |no > /no; missing");
const empty = patternFromFilter("?{...}");
assert.throws(() => missing(roundTrip(unit, empty)), /does not intersect/);
assert.deepEqual(missing(roundTrip(unit, empty, keep)).toJSON(), {});
assert.equal(missing(roundTrip(xy, empty)), undefined);

// A closed root alone does not guarantee closed products at visited children.
const nested = Value.product({ a: unit });
const pattern = patternFromFilter("?{{...} a}");
const project = k.compile("?{{{} x} a} .a .x");
assert.throws(() => project(roundTrip(nested, pattern)), /does not intersect/);
assert.equal(project(roundTrip(nested, pattern, keep)), undefined);
