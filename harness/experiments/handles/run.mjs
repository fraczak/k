import assert from "node:assert/strict";
import { Value } from "../../../Value.mjs";
import { INT_LIST_PATTERN, parse, print } from "../../../codecs/int.mjs";
import { decodeWire, encodeToWire } from "../../../codecs/runtime/prefix-codec.mjs";
import {
  compileUVMLivePolymorphicWasm, createUVMLiveSession, instantiateUVMLivePolymorphicWasm
} from "../../../uvm/index.mjs";
import { checkByte } from "./byte.mjs";
import { compileSecond, compileChain, exportInts, importInts, source, vector } from "./adapter.mjs";

function listFrame(items, pattern) {
  const nil = Value.variant("nil", Value.product({}));
  const list = items.reduceRight((cdr, car) => Value.variant("cons", Value.product({ car, cdr })), nil);
  return encodeToWire(list, [
    ["closed-union", [["cons", 1], ["nil", 2]]],
    ["closed-product", [["car", 3], ["cdr", 0]]],
    ["closed-product", []],
    ...pattern.map(([kind, edges]) => [kind, edges.map(([label, i]) => [label, i + 3])])
  ]);
}

const intFrame = text => encodeToWire(parse(text), INT_LIST_PATTERN);
const decode = frame => decodeWire(frame, { eager: true }).value;
await checkByte();
console.log("All 256 bytes matched with and without the wrapper. Projection .byte .7 passed.");

const session = createUVMLiveSession();
const second = await compileSecond(session);
const calls = [];
const disposed = [];
const chain = await compileChain(session, call => calls.push(call), view => disposed.push(view));

const standard = await compileUVMLivePolymorphicWasm(source);
const reference = await instantiateUVMLivePolymorphicWasm(standard.wasmBytes);

function selectFrame(frame) {
  const original = reference.execute(frame);
  const actual = second.wire(frame);
  assert.equal(actual.status, original.status);
  assert.deepEqual(actual.value ?? null, original.wire);
  return actual;
}

function checkSelection() {
  const ints = selectFrame(intFrame("[2,3]"));
  assert.equal(ints.status, "OK");
  assert.equal(print(decode(ints.value)), "3");

  const colors = ["red", "blue"].map(label => Value.variant(label, Value.product({})));
  const color = selectFrame(listFrame(colors, [
    ["closed-union", [["blue", 1], ["red", 1]]], ["closed-product", []]
  ]));
  assert.equal(decode(color.value).tag, "blue");
  assert.deepEqual(color.words, ints.words);
  assert.throws(() => importInts(color.value), /list of integers/);

  // X can itself be a list. Only its selected occurrence needs conversion.
  const big = parse("[2147483648]");
  const small = parse("[2,3]");
  const nested = selectFrame(listFrame([big, small], INT_LIST_PATTERN));
  assert.deepEqual(nested.words, ints.words);
  assert.deepEqual(importInts(nested.value), Int32Array.of(2, 3));
  const reversed = selectFrame(listFrame([small, big], INT_LIST_PATTERN));
  assert.equal(print(decode(reversed.value)), "[2147483648]");
  assert.throws(() => importInts(reversed.value), RangeError);

  for (const input of ["[]", "[2]"]) assert.equal(selectFrame(intFrame(input)).status, "FAILED");
  assert.equal(print(decode(selectFrame(intFrame("[2,3,4]")).value)), "3");
  return { words: ints.words, selectedList: nested.value };
}

function checkChain(words) {
  // Two overlapping views. The allocating provider must preserve both.
  const buffer = Int32Array.of(1, 2, 3);
  const src = buffer.subarray(0, 2);
  const dst = buffer.subarray(1);
  const a = session.adopt(vector, src);
  const b = session.adopt(vector, dst);
  const chosen = second.resources(vector, [a, b]);
  assert.deepEqual(chosen.words, words);
  session.release(b);
  assert.equal(session.borrow(chosen.value, vector), dst);
  const output = chain.execute([a, chosen.value], a);
  assert.equal(output.status, "OK");
  assert.equal(output.stats.liveRcObjects, 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].dst, dst);
  assert.equal(calls[0].src, src);
  assert.equal(calls[1].src, src);
  const intermediate = calls[0].result.ok;
  assert.deepEqual(intermediate, Int32Array.of(3, 5));
  assert.equal(calls[1].dst, intermediate);
  assert.deepEqual(buffer, Int32Array.of(1, 2, 3));
  const final = session.borrow(output.value, vector);
  assert.equal(final, calls[1].result.ok);
  assert.notEqual(final, intermediate);
  assert.deepEqual(final, Int32Array.of(4, 7));
  assert.equal(disposed.length, 1);
  assert.equal(disposed[0], intermediate);

  const again = second.resources(vector, [a, output.value]);
  assert.deepEqual(again.words, words);
  for (const ref of [a, chosen.value, output.value]) session.release(ref);
  assert.equal(disposed.length, 1);
  assert.equal(session.borrow(again.value, vector), final);
  assert.equal(print(decode(exportInts(final))), "[4,7]");
  session.release(again.value);
  assert.equal(disposed.length, 2);
  assert.equal(disposed[1], final);
}

