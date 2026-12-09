#!/usr/bin/env node

import { Value, isProduct, isVariant, withPattern, patternFromFilter, runCodecCLI } from "./runtime/codec-sdk.mjs";

export const doc = `
IEEE 754 64-bit float codec (wire-aligned MSB-first schema).

Parses decimal floats, Infinity, -Infinity, NaN to 64-bit IEEE products whose
canonical alphabetical field order on k-wire matches IEEE-754 binary64 bits
([0_sign (1) | 1_exp11 (00..10) | 2_fraction (00..51)], MSB-to-LSB).
`;

const FLOAT64_PATTERN = patternFromFilter(`
? {
  < {} "+", {} "-" > 0_sign,
  {
    < {} 0, {} 1 >=Bit 00,
    Bit 01, Bit 02, Bit 03, Bit 04, Bit 05, Bit 06, Bit 07, Bit 08, Bit 09, Bit 10
  } 1_exp11,
  {
    Bit 00, Bit 01, Bit 02, Bit 03, Bit 04, Bit 05, Bit 06, Bit 07, Bit 08, Bit 09,
    Bit 10, Bit 11, Bit 12, Bit 13, Bit 14, Bit 15, Bit 16, Bit 17, Bit 18, Bit 19,
    Bit 20, Bit 21, Bit 22, Bit 23, Bit 24, Bit 25, Bit 26, Bit 27, Bit 28, Bit 29,
    Bit 30, Bit 31, Bit 32, Bit 33, Bit 34, Bit 35, Bit 36, Bit 37, Bit 38, Bit 39,
    Bit 40, Bit 41, Bit 42, Bit 43, Bit 44, Bit 45, Bit 46, Bit 47, Bit 48, Bit 49,
    Bit 50, Bit 51
  } 2_fraction
}
`);

const UNIT = Value.product({});
const BIT0 = Value.variant("0", UNIT);
const BIT1 = Value.variant("1", UNIT);

function pad2(i) {
  return String(i).padStart(2, "0");
}

function bitValue(bit) {
  return bit === 0 ? BIT0 : BIT1;
}

function bitsProduct(width, value) {
  const big = BigInt(value);
  const product = {};
  for (let i = 0; i < width; i++) {
    const shift = BigInt(width - 1 - i);
    product[pad2(i)] = bitValue(Number((big >> shift) & 1n));
  }
  return Value.product(product);
}

const floatView = new DataView(new ArrayBuffer(8));

export function encodeNumberToValue(number) {
  floatView.setFloat64(0, number, false);
  return encodeFloat64Bits(floatView.getBigUint64(0, false));
}

export function encodeFloat64Bits(bits) {
  if (typeof bits !== "bigint" || bits < 0n || bits > 0xffffffffffffffffn) {
    throw new RangeError("Expected an unsigned 64-bit IEEE encoding");
  }
  const sign = Number((bits >> 63n) & 1n);
  const exponent = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & ((1n << 52n) - 1n);

  return Value.product({
    "0_sign": Value.variant(sign === 0 ? "+" : "-", UNIT),
    "1_exp11": bitsProduct(11, exponent),
    "2_fraction": bitsProduct(52, fraction)
  });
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

function parseBitsProduct(value, width, where) {
  const product = requireProduct(value, where);
  let n = 0n;
  for (let i = 0; i < width; i++) {
    const label = pad2(i);
    const entry = requireVariant(product[label], `${where}.${label}`);
    if (entry.tag !== "0" && entry.tag !== "1") {
      throw new Error(`${where}.${label}: expected tag 0 or 1`);
    }
    n = (n << 1n) | BigInt(entry.tag === "1" ? 1 : 0);
  }
  return n;
}

export function decodeFloat64Bits(value) {
  const product = requireProduct(value, "float64");
  const sign = requireVariant(product["0_sign"], "float64.0_sign");
  if (sign.tag !== "+" && sign.tag !== "-") {
    throw new Error(`float64.0_sign: expected + or -, got ${sign.tag}`);
  }
  const exponent = parseBitsProduct(product["1_exp11"], 11, "float64.1_exp11");
  const fraction = parseBitsProduct(product["2_fraction"], 52, "float64.2_fraction");

  return (BigInt(sign.tag === "-" ? 1 : 0) << 63n) | (exponent << 52n) | fraction;
}

export function decodeValueToNumber(value) {
  floatView.setBigUint64(0, decodeFloat64Bits(value), false);
  return floatView.getFloat64(0, false);
}

function parseFloatText(text) {
  const trimmed = text.trim();
  if (trimmed === "") {
    throw new Error("Expected a floating-point literal");
  }

  if (/^[+-]?nan$/i.test(trimmed)) return NaN;
  if (/^[+]?inf(inity)?$/i.test(trimmed)) return Infinity;
  if (/^[-](inf|infinity)$/i.test(trimmed)) return -Infinity;

  const n = Number(trimmed);
  if (Number.isNaN(n)) {
    throw new Error(`Invalid float literal ${JSON.stringify(trimmed)}`);
  }
  return n;
}

function printFloatText(n) {
  if (Number.isNaN(n)) return "NaN";
  if (n === Infinity) return "Infinity";
  if (n === -Infinity) return "-Infinity";
  if (Object.is(n, -0)) return "-0";
  return String(n);
}

export function parse(text) {
  const n = parseFloatText(text);
  const value = encodeNumberToValue(n);
  return withPattern(value, FLOAT64_PATTERN);
}

export function print(value) {
  return printFloatText(decodeValueToNumber(value));
}

runCodecCLI(import.meta.url, { parse, print, doc });

export {
  FLOAT64_PATTERN
};
