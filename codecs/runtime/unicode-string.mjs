import { Value, isProduct, isVariant } from "../../Value.mjs";

const UNIT = Value.product({});
const BIT0 = Value.variant("0", UNIT);
const BIT1 = Value.variant("1", UNIT);
const BIT_KEYS = [
  "0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10"
];

let lazyStringDecoder = null;

function setLazyStringDecoder(fn) {
  lazyStringDecoder = fn;
}

function bitValue(bit) {
  return bit === 0 ? BIT0 : BIT1;
}

function requireProduct(value, where) {
  if (!isProduct(value)) {
    throw new Error(`${where}: expected Product`);
  }
  return value.product;
}

function requireVariant(value, where) {
  if (!isVariant(value)) {
    throw new Error(`${where}: expected Variant`);
  }
  return value;
}

function bitsProduct(width, n) {
  const product = {};
  for (let i = width - 1; i >= 0; i--) {
    const key = i < BIT_KEYS.length ? BIT_KEYS[i] : String(i);
    product[key] = bitValue((n >> i) & 1);
  }
  return Value.product(product);
}

function parseBitsProduct(value, maxBit, where) {
  const product = requireProduct(value, where);
  let n = 0;
  for (let i = maxBit; i >= 0; i--) {
    const key = i < BIT_KEYS.length ? BIT_KEYS[i] : String(i);
    const entry = requireVariant(product[key], `${where}.bit${i}`);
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
  return parseBitsProduct(value, 7, where);
}

function encodeBmpCommonHi(hi) {
  if (hi >= 0x08 && hi <= 0x0f) return Value.variant("h08_0F", bitsProduct(3, hi - 0x08));
  if (hi >= 0x10 && hi <= 0x7f) return Value.variant("h10_7F", bitsProduct(7, hi - 0x10));
  if (hi >= 0x80 && hi <= 0xcf) return Value.variant("h80_CF", bitsProduct(7, hi - 0x80));
  if (hi >= 0xd0 && hi <= 0xd7) return Value.variant("hD0_D7", bitsProduct(3, hi - 0xd0));
  if (hi === 0xf9) return Value.variant("hF9", UNIT);
  if (hi >= 0xfa && hi <= 0xfb) return Value.variant("hFA_FB", bitsProduct(1, hi - 0xfa));
  if (hi >= 0xfc && hi <= 0xfd) return Value.variant("hFC_FD", bitsProduct(1, hi - 0xfc));
  if (hi >= 0xfe && hi <= 0xff) return Value.variant("hFE_FF", bitsProduct(1, hi - 0xfe));
  throw new Error(`Unsupported BMP common hi byte: 0x${hi.toString(16)}`);
}

function decodeBmpCommonHi(value) {
  const v = requireVariant(value, "bmp_common.hi");
  if (v.tag === "h08_0F") return 0x08 + parseBitsProduct(v.value, 2, "h08_0F");
  if (v.tag === "h10_7F") return 0x10 + parseBitsProduct(v.value, 6, "h10_7F");
  if (v.tag === "h80_CF") return 0x80 + parseBitsProduct(v.value, 6, "h80_CF");
  if (v.tag === "hD0_D7") return 0xd0 + parseBitsProduct(v.value, 2, "hD0_D7");
  if (v.tag === "hF9") return 0xf9;
  if (v.tag === "hFA_FB") return 0xfa + parseBitsProduct(v.value, 0, "hFA_FB");
  if (v.tag === "hFC_FD") return 0xfc + parseBitsProduct(v.value, 0, "hFC_FD");
  if (v.tag === "hFE_FF") return 0xfe + parseBitsProduct(v.value, 0, "hFE_FF");
  throw new Error(`Unsupported bmp_common.hi tag: ${v.tag}`);
}

function encodeBmpPrivateHi(hi) {
  if (hi >= 0xe0 && hi <= 0xef) return Value.variant("hE0_EF", bitsProduct(4, hi - 0xe0));
  if (hi >= 0xf0 && hi <= 0xf7) return Value.variant("hF0_F7", bitsProduct(3, hi - 0xf0));
  if (hi === 0xf8) return Value.variant("hF8", UNIT);
  throw new Error(`Unsupported BMP private-use hi byte: 0x${hi.toString(16)}`);
}

function decodeBmpPrivateHi(value) {
  const v = requireVariant(value, "bmp_private_use.hi");
  if (v.tag === "hE0_EF") return 0xe0 + parseBitsProduct(v.value, 3, "hE0_EF");
  if (v.tag === "hF0_F7") return 0xf0 + parseBitsProduct(v.value, 2, "hF0_F7");
  if (v.tag === "hF8") return 0xf8;
  throw new Error(`Unsupported bmp_private_use.hi tag: ${v.tag}`);
}

function encodePlane2To16(plane) {
  if (plane >= 2 && plane <= 3) return Value.variant("p02_03", bitsProduct(1, plane - 2));
  if (plane >= 4 && plane <= 7) return Value.variant("p04_07", bitsProduct(2, plane - 4));
  if (plane >= 8 && plane <= 15) return Value.variant("p08_0F", bitsProduct(3, plane - 8));
  if (plane === 16) return Value.variant("p10", UNIT);
  throw new Error(`Plane out of range for supplementary_planes2_16: ${plane}`);
}

function decodePlane2To16(value) {
  const v = requireVariant(value, "supplementary_planes2_16.plane");
  if (v.tag === "p02_03") return 2 + parseBitsProduct(v.value, 0, "p02_03");
  if (v.tag === "p04_07") return 4 + parseBitsProduct(v.value, 1, "p04_07");
  if (v.tag === "p08_0F") return 8 + parseBitsProduct(v.value, 2, "p08_0F");
  if (v.tag === "p10") return 16;
  throw new Error(`Unsupported supplementary plane tag: ${v.tag}`);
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

  if (cp <= 0xffff) {
    const hi = (cp >> 8) & 0xff;
    const lo = cp & 0xff;
    if (hi >= 0xe0 && hi <= 0xf8) {
      return Value.variant("bmp_private_use", Value.product({ hi: encodeBmpPrivateHi(hi), lo: byteProduct(lo) }));
    }
    return Value.variant("bmp_common", Value.product({ hi: encodeBmpCommonHi(hi), lo: byteProduct(lo) }));
  }

  const mid = (cp >> 8) & 0xff;
  const lo = cp & 0xff;

  if (cp <= 0x1ffff) {
    return Value.variant("supplementary_plane1", Value.product({
      mid: byteProduct(mid),
      lo: byteProduct(lo)
    }));
  }

  const plane = cp >> 16;
  return Value.variant("supplementary_planes2_16", Value.product({
    plane: encodePlane2To16(plane),
    mid: byteProduct(mid),
    lo: byteProduct(lo)
  }));
}

function unicodeValueToCodePoint(value) {
  const v = requireVariant(value, "unicode");

  if (v.tag === "ascii") return parseBitsProduct(v.value, 6, "ascii");
  if (v.tag === "plane0") return parseBitsProduct(v.value, 10, "plane0");

  if (v.tag === "bmp_common") {
    const p = requireProduct(v.value, "bmp_common");
    return (decodeBmpCommonHi(p.hi) << 8) | parseByteProduct(p.lo, "bmp_common.lo");
  }

  if (v.tag === "bmp_private_use") {
    const p = requireProduct(v.value, "bmp_private_use");
    return (decodeBmpPrivateHi(p.hi) << 8) | parseByteProduct(p.lo, "bmp_private_use.lo");
  }

  if (v.tag === "supplementary_plane1") {
    const p = requireProduct(v.value, "supplementary_plane1");
    return (1 << 16) | (parseByteProduct(p.mid, "supplementary_plane1.mid") << 8) | parseByteProduct(p.lo, "supplementary_plane1.lo");
  }

  if (v.tag === "supplementary_planes2_16") {
    const p = requireProduct(v.value, "supplementary_planes2_16");
    return (decodePlane2To16(p.plane) << 16) | (parseByteProduct(p.mid, "supplementary_planes2_16.mid") << 8) | parseByteProduct(p.lo, "supplementary_planes2_16.lo");
  }

  throw new Error(`Unsupported unicode tag: ${v.tag}`);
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
