import { Value, isProduct, isVariant } from "../../Value.mjs";

export const UNIT = Value.product({});
export const BIT0 = Value.variant("0", UNIT);
export const BIT1 = Value.variant("1", UNIT);

// Ranges of high bytes and of planes that have a tag of their own:
// the tag, the first and last number, and the width in bits of the offset in the range.
export const BMP_COMMON_HI = [
  ["h08_0F", 0x08, 0x0f, 3],
  ["h10_7F", 0x10, 0x7f, 7],
  ["h80_CF", 0x80, 0xcf, 7],
  ["hD0_D7", 0xd0, 0xd7, 3],
  ["hF9", 0xf9, 0xf9, 0],
  ["hFA_FB", 0xfa, 0xfb, 1],
  ["hFC_FD", 0xfc, 0xfd, 1],
  ["hFE_FF", 0xfe, 0xff, 1]
];
export const BMP_PRIVATE_HI = [
  ["hE0_EF", 0xe0, 0xef, 4],
  ["hF0_F7", 0xf0, 0xf7, 3],
  ["hF8", 0xf8, 0xf8, 0]
];
export const PLANES_2_16 = [
  ["p02_03", 2, 3, 1],
  ["p04_07", 4, 7, 2],
  ["p08_0F", 8, 15, 3],
  ["p10", 16, 16, 0]
];

let lazyStringDecoder = null;

function setLazyStringDecoder(fn) {
  lazyStringDecoder = fn;
}

export function requireProduct(value, where) {
  if (!isProduct(value)) {
    throw new Error(`${where}: expected Product`);
  }
  return value.product;
}

export function requireVariant(value, where) {
  if (!isVariant(value)) {
    throw new Error(`${where}: expected Variant`);
  }
  return value;
}

function bitsProduct(width, n) {
  const product = {};
  for (let i = width - 1; i >= 0; i--) {
    product[i] = (n >> i) & 1 ? BIT1 : BIT0;
  }
  return Value.product(product);
}

function parseBitsProduct(value, width, where) {
  const product = requireProduct(value, where);
  let n = 0;
  for (let i = width - 1; i >= 0; i--) {
    const entry = requireVariant(product[i], `${where}.bit${i}`);
    if (entry.tag !== "0" && entry.tag !== "1") {
      throw new Error(`${where}.bit${i}: expected tag 0 or 1`);
    }
    n = (n << 1) | (entry.tag === "1" ? 1 : 0);
  }
  return n;
}

function byteProduct(n) {
  return bitsProduct(8, n);
}

function parseByteProduct(value, where) {
  return parseBitsProduct(value, 8, where);
}

function encodeInRange(ranges, n) {
  const [tag, first, , width] = ranges.find(([, , last]) => n <= last);
  return Value.variant(tag, bitsProduct(width, n - first));
}

function decodeInRange(ranges, value, where, name = where) {
  const { tag, value: offset } = requireVariant(value, where);
  const range = ranges.find(([candidate]) => candidate === tag);
  if (!range) throw new Error(`Unsupported ${name} tag: ${tag}`);
  const [, first, , width] = range;
  return width === 0 ? first : first + parseBitsProduct(offset, width, tag);
}

function codePointToUnicodeValue(cp) {
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff) {
    throw new Error(`Code point out of Unicode range: ${cp}`);
  }
  if (cp >= 0xd800 && cp <= 0xdfff) {
    throw new Error(`Surrogate code point is not a scalar value: U+${cp.toString(16).toUpperCase()}`);
  }

  if (cp <= 0x7f) {
    return Value.variant("ascii", bitsProduct(7, cp));
  }

  if (cp <= 0x7ff) {
    return Value.variant("plane0", bitsProduct(11, cp));
  }

  const plane = cp >> 16;
  const hi = (cp >> 8) & 0xff;
  const lo = byteProduct(cp & 0xff);

  if (plane === 0) {
    return hi >= 0xe0 && hi <= 0xf8
      ? Value.variant("bmp_private_use", Value.product({ hi: encodeInRange(BMP_PRIVATE_HI, hi), lo }))
      : Value.variant("bmp_common", Value.product({ hi: encodeInRange(BMP_COMMON_HI, hi), lo }));
  }

  const mid = byteProduct(hi);
  if (plane === 1) {
    return Value.variant("supplementary_plane1", Value.product({ mid, lo }));
  }
  return Value.variant("supplementary_planes2_16", Value.product({
    plane: encodeInRange(PLANES_2_16, plane),
    mid,
    lo
  }));
}

const SEVERAL_BYTE_TAGS = new Set([
  "bmp_common",
  "bmp_private_use",
  "supplementary_plane1",
  "supplementary_planes2_16"
]);

function unicodeValueToCodePoint(value) {
  const { tag, value: payload } = requireVariant(value, "unicode");
  if (tag === "ascii") return parseBitsProduct(payload, 7, tag);
  if (tag === "plane0") return parseBitsProduct(payload, 11, tag);

  if (!SEVERAL_BYTE_TAGS.has(tag)) throw new Error(`Unsupported unicode tag: ${tag}`);

  const { plane, mid, hi, lo } = requireProduct(payload, tag);
  let high;
  if (tag === "bmp_common") {
    high = decodeInRange(BMP_COMMON_HI, hi, "bmp_common.hi");
  } else if (tag === "bmp_private_use") {
    high = decodeInRange(BMP_PRIVATE_HI, hi, "bmp_private_use.hi");
  } else {
    const planeNumber = tag === "supplementary_plane1"
      ? 1
      : decodeInRange(PLANES_2_16, plane, "supplementary_planes2_16.plane", "supplementary plane");
    high = (planeNumber << 8) | parseByteProduct(mid, `${tag}.mid`);
  }
  return (high << 8) | parseByteProduct(lo, `${tag}.lo`);
}

function textToStringValue(text) {
  let out = Value.variant("nil", UNIT);
  const chars = Array.from(text);
  for (let i = chars.length - 1; i >= 0; i--) {
    const cp = chars[i].codePointAt(0);
    out = Value.variant("cons", Value.product({
      car: codePointToUnicodeValue(cp),
      cdr: out
    }));
  }
  return out;
}

function stringValueToText(value, { canonical = false } = {}) {
  if (lazyStringDecoder && !canonical) {
    const fast = lazyStringDecoder(value);
    if (fast !== null) return fast;
  }

  const chunks = [];
  let chunk = "";
  let cursor = value;

  while (true) {
    const list = requireVariant(cursor, "string");
    if (list.tag === "nil") {
      requireProduct(list.value, "string.nil");
      if (chunk.length > 0) chunks.push(chunk);
      return chunks.join("");
    }
    if (list.tag !== "cons") {
      throw new Error(`Unsupported string list tag: ${list.tag}`);
    }
    const pair = requireProduct(list.value, "string.cons");
    const cp = unicodeValueToCodePoint(pair.car);
    // plane0 has enough bits to spell ASCII a second way. A literal would
    // reparse with the ascii tag, so preserve this value structurally.
    if (canonical && pair.car.tag === "plane0" && cp <= 0x7f) return null;
    chunk += String.fromCodePoint(cp);
    if (chunk.length >= 8192) {
      chunks.push(chunk);
      chunk = "";
    }
    cursor = pair.cdr;
  }
}

export {
  byteProduct,
  parseByteProduct,
  codePointToUnicodeValue,
  unicodeValueToCodePoint,
  textToStringValue,
  stringValueToText,
  setLazyStringDecoder
};
