import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import k from "../index.mjs";
import { fromObject } from "../Value.mjs";
import { parseValue, printValue } from "../valueIO.mjs";
import { intersectPropertyListPatterns } from "../codecs/runtime/codec.mjs";
import { patternFromFilter } from "../codecs/runtime/pattern-k.mjs";
import { decodeWire, encodeToWire } from "../codecs/runtime/prefix-codec.mjs";
import { first as foreignFirst } from "../foreign/examples/functions.mjs";
import { BitDeque } from "../ktvm/bit-deque.mjs";
import { encodePayloadToDeque, decodeDequeToValue } from "../ktvm/wire.mjs";
import { contextName, digest, identity, preimage, read, readContext, shape } from "./foreign/context.mjs";
import { checkSemantics } from "./foreign/acceptance.mjs";

const names = {
  "first-static": "@4ZNE64ckQucPTiHByW2VwZ542LbqyZfGxHN4ZZPincmi",
  "first-runtime": "@4ZNE64ckQucPTiHByW2VwZ542LbqyZfGxHN4ZZPincmi",
  "add-allocating": "@NK7nEbJzdTzP3wGDD8tzYBzDjEQAGSXUrGb6MJUuAFnS",
  "add-runtime": "@NK7nEbJzdTzP3wGDD8tzYBzDjEQAGSXUrGb6MJUuAFnS",
  "left-runtime": "@kh7q36XiEnFTSG33fy7WRXdWhcjHA8VcXF2QLZqZZqDi",
  "mul-static": "@BMicaFUgqZLmiuc655ANQXqQpQ9zdHV9ZEcCuEqZmb2Y"
};
const errors = {
  alias: "NAME", prefix: "NAME", kind: "KIND", routing: "SIGNATURE",
  revision: "PIN", shape: "SHAPE", write: "WRITE"
};

function files(dir, expectations) {
  const all = readdirSync(new URL("../foreign/" + dir + "/", import.meta.url))
    .filter(name => name.endsWith(".kv")).map(name => name.slice(0, -3));
  assert.deepEqual(all.sort(), Object.keys(expectations).sort());
  return Object.fromEntries(all.map(key => [key, read(dir + "/" + key + ".kv")]));
}

