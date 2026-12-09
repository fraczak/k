import { readFileSync } from "node:fs";
import { Value } from "../Value.mjs";
import { decodeFloat64Bits, encodeFloat64Bits, FLOAT64_PATTERN } from "../codecs/ieee.mjs";
import { decodeWire, encodeToWire } from "../codecs/runtime/prefix-codec.mjs";
import { mooreMinimize } from "../ktvm/schema.mjs";
import { encodePatternHeaderBits } from "./schema-analyze.mjs";
import { WIRE_PROVIDER_ABI, WIRE_PROVIDER_CALL } from "./wire-providers.mjs";
import { compileWithBundledToolchain } from "./wasm-toolchain.mjs";

// The equivalence argument applies to this definition and its closed contracts.
export const IEEE_MUL_HASH = "@BMicaFUgqZLmiuc655ANQXqQpQ9zdHV9ZEcCuEqZmb2Y";
export const IEEE_MUL_GUARD_REVISION = "exact-normal-powers-of-two-1";

function withFloat64(prefix) {
  return [...prefix, ...FLOAT64_PATTERN.map(([kind, edges]) => [
    kind, edges.map(([label, target]) => [label, target + prefix.length])
  ])];
}

export function ieeeMulPatterns() {
  return {
    input: withFloat64([["closed-product", [["x", 1], ["y", 1]]]]),
    output: withFloat64([
      ["closed-product", [["flags", 1], ["result", 3]]],
      ["closed-union", ["inexact", "invalid", "none", "overflow", "underflow"].map(label => [label, 2])],
      ["closed-product", []]
    ])
  };
}

const unit = Value.product({});
const kernelSource = () => readFileSync(new URL("./runtime/ieee-mul.h", import.meta.url), "utf8");
let wasmMultiply;

async function loadWasmMultiply() {
  const source = `${kernelSource()}\nuint64_t multiply(uint64_t x, uint64_t y) { return uvm_ieee_mul_exact_normal(x, y); }`;
  const wasm = await compileWithBundledToolchain(source, ["--no-entry", "--export=multiply"]);
  const { instance } = await WebAssembly.instantiate(wasm);
  return instance.exports.multiply;
}

function assertContiguousFloatWireOrder(plist, node) {
  const msb = { "1_exp11": 62, "2_fraction": 51 };
  const order = plist[node][1].flatMap(([field, child]) => field === "0_sign" ? [63] :
    plist[child][1].map(([label]) => msb[field] - Number(label)));
  if (order.length !== 64 || order.some((bit, index) => bit !== 63 - index)) {
    throw new Error("Expected contiguous MSB-to-LSB IEEE-754 wire bit order");
  }
}

/** Generate a native binding with its own guarded result buffer. */
export function generateUVMIeeeMulNativeC() {
  const patterns = ieeeMulPatterns();
  const input = mooreMinimize(patterns.input);
  const output = mooreMinimize(patterns.output);
  const inHeader = encodePatternHeaderBits(input.plist);
  const outHeader = encodePatternHeaderBits(output.plist);
  const outputTemplate = encodeToWire(Value.product({
    flags: Value.variant("none", unit), result: encodeFloat64Bits(0n)
  }), output.plist);
  assertContiguousFloatWireOrder(input.plist, input.plist[0][1][0][1]);
  assertContiguousFloatWireOrder(output.plist, output.plist[0][1][1][1]);
  const byteList = bytes => Array.from(bytes).join(", ");
  const c = readFileSync(new URL("./runtime/ieee-mul-native-runtime.h", import.meta.url), "utf8");
  return [
    '#include "ieee-mul-native.h"',
    kernelSource(),
    `static const UVMWireSlot contract = { ${[IEEE_MUL_HASH, input.key, output.key].map(value => JSON.stringify(value)).join(", ")} };`,
    `enum { input_header_bits = ${inHeader.bitLen}, result_start = ${outHeader.bitLen + 3} };`,
    `static const uint8_t input_header[] = { ${byteList(inHeader.bytes)} };`,
    `static const uint8_t output_template[] = { ${byteList(outputTemplate)} };`,
    c
  ].join("\n\n");
}

export async function createUVMIeeeMulWasmProvider() {
  wasmMultiply ??= loadWasmMultiply().catch(error => {
    wasmMultiply = undefined;
    throw error;
  });
  const multiply = await wasmMultiply;
  const { input, output } = ieeeMulPatterns();
  return {
    id: "k.uvm.ieee/binary64-mul",
    version: "1",
    guardRevision: IEEE_MUL_GUARD_REVISION,
    hash: IEEE_MUL_HASH,
    input, output,
    target: "wasm",
    abiVersion: WIRE_PROVIDER_ABI,
    callingConvention: WIRE_PROVIDER_CALL,
    invoke(wire) {
      const { x, y } = decodeWire(wire).value.product;
      const bits = BigInt.asUintN(64, multiply(decodeFloat64Bits(x), decodeFloat64Bits(y)));
      if (bits === 0n) return { status: "DECLINED" };
      const value = Value.product({ flags: Value.variant("none", unit), result: encodeFloat64Bits(bits) });
      return { status: "OK", wire: encodeToWire(value, output) };
    }
  };
}
