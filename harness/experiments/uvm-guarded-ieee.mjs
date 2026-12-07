import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { appendCustomSection } from "../../backends/wasm/src/custom-section.mjs";
import { decodeFloat64Bits, encodeFloat64Bits } from "../../codecs/ieee.mjs";
import { decodeWire, encodeToWire } from "../../codecs/runtime/prefix-codec.mjs";
import { createState, evaluateInput } from "../../repl.mjs";
import { Value } from "../../Value.mjs";
import { createUVMIeeeMulWasmProvider, generateUVMIeeeMulNativeC, ieeeMulPatterns, IEEE_MUL_HASH } from "../../uvm/ieee-mul-provider.mjs";
import { generateUVMC } from "../../uvm/index.mjs";
import { instantiateUVMWasm, UVM_WASM_LINKER_FLAGS, UVM_WASM_PROVIDER_FLAGS } from "../../uvm/wasm.mjs";
import { compileWithBundledToolchain } from "../../uvm/wasm-toolchain.mjs";
import { WIRE_PROVIDER_SECTION } from "../../uvm/wire-providers.mjs";

const one = 0x3ff0000000000000n;
const two = 0x4000000000000000n;
const minNormal = 1n << 52n;
const maxPower = 2046n << 52n;
const infinity = 2047n << 52n;
const vectors = [
  ["negative", 0xc000000000000000n, 0x4010000000000000n, true],
  ["min normal", minNormal, one, true],
  ["max normal power", maxPower, one, true],
  ["wide exponent sum", 1723n << 52n, 1323n << 52n, true],
  ["negative zero", 1n << 63n, two, false],
  ["infinity times zero", infinity, 0n, false],
  ["signed NaN payload", 0xfff8000000000001n, two, false],
  ["underflow", minNormal, 0x3fe0000000000000n, false],
  ["overflow", infinity - 1n, two, false],
  ["rounding tie", one + 1n, 0x3ff8000000000000n, false]
];

const BATCHES = 5;
const REPEATS = 8;
const exec = promisify(execFile);
const repository = fileURLToPath(new URL("../../", import.meta.url));
const runtime = join(repository, "uvm/runtime");
const { input, output } = ieeeMulPatterns();

async function oracle() {
  const state = createState({ engine: "js" });
  for (const file of ["core.k", "lib/ieee.k", "Examples/ieee-arithmetics.k"]) {
    await evaluateInput(`:load ${join(repository, file)}`, state);
  }
  const hash = state.relAliases.mul;
  assert.equal(hash, IEEE_MUL_HASH);
  assert.notEqual(hash, state.relAliases.mul_float64);
  state.relAliases.renamed_mul = hash;
  const source = { format: "k-object", codes: state.codes, rels: state.rels, relAlias: state.relAliases, main: "renamed_mul" };
  const cases = [];
  for (let i = 0; i < vectors.length; i++) {
    const [label, x, y, hit] = vectors[i];
    const value = Value.product({ x: encodeFloat64Bits(x), y: encodeFloat64Bits(y) });
    state.value = value;
    await evaluateInput(i % 2 ? "mul" : "renamed_mul", state);
    const bundle = state.value;
    const bits = decodeFloat64Bits(bundle.product.result);
    if (hit) {
      const expected = ((x ^ y) & (1n << 63n)) | (((x >> 52n & 2047n) + (y >> 52n & 2047n) - 1023n) << 52n);
      assert.equal(bits, expected, label);
      assert.equal(bundle.product.flags.tag, "none", label);
    }
    cases.push({ label, hit, wire: encodeToWire(value, input), expected: encodeToWire(bundle, output),
      result: `0x${bits.toString(16).padStart(16, "0")}`, flags: bundle.product.flags.tag });
  }
  return { source, cases, projectionHash: state.relAliases.mul_float64 };
}

async function runWasm(generated, cases, projectionHash) {
  const provider = await createUVMIeeeMulWasmProvider();
  for (const sample of cases) {
    const direct = provider.invoke(sample.wire);
    assert.equal(direct.status, sample.hit ? "OK" : "DECLINED", sample.label);
    if (sample.hit) assert.deepEqual(direct.wire, sample.expected, sample.label);
  }
  const bytes = await compileWithBundledToolchain(generated.cSource,
    [...UVM_WASM_LINKER_FLAGS, ...UVM_WASM_PROVIDER_FLAGS]);
  const module = await WebAssembly.compile(appendCustomSection(bytes, WIRE_PROVIDER_SECTION,
    JSON.stringify(generated.providerManifest)));
  const runner = providers => instantiateUVMWasm(module, { providers });
  const [bound, reference, otherHash] = await Promise.all([
    runner([provider]), runner([]), runner([{ ...provider, hash: projectionHash, invoke: () => assert.fail("wrong relation") }])
  ]);
  for (const sample of cases) {
    for (const vm of [bound, reference, otherHash]) {
      const result = vm.execute(sample.wire);
      const hit = Number(vm === bound && sample.hit);
      assert.equal(result.status, "OK", sample.label);
      assert.equal(result.stats.providerAccepted, hit, sample.label);
      assert.equal(result.stats.providerFallbacks, 1 - hit, sample.label);
      assert.deepEqual(result.wire, sample.expected, sample.label);
      const value = decodeWire(result.wire).value.product;
      assert.equal(value.flags.tag, sample.flags, sample.label);
    }
  }
  const admitted = cases.filter(sample => sample.hit);
  const results = [bound, reference].map(vm => Array.from({ length: BATCHES }, () => {
    const start = performance.now();
    for (let i = 0; i < REPEATS; i++) for (const sample of admitted) vm.execute(sample.wire);
    return ((performance.now() - start) * 1000) / (REPEATS * admitted.length);
  }));
  await Promise.all([bound.close(), reference.close(), otherHash.close()]);
  return { providerUs: results[0], fallbackUs: results[1] };
}

