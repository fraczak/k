import { readFileSync } from "node:fs";
import { compileLibrary, loadLibrary } from "../../../object.mjs";
import { Value } from "../../../Value.mjs";
import { patternFromFilter } from "../../../codecs/runtime/pattern-k.mjs";
import { encodeToWire } from "../../../codecs/runtime/prefix-codec.mjs";

const recursive = readFileSync(new URL("../../../tests/fixtures/factorization-recursive.k", import.meta.url), "utf8");
const index = "index[] = <{} here, I next> = I;";
export const library = loadLibrary(compileLibrary(recursive + index + `
  nth = ?{ index[] n, items[X] xs } <
    { .n /here guard, .xs /cons .car result } .result,
    { .n /next n, .xs /cons .cdr xs } nth
  > ?X;
`));

const unit = Value.product({});
const product = Value.product;
const tag = (label, value = unit) => Value.variant(label, value);
const bit = i => tag(String(i % 2));
const list = values => values.reduceRight((cdr, car) => tag("cons", product({ car, cdr })), tag("nil"));
const pattern = type => patternFromFilter(index + `
  bit[] = <{} 0, {} 1>;
  items[X] = <{} nil, {X car, L cdr} cons> = L;
  ?` + type);

function selection(size, position, type, item) {
  const schema = pattern(`{index[] n, items[${type}] xs}`);
  let n = tag("here");
  for (let i = 0; i < position; i++) n = tag("next", n);
  const values = Array.from({ length: size }, (_, i) => item(i));
  return encodeToWire(product({ n, xs: list(values) }), schema);
}

function chain(size, extended, unknown) {
  const extra = extended ? "bit[] a, items[bit[]] m, bit[] z," : "";
  const terminal = unknown ? "bit[] z, ..." : "{} end";
  const schema = pattern(`<{${extra} bit[] item, L next} node, ${terminal}> = L`);
  let xs = unknown ? tag("z", bit(1)) : tag("end");
  for (let i = size - 1; i >= 0; i--) {
    const fields = extended ? { a: bit(i), m: list([bit(i), bit(i + 1)]), z: bit(i + 1) } : {};
    xs = tag("node", product({ item: bit(i), next: xs, ...fields }));
  }
  return encodeToWire(xs, schema);
}

function tree(depth) {
  const schema = pattern("<{bit[] item} tip, {T left, T right} fork> = T");
  let i = 0;
  function build(d) {
    if (d === 0) return tag("tip", product({ item: bit(i++) }));
    return tag("fork", product({ left: build(d - 1), right: build(d - 1) }));
  }
  return encodeToWire(build(depth), schema);
}

function pair() {
  const schema = pattern(`<
    { <bit[] a, bit[] z, ...> left, <bit[] b, bit[] c, ...> right } pair,
    { T next } step, ...
  > = T`);
  return encodeToWire(tag("pair", product({ left: tag("z", bit(1)), right: tag("b", bit(0)) })), schema);
}

// Construct inputs only after the corresponding compilers have returned.
export const workloads = {
  nth: {
    "bit-8-last": () => selection(8, 7, "bit[]", bit),
    "bit-32-first": () => selection(32, 0, "bit[]", bit),
    "bit-32-last": () => selection(32, 31, "bit[]", bit),
    "bit-32-miss": () => selection(32, 32, "bit[]", bit),
    "unit-32-last": () => selection(32, 31, "{}", () => unit),
    "nested-32-last": () => selection(32, 31, "items[bit[]]",
      i => list(Array.from({ length: 32 }, (_, j) => bit(i + j))))
  },
  last_row: {
    "plain-32": () => chain(32, false, false),
    "extra-32": () => chain(32, true, false)
  },
  terminal: { "unlisted-32": () => chain(32, true, true) },
  collect: {
    "plain-8": () => chain(8, false, false),
    "plain-32": () => chain(32, false, false),
    "extra-32": () => chain(32, true, false)
  },
  mirror: { "tips-16": () => tree(4) },
  take_left: { "widen-tag": pair }
};
