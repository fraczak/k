#!/usr/bin/env node

/**
 * Dynamic JSON (djson) binary bit-trie codec.
 *
 * Uses a unified binary bit-trie for both JSON arrays (list) and JSON
 * objects (object):
 *
 *   TRIE = <
 *     {} nil,
 *     {
 *       < {} nil, JSON val > val,
 *       TRIE 0,
 *       TRIE 1
 *     } trie
 *   >
 *
 * - In `list`, element at index i >= 0 is stored at the canonical binary
 *   bit-path of i (0 -> [], 1 -> [1], 2 -> [1,0], 3 -> [1,1], ...).
 * - In `object`, entry with key k is stored at the prefix-free Unicode
 *   character bit-path of k.
 */

import {
  Value,
  isVariant,
  withPattern,
  patternFromFilter,
  runCodecCLI
} from "./runtime/codec-sdk.mjs";
import { encodeNumberToValue, decodeValueToNumber } from "./ieee.mjs";
import {
  BMP_COMMON_HI,
  BMP_PRIVATE_HI,
  PLANES_2_16,
  UNIT,
  requireProduct,
  textToStringValue,
  stringValueToText
} from "./runtime/unicode-string.mjs";

export const doc = `
Dynamic JSON (djson) binary bit-trie codec.

Represents both JSON arrays (list) and JSON objects (object) using a
unified binary bit-trie:
  TRIE = <
    {} nil,
    {
      < {} nil, JSON val > val,
      TRIE 0,
      TRIE 1
    } trie
  >
`;

export const DJSON_PATTERN = patternFromFilter(`
? <
  {
    < {} "+", {} "-" > 0_sign,
    {
      < {} 0, {} 1 >=Bit 00,
      Bit 01, Bit 02, Bit 03, Bit 04, Bit 05,
      Bit 06, Bit 07, Bit 08, Bit 09, Bit 10
    } 1_exp11,
    {
      Bit 00, Bit 01, Bit 02, Bit 03, Bit 04, Bit 05,
      Bit 06, Bit 07, Bit 08, Bit 09, Bit 10, Bit 11,
      Bit 12, Bit 13, Bit 14, Bit 15, Bit 16, Bit 17,
      Bit 18, Bit 19, Bit 20, Bit 21, Bit 22, Bit 23,
      Bit 24, Bit 25, Bit 26, Bit 27, Bit 28, Bit 29,
      Bit 30, Bit 31, Bit 32, Bit 33, Bit 34, Bit 35,
      Bit 36, Bit 37, Bit 38, Bit 39, Bit 40, Bit 41,
      Bit 42, Bit 43, Bit 44, Bit 45, Bit 46, Bit 47,
      Bit 48, Bit 49, Bit 50, Bit 51
    } 2_fraction
  } number,

  <
    {} nil,
    {
      <
        {
          < {} 0, {} 1 >=Bit7 0,
          Bit7 1, Bit7 2, Bit7 3, Bit7 4, Bit7 5, Bit7 6
        }=Bits7 ascii,
        {
          <
            { Bit7 0, Bit7 1, Bit7 2 }=Bits3 h08_0F,
            Bits7 h10_7F,
            Bits7 h80_CF,
            Bits3 hD0_D7,
            {} hF9,
            { Bit7 0 }=Bits1 hFA_FB,
            Bits1 hFC_FD,
            Bits1 hFE_FF
          > hi,
          {
            Bit7 0, Bit7 1, Bit7 2, Bit7 3,
            Bit7 4, Bit7 5, Bit7 6, Bit7 7
          }=Bits8 lo
        } bmp_common,
        {
          <
            { Bit7 0, Bit7 1, Bit7 2, Bit7 3 } hE0_EF,
            Bits3 hF0_F7,
            {} hF8
          > hi,
          Bits8 lo
        } bmp_private_use,
        {
          Bit7 0, Bit7 1, Bit7 2, Bit7 3, Bit7 4, Bit7 5,
          Bit7 6, Bit7 7, Bit7 8, Bit7 9, Bit7 10
        } plane0,
        { Bits8 mid, Bits8 lo } supplementary_plane1,
        {
          <
            Bits1 p02_03,
            { Bit7 0, Bit7 1 } p04_07,
            Bits3 p08_0F,
            {} p10
          > plane,
          Bits8 mid,
          Bits8 lo
        } supplementary_planes2_16
      > car,
      Str cdr
    } cons
  > = Str string,

  < {} true, {} false > bool,
  {} null,

  <
    {} nil,
    {
      < {} nil, JSON val > val,
      TRIE 0,
      TRIE 1
    } trie
  > = TRIE list,

  TRIE object
> = JSON
`);