async function runNative(directory, generated, cases, projectionHash) {
  const program = join(directory, "program.c");
  const provider = join(directory, "multiply.c");
  const test = join(directory, "test.c");
  const binary = join(directory, "mul-benchmark");
  const casesSource = cases.flatMap(({ wire, expected }, index) =>
    [["in", wire], ["out", expected]].map(([kind, bytes]) =>
      `static const uint8_t ${kind}_${index}[] = { ${Array.from(bytes).join(",")} };`)).join("\n");
  const rows = cases.map(({ hit }, i) => `  { in_${i}, out_${i}, sizeof(in_${i}), sizeof(out_${i}), ${Number(hit)} }`);
  await Promise.all([
    writeFile(program, generated.cSource), writeFile(provider, generateUVMIeeeMulNativeC()),
    writeFile(test, `#define _POSIX_C_SOURCE 200809L
#include "ieee-mul-native.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
${casesSource}
static const struct {
  const uint8_t *input, *output;
  uint32_t in_size, out_size;
  uint32_t hit;
} cases[] = {
${rows.join(",\n")}
};

static void validate(UVMWireInstance *vm, int bound) {
  for (unsigned i = 0; i < sizeof(cases) / sizeof(cases[0]); i++) {
    const uint8_t *out;
    uint32_t size;
    assert(uvm_wire_instance_run(vm, cases[i].input, cases[i].in_size, &out, &size) == UVM_WIRE_OK);
    assert(size == cases[i].out_size && memcmp(out, cases[i].output, size) == 0);
    UVMWireProviderStats stats = uvm_wire_instance_stats(vm);
    const uint32_t hit = bound && cases[i].hit;
    assert(stats.accepted == hit && stats.fallbacks == 1u - hit);
  }
}

static double now(void) {
  struct timespec t;
  assert(clock_gettime(CLOCK_MONOTONIC, &t) == 0);
  return (double)t.tv_sec * 1e6 + (double)t.tv_nsec / 1000.0;
}

static void benchmark(UVMWireInstance *vm) {
  for (unsigned batch = 0; batch < ${BATCHES}u; batch++) {
    unsigned calls = 0;
    const double start = now();
    for (unsigned rep = 0; rep < ${REPEATS}u; rep++) {
      for (unsigned i = 0; i < sizeof(cases) / sizeof(cases[0]); i++) {
        if (!cases[i].hit) continue;
        const uint8_t *out;
        uint32_t size;
        assert(uvm_wire_instance_run(vm, cases[i].input, cases[i].in_size, &out, &size) == UVM_WIRE_OK);
        calls++;
      }
    }
    printf("%s%.5f", batch ? "," : "", (now() - start) / calls);
  }
}

int main(void) {
  UVMIeeeMulNative *provider = uvm_ieee_mul_native_new();
  assert(provider);
  const UVMWireProvider *row = uvm_ieee_mul_native_binding(provider);
  UVMWireProvider wrong = *row;
  wrong.contract.hash = "${projectionHash}";
  UVMWireInstance *bound = uvm_wire_registry_instance_new(row, 1, NULL, 0, NULL);
  UVMWireInstance *empty = uvm_wire_registry_instance_new(NULL, 0, NULL, 0, NULL);
  UVMWireInstance *other = uvm_wire_registry_instance_new(&wrong, 1, NULL, 0, NULL);
  assert(bound && empty && other);
  validate(bound, 1);
  validate(empty, 0);
  validate(other, 0);
  printf("{\\\"providerUs\\\":["); benchmark(bound);
  printf("],\\\"fallbackUs\\\":["); benchmark(empty); puts("]}");
  uvm_wire_instance_free(other);
  uvm_wire_instance_free(empty);
  uvm_wire_instance_free(bound);
  uvm_ieee_mul_native_free(provider);
}
`)
  ]);
  await exec(process.env.CC || "clang", ["-std=c11", "-O2", "-I", runtime, program, provider, test, "-o", binary]);
  return JSON.parse((await exec(binary, [])).stdout);
}

const { source, cases, projectionHash } = await oracle();
const generated = generateUVMC(source, input, { wireProviderHashes: [IEEE_MUL_HASH] });
assert.equal(generated.providerManifest.slots.length, 1);
assert.equal(generated.providerManifest.slots[0].hash, IEEE_MUL_HASH);
const directory = await mkdtemp(join(tmpdir(), "k-uvm-multiply-"));
try {
  const native = await runNative(directory, generated, cases, projectionHash);
  const wasm = await runWasm(generated, cases, projectionHash);
  console.log(JSON.stringify({ target: process.arch, node: process.version, batches: BATCHES, repetitions: REPEATS,
    cases: cases.map(({ label, hit, result, flags }) => ({ label, hit, result, flags })), native, wasm }, null, 2));
} finally {
  await rm(directory, { recursive: true, force: true });
}
