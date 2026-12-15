import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import k, { parseValue, printValue } from "../index.mjs";
import { Value, withPattern } from "../Value.mjs";
import { parse as utf8 } from "../codecs/utf8.mjs";
import { STRING_PATTERN_PROPERTY_LIST, stringValueToText } from "../codecs/string-codec.mjs";
import { patternFromFilter } from "../codecs/runtime/pattern-k.mjs";
import { decodeWire, encodeToWire } from "../codecs/runtime/prefix-codec.mjs";

const core = readFileSync(new URL("../core.k", import.meta.url), "utf8");
assert.deepEqual(patternFromFilter(core.replace(/\? pattern\[\]\s*$/, "?string[]")), STRING_PATTERN_PROPERTY_LIST);

function roundTrip(source, expected = source, pattern) {
  const input = parseValue(source);
  const wire = encodeToWire(input, pattern);
  for (const eager of [false, true]) {
    const { value } = decodeWire(wire, { eager });
    const printed = printValue(value);
    assert.equal(printed, expected);
    assert.deepEqual(encodeToWire(parseValue(printed), pattern), wire);
  }
}

for (const text of [
  "", "nil", "hello", "Łódź", "🦉", "e\u0301", '"\\\n\r\t\b\f\0', "\\n\\u0041",
  "\x7f\u0080\u07ff\u0800\ud7ff\ue000\uf8ff\uf900\uffff\u{10000}\u{20000}\u{10ffff}"
]) {
  const source = JSON.stringify(text);
  const value = k.parseValue(source);
  assert.equal(stringValueToText(value), text);
  assert.equal(k.printValue(value), source);
  assert.deepEqual(encodeToWire(value), encodeToWire(utf8(text)));
  roundTrip(source);
}
roundTrip('"\\u0141\\u00f3d\\u017a \\ud83e\\udd89"', '"Łódź 🦉"');
roundTrip("hello");
roundTrip("nil");
roundTrip("'nil'", "nil");
roundTrip("'hello world'");
roundTrip("'🦉'");
roundTrip("'it\\'s \"me\"'");
roundTrip("'a\\\\n'");
roundTrip("''");
roundTrip("['a b',\"a b\",nil,\"\"]");
roundTrip('{"title":"Łódź","mode":static}', '{mode:static,title:"Łódź"}');
roundTrip('{"hello" "field a", "🦉" other}', "{'field a':\"hello\",other:\"🦉\"}");
roundTrip('{outer:{left:"",right:nil}}');
roundTrip('{a:"",b:"first"}', '{a:"",b:"first"}', patternFromFilter("?{X a, X b}"));
roundTrip('{__proto__:"text",constructor:ok}');
roundTrip('{cons:{car:hello,cdr:nil}}');
roundTrip('{cons:{car:"a",cdr:nil}}');
roundTrip('{"string":{}}', "string");
for (const bad of ['"\\q"', '"\\ud800"', '"\\udfff"', "'\\udfff'", '"\\u12"', '"broken']) {
  assert.throws(() => parseValue(bad));
}
assert.throws(() => parseValue('{"a":ok,a:"text"}'), /Duplicate label/);

// A structural string can contain a noncanonical encoding of ASCII in
// plane0. Printing it as a literal would replace that character's tag.
const bits = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [i, parseValue("0")]));
const overlong = withPattern(Value.variant("cons", Value.product({
  car: Value.variant("plane0", Value.product(bits)), cdr: parseValue("nil")
})), STRING_PATTERN_PROPERTY_LIST);
assert.equal(parseValue(printValue(overlong)).value.product.car.tag, "plane0");

// The wire schema stays recursive even when literal text is deeply nested.
const long = "abc".repeat(4000);
const text = '{body:"' + long + '",end:""}';
const wire = encodeToWire(parseValue(text));
assert.equal(printValue(decodeWire(wire).value), text);
console.log("textual K values: quoted tags, Unicode literals and wire round trips passed");