function checkWireRoundTrip(selectedList) {
  calls.length = disposed.length = 0;
  const src = session.adopt(vector, importInts(intFrame("[1,2]")));
  const dst = session.adopt(vector, importInts(selectedList));
  const output = chain.execute([src, dst], src);
  assert.equal(output.status, "OK");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].dst, calls[0].result.ok);
  const frame = exportInts(session.borrow(output.value, vector));
  assert.deepEqual(frame, intFrame("[4,7]"));
  for (const ref of [src, dst, output.value]) session.release(ref);
  assert.equal(disposed.length, 2);
}

function checkBoundaries() {
  calls.length = disposed.length = 0;
  const other = createUVMLiveSession();
  const alien = other.adopt(vector, Int32Array.of(1));
  const wrong = session.adopt("example.org/Image@1", {});
  const stale = session.adopt(vector, Int32Array.of(1));
  session.release(stale);
  const one = session.adopt(vector, importInts(intFrame("[1]")));
  const two = session.adopt(vector, importInts(intFrame("[1,2]")));
  assert.equal(second.resources(vector, []).status, "FAILED");
  assert.equal(second.resources(vector, [one]).status, "FAILED");
  assert.equal(chain.execute([one], two).status, "FAILED");
  for (const ref of [wrong, stale, alien]) {
    assert.throws(() => second.resources(vector, [ref, one]), /foreign reference|Expected example/);
    assert.throws(() => chain.execute([ref, one], two), /foreign reference|Expected example/);
  }
  const bad = session.adopt(vector, [1]);
  assert.throws(() => chain.execute([one, one], bad), /Int32Array/);
  assert.equal(calls.length, 0);

  // A valid unsuccessful result is rejected by the first /ok in K.
  const mismatch = chain.execute([two, one], two);
  assert.equal(mismatch.status, "FAILED");
  assert.equal(mismatch.stats.liveRcObjects, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].result, { unsuccessful: {} });
  assert.equal(disposed.length, 0);

  // Explicit wire import, aliasing and signed wraparound in both calls.
  const high = session.adopt(vector, importInts(intFrame("[2147483647]")));
  const same = second.resources(vector, [high, high]);
  const wrapped = chain.execute([one, same.value], high);
  assert.equal(wrapped.status, "OK");
  assert.equal(calls.length, 3);
  assert.equal(calls[1].dst, calls[1].src);
  assert.deepEqual(calls[1].result.ok, Int32Array.of(-2));
  assert.deepEqual(session.borrow(wrapped.value, vector), Int32Array.of(2147483645));
  assert.deepEqual(session.borrow(high, vector), Int32Array.of(2147483647));
  for (const ref of [wrong, one, two, bad, high, same.value, wrapped.value]) session.release(ref);
  other.release(alien);
  assert.equal(disposed.length, 2);
}

try {
  const { words, selectedList } = checkSelection();
  console.log("Wire results matched the standard polymorphic adapter byte for byte");
  checkChain(words);
  console.log("One compiled second, identical adapter words for K integers, colors, lists and live references");
  console.log("  " + words.join(" "));
  console.log("Compiled selection and two calls, [2,3] + [1,2] -> [3,5] + [1,2] -> [4,7]");
  console.log("The second call borrowed the exact first result. Both outputs were released once.");
  checkWireRoundTrip(selectedList);
  console.log("Explicit import and export reproduced the [4,7] k-wire envelope");
  checkBoundaries();
  console.log("Passed short lists, wrong types, invalid references, unequal lengths, aliasing and wraparound");
} finally {
  reference.close();
  chain.close();
  second.close();
}