assert.equal(contextName, "@Ky8C924PT4qWbkVY5CDQBhmzJNfNKhJBzX5L49X4Pwdu");
assert.ok(shape.every(([kind]) => kind === "closed-product" || kind === "closed-union"));
const guide = read("README.md");
for (const name of [contextName, ...Object.values(names)]) assert.ok(guide.includes(name));
const caller = guide.match(/```k\n(< @[^`]+)```/)[1];
assert.equal(k.parse(caller).exp.union[0].comp[0].ref, names["first-static"]);
// Supply the real fixture result as the input to the rest of the printed
// expression. The compiler does not yet resolve the foreign reference.
const afterFirst = k.compile(caller.replace(names["first-static"], "()"));
const resultPattern = patternFromFilter(read("examples/contracts.k") + "\n?result[< {} blue, {} red >]");
for (const [items, tag, expected] of [
  [[], "unsuccessful", "empty"],
  [[{ red: {} }, { blue: {} }], "ok", "{found:red}"]
]) {
  const packet = encodeToWire(fromObject(foreignFirst(items)), resultPattern);
  const { value } = decodeWire(packet, { eager: true });
  assert.equal(value.tag, tag);
  assert.equal(printValue(afterFirst(value)), expected);
}

// One payload bit can be a valid but different value under the wrong pattern.
const writer = patternFromFilter("?< {} blue, {} red >");
const reader = patternFromFilter("?< {} red, {} yellow >");
const red = parseValue("red");
const bits = new BitDeque();
try {
  encodePayloadToDeque(red, writer, bits);
  assert.equal(bits.length, 1);
  assert.equal(bits.peekBits(1), 1);
  assert.equal(decodeDequeToValue(bits, reader).tag, "yellow");
} finally {
  bits.release();
}
const frame = decodeWire(encodeToWire(red, writer), { eager: true });
assert.equal(frame.value.tag, "red");
assert.throws(() => intersectPropertyListPatterns(frame.pattern, reader), /Cannot unify/);
assert.deepEqual(readContext("nil"), []);
const examples = files("examples", names);
const bindings = {};
for (const [key, text] of Object.entries(examples)) {
  const entries = readContext(text);
  assert.equal(entries.length, 1);
  const wire = encodeToWire(parseValue(text), shape);
  assert.deepEqual(readContext(printValue(decodeWire(wire).value)), entries, key);
  const [binding] = entries;
  bindings[key] = binding;
  assert.equal(identity(binding), names[key]);
  const { provider } = binding;
  if (provider.artifact.sha256) {
    assert.equal(provider.artifact.sha256, digest(read("examples/functions.mjs")));
    assert.equal(provider.abi, "example.org/functions@1");
  } else {
    assert.deepEqual(provider.artifact.git, {
      repository: "https://github.com/fraczak/k.git",
      commit: "sha1:13a96c91ea42f6933cdfa81fb26e5d5dbf96e317",
      path: "uvm/runtime/ieee-mul.h"
    });
    assert.equal(provider.entry, "uvm_ieee_mul_exact_normal");
  }
}
function rejects(text, message) {
  assert.throws(() => readContext(text), { message });
}
for (const [key, text] of Object.entries(files("invalid", errors))) rejects(text, errors[key]);

const first = examples["first-static"];
const list = "@JagVexzgseRr4rVZRmVpsMbr2AKXDjzZnz6Qnf8a9SNe";
const result = "@2RCRjPgApMC4kqSy2D9NgnEtWNYKjpvzjJCNXNgvj5BG";
rejects("{v1:nil}", "SHAPE");
rejects(first.replace("when: static", "when: static, extra: nil"), "SHAPE");
rejects(first.replace("when: static", "when: static, when: runtime"), "SHAPE");
rejects(first.replace("when: static", "when: {static: {x: nil, y: nil}}"), "SHAPE");
rejects(first.replace("writes: {only: nil}", "writes: {only: nil}, extra: nil"), "SHAPE");
rejects(first.replace(", writes: {only: nil}", ""), "SHAPE");
rejects(first.replace("provider:", "providers:"), "SHAPE");
rejects(first.replace("provider: {", "provider: {cons: {cdr: nil, car: {").replace("\n}, cdr:", "}}\n}, cdr:"), "SHAPE");
rejects(first.replace(list, contextName), "UNRESOLVED");
rejects(first.replace("example.org/first@1", names["left-runtime"]), "UNRESOLVED");
rejects(first.replace('{cons: {car: {variable: "0"}, cdr: nil}}', "nil"), "ARITY");
rejects(first.replace('variable: "0"', 'variable: "01"'), "VARIABLE");
rejects(first.replace('variable: "0"', "variable: 0"), "SHAPE");
rejects(first.replace('entry: "first"', "entry: first"), "SHAPE");
rejects(first.replace('entry: "first"', 'entry: ""'), "TEXT");
rejects(first.replace('entry: "first"',
  'entry: {cons: {car: {plane0: [0,0,0,0,0,0,0,0,0,0,0]}, cdr: nil}}'), "TEXT");
rejects(first.replace('"' + list + '"', "'" + list + "'"), "SHAPE");
rejects(first.replace("when: static", 'when: "static"'), "SHAPE");
rejects(examples["add-runtime"].replace('field: "dst"', "field: dst"), "SHAPE");
rejects(examples["add-runtime"].replace('field: "dst"', 'tag: "dst"'), "WRITE");
rejects(first.replace("346f8f04", "046f8f04"), "SPEC");
for (const policy of ["undefined", "type_error"]) {
  rejects(first.replace("signature:", "failure: " + policy + ", signature:"), "SHAPE");
}
rejects(first.replace("writes: {only: nil}", "writes: {only: {cons: {car: nil, cdr: nil}}}"), "WRITE");

const firstBinding = bindings["first-static"];
const [unicode] = readContext(first.replace('entry: "first"', 'entry: "Łódź 🦉"'));
assert.equal(unicode.provider.entry, "Łódź 🦉");
assert.equal(identity(unicode), identity(firstBinding));
assert.equal(preimage(firstBinding), "K.foreign.v1;19#example.org/first@164#" +
  "346f8f041039afcc8439f089cbb49137739e5cea738561499ff3b9b86234e7dc" +
  "P45#" + list + "1#1V1#0P45#" + result + "1#1V1#0");
for (const [field, replacement] of [["spec", "0".repeat(64)], ["operation", "example.org/first@2"]]) {
  const changed = structuredClone(firstBinding);
  changed.relation.define[field] = replacement;
  assert.notEqual(identity(changed), identity(firstBinding));
}
const changed = structuredClone(firstBinding);
changed.relation.define.signature.output = { variable: "1" };
assert.notEqual(identity(changed), identity(firstBinding));
const runtime = examples["first-runtime"];
assert.equal(identity(readContext(runtime)[0]), identity(firstBinding));
const altered = runtime.replace(firstBinding.provider.artifact.sha256, "0".repeat(64)).replace("{only: nil}", "unknown");
assert.equal(identity(readContext(altered)[0]), identity(firstBinding));

// Combine two lists using the existing K value notation.
function pair(a, b) {
  const first = parseValue(a);
  first.value.product.cdr = parseValue(b);
  return printValue(first);
}
const other = examples["add-runtime"];
assert.deepEqual(readContext(pair(first, other)).map(identity), [names["first-static"], names["add-runtime"]]);
assert.deepEqual(readContext(pair(other, first)).map(identity), [names["add-runtime"], names["first-static"]]);
rejects(pair(first, runtime), "DUPLICATE");
rejects(pair(other, examples["add-allocating"]), "DUPLICATE");

checkSemantics(bindings);
console.log("OK: foreign context shape, names, diagnostics and semantic examples");