const NIL = Value.variant("nil", UNIT);

function pushBitsMSB(out, width, n) {
  for (let i = width - 1; i >= 0; i--) {
    out.push((n >> i) & 1);
  }
}

function bitsMSB(width, n) {
  const bits = [];
  pushBitsMSB(bits, width, n);
  return bits;
}

function readBitsMSB(bits, offset, width) {
  let n = 0;
  for (let i = 0; i < width; i++) {
    n = (n << 1) | bits[offset + i];
  }
  return n;
}

export function indexToBitPath(index) {
  const bits = [];
  for (let n = index; n > 0; n = Math.floor(n / 2)) {
    bits.push(n & 1);
  }
  return bits.reverse();
}

export function bitPathToIndex(bits) {
  let n = 0;
  for (const b of bits) {
    n = n * 2 + b;
  }
  return n;
}

// The path of each range in the tables of unicode-string.mjs.
const COMMON_HI_PATHS = BMP_COMMON_HI.map((_, index) => bitsMSB(3, index));
const PRIVATE_HI_PATHS = [[0], [1, 0], [1, 1]];
const PLANE_PATHS = PLANES_2_16.map((_, index) => bitsMSB(2, index));

function pushRange(out, ranges, paths, n, name) {
  const index = ranges.findIndex(([, first, last]) => n >= first && n <= last);
  if (index < 0) throw new Error(`Unsupported ${name}: ${n}`);
  const [, first, , width] = ranges[index];
  out.push(...paths[index]);
  pushBitsMSB(out, width, n - first);
}

export function codePointToBitPath(cp, out = []) {
  if (cp <= 0x7f) {
    out.push(0);
    pushBitsMSB(out, 7, cp);
    return out;
  }
  if (cp <= 0x7ff) {
    out.push(1, 0);
    pushBitsMSB(out, 11, cp);
    return out;
  }
  const plane = cp >> 16;
  const hi = (cp >> 8) & 0xff;
  if (plane === 0) {
    if (hi >= 0xe0 && hi <= 0xf8) {
      out.push(1, 1, 1, 0);
      pushRange(out, BMP_PRIVATE_HI, PRIVATE_HI_PATHS, hi);
    } else {
      out.push(1, 1, 0);
      pushRange(out, BMP_COMMON_HI, COMMON_HI_PATHS, hi, "BMP hi byte");
    }
  } else {
    if (plane === 1) {
      out.push(1, 1, 1, 1, 0);
    } else {
      out.push(1, 1, 1, 1, 1);
      pushRange(out, PLANES_2_16, PLANE_PATHS, plane, "plane");
    }
    pushBitsMSB(out, 8, hi);
  }
  pushBitsMSB(out, 8, cp & 0xff);
  return out;
}

export function stringToBitPath(str) {
  const out = [];
  for (const ch of str) {
    codePointToBitPath(ch.codePointAt(0), out);
  }
  return out;
}

export function bitPathToString(bits) {
  let i = 0;
  let out = "";
  const read = (width) => {
    i += width;
    return readBitsMSB(bits, i - width, width);
  };
  const isZero = () => bits[i++] === 0;
  // The range whose path comes next; every other path, also one that ends too early, means the last range.
  const matchRange = (ranges, paths) => {
    let index = paths.findIndex((path) => path.every((bit, k) => bits[i + k] === bit));
    if (index < 0) index = paths.length - 1;
    i += paths[index].length;
    return ranges[index];
  };
  const readInRange = ([, first, , width]) => first + read(width);

  while (i < bits.length) {
    let cp;
    if (isZero()) {
      cp = read(7);
    } else if (isZero()) {
      cp = read(11);
    } else {
      let high;
      if (isZero()) high = readInRange(BMP_COMMON_HI[read(3)]);
      else if (isZero()) high = readInRange(matchRange(BMP_PRIVATE_HI, PRIVATE_HI_PATHS));
      else if (isZero()) high = (1 << 8) | read(8);
      else high = (readInRange(matchRange(PLANES_2_16, PLANE_PATHS)) << 8) | read(8);
      cp = (high << 8) | read(8);
    }
    out += String.fromCodePoint(cp);
  }
  return out;
}

function makeMutableNode() {
  return { val: null, 0: null, 1: null };
}

function insertMutableTrie(root, bits, kVal) {
  let curr = root;
  for (const bit of bits) {
    curr = curr[bit] ??= makeMutableNode();
  }
  curr.val = kVal;
}

function mutableNodeToK(node) {
  if (!node) return NIL;
  const valField = node.val !== null
    ? Value.variant("val", node.val)
    : NIL;
  const b0 = mutableNodeToK(node[0]);
  const b1 = mutableNodeToK(node[1]);
  if (node.val === null && b0 === NIL && b1 === NIL) {
    return NIL;
  }
  return Value.variant("trie", Value.product({
    val: valField,
    0: b0,
    1: b1
  }));
}

function collectTrieEntries(kNode, pathBits = [], entries = []) {
  if (!isVariant(kNode)) {
    throw new Error("djson: expected variant (nil or trie)");
  }
  if (kNode.tag === "nil") {
    return entries;
  }
  if (kNode.tag !== "trie") {
    throw new Error(`djson: unexpected tag ${kNode.tag}`);
  }
  const prod = requireProduct(kNode.value, "djson.trie");
  if (!isVariant(prod.val)) {
    throw new Error("djson.trie.val: expected variant");
  }
  if (prod.val.tag === "val") {
    entries.push({ bits: pathBits.slice(), val: prod.val.value });
  } else if (prod.val.tag !== "nil") {
    throw new Error(
      `djson.trie.val: unexpected tag ${prod.val.tag}`
    );
  }
  for (const bit of [0, 1]) {
    pathBits.push(bit);
    collectTrieEntries(prod[bit], pathBits, entries);
    pathBits.pop();
  }
  return entries;
}

function trieOf(entries, pathOf) {
  const root = makeMutableNode();
  for (const [key, item] of entries) {
    insertMutableTrie(root, pathOf(key), fromJsonValue(item));
  }
  return mutableNodeToK(root);
}

export function fromJsonValue(value) {
  if (value === null) {
    return Value.variant("null", UNIT);
  }
  if (typeof value === "boolean") {
    return Value.variant(
      "bool",
      Value.variant(value ? "true" : "false", UNIT)
    );
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("JSON numbers must be finite");
    }
    return Value.variant("number", encodeNumberToValue(value));
  }
  if (typeof value === "string") {
    return Value.variant("string", textToStringValue(value));
  }
  if (Array.isArray(value)) {
    return Value.variant("list", trieOf(value.entries(), indexToBitPath));
  }
  if (value && typeof value === "object") {
    return Value.variant("object", trieOf(Object.entries(value), stringToBitPath));
  }
  throw new Error(`Unsupported JSON value: ${value}`);
}

export function toJsonValue(value) {
  if (!isVariant(value)) {
    throw new Error("djson: expected top-level Variant");
  }
  if (value.tag === "null") {
    requireProduct(value.value, "djson.null");
    return null;
  }
  if (value.tag === "bool") {
    if (!isVariant(value.value)) {
      throw new Error("djson.bool: expected variant");
    }
    if (value.value.tag === "true") return true;
    if (value.value.tag === "false") return false;
    throw new Error(`djson.bool: invalid tag ${value.value.tag}`);
  }
  if (value.tag === "number") {
    return decodeValueToNumber(value.value);
  }
  if (value.tag === "string") {
    return stringValueToText(value.value);
  }
  if (value.tag === "list") {
    const entries = collectTrieEntries(value.value);
    entries.sort((a, b) =>
      bitPathToIndex(a.bits) - bitPathToIndex(b.bits)
    );
    return entries.map((e) => toJsonValue(e.val));
  }
  if (value.tag === "object") {
    const entries = collectTrieEntries(value.value);
    const result = {};
    for (const e of entries) {
      result[bitPathToString(e.bits)] = toJsonValue(e.val);
    }
    return result;
  }
  throw new Error(`djson: unsupported tag ${value.tag}`);
}

export const DJSON_BTRIE_PATTERN = DJSON_PATTERN;
export const pattern = DJSON_PATTERN;

export function parse(rawText) {
  const text = String(rawText).trim();
  if (!text) throw new Error("Empty JSON input");
  const parsed = JSON.parse(text);
  const val = fromJsonValue(parsed);
  return withPattern(val, DJSON_PATTERN);
}

export function print(value) {
  return JSON.stringify(toJsonValue(value));
}

export const codec = {
  name: "djson",
  doc,
  pattern: DJSON_PATTERN,
  parse,
  print
};

export default codec;

runCodecCLI(import.meta.url, { parse, print, doc });
