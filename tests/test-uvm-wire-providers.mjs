import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Value } from "../Value.mjs";
import { encodeToWire, decodeWire } from "../codecs/runtime/prefix-codec.mjs";
import { retypeObjectRelationForBackend, specializeObjectRelations } from "../kir.mjs";
import { compileLibrary, compileObject, loadLibrary } from "../object.mjs";
import { compileUVMWasm, generateUVMC, normalizeKObject } from "../uvm/index.mjs";
import { instantiateUVMWasm, UVMProviderError } from "../uvm/wasm.mjs";

const exec = promisify(execFile);
const runtime = fileURLToPath(new URL("../uvm/runtime/", import.meta.url));
const unit = Value.product({});
const tag = name => Value.variant(name, unit);
const unitPattern = [["closed-product", []]];
const selectedInput = [["closed-union", [["blue", 1], ["red", 1]]], unitPattern[0]];
const red = encodeToWire(tag("red"), selectedInput);
const blue = encodeToWire(tag("blue"), selectedInput);
const source = normalizeKObject("onlyRed = /red; < onlyRed |first, {} |second >");
const hash = source.relAlias.onlyRed;

function provider(manifest, slot, invoke, extras = {}) {
  return {
    ...slot, id: "fixture", version: "1", target: "wasm",
    abiVersion: manifest.abiVersion, callingConvention: manifest.callingConvention,
    invoke, ...extras
  };
}

function bytes(name, frame) {
  return `static const uint8_t ${name}[] = { ${Array.from(frame).join(", ")} };`;
}

async function testNative(generated, body) {
  const tmp = await mkdtemp(join(tmpdir(), "k-uvm-provider-"));
  try {
    const program = join(tmp, "program.c");
    const test = join(tmp, "test.c");
    const binary = join(tmp, "provider-test");
    await writeFile(program, generated.cSource);
    await writeFile(test, `#include "wire-provider.h"\n#include <assert.h>\n#include <string.h>\n${body}`);
    await exec(process.env.CLANG || process.env.CC || "clang", [
      "-std=c11", "-O1", "-I", runtime, program, test, "-o", binary
    ]);
    await exec(binary);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

async function testOutcomeAndSnapshots() {
  const options = { wireProviderHashes: [hash] };
  const artifact = await compileUVMWasm(source, selectedInput, options);
  const { providerManifest: manifest, wasmBytes, artifactCacheKey } = artifact;
  assert.equal(manifest.slots.length, 1);
  const slot = manifest.slots[0];
  const unitFrame = encodeToWire(unit, slot.output);
  const empty = await instantiateUVMWasm(wasmBytes);
  const first = empty.execute(red);
  const second = empty.execute(blue);
  assert.equal(decodeWire(first.wire).value.tag, "first");
  assert.equal(decodeWire(second.wire).value.tag, "second");
  assert.equal(first.stats.providerFallbacks, 1);
  let invocations = 0;
  const rows = [provider(manifest, slot, input => {
    invocations++;
    return decodeWire(input).value.tag === "red" ? { status: "OK", wire: unitFrame } : { status: "FAILED" };
  })];
  const bound = await instantiateUVMWasm(wasmBytes, { providers: rows });
  rows[0].invoke = () => { throw new Error("mutated row"); };
  rows.pop();
  const reopened = await instantiateUVMWasm(wasmBytes, { providers: rows });
  for (const [input, expected] of [[red, first], [blue, second]]) {
    for (const runner of [bound, empty, reopened]) {
      const result = runner.execute(input);
      assert.deepEqual(result.wire, expected.wire);
      assert.equal(result.stats.providerAccepted, Number(runner === bound));
      assert.equal(result.stats.providerFallbacks, Number(runner !== bound));
      assert.equal(result.stats.liveRcObjects, 0);
    }
  }
  const paddedRed = Buffer.concat([red, Buffer.of(1)]);
  assert.throws(() => bound.execute(paddedRed), TypeError);
  assert.deepEqual(bound.execute(paddedRed, { trusted: true }).wire, first.wire);
  assert.equal(invocations, 3);

  const same = await compileUVMWasm(source, selectedInput, { wireProviderHashes: [hash, hash] });
  assert.equal(same.artifactCacheKey, artifactCacheKey);
  assert.deepEqual(same.wasmBytes, wasmBytes);
  const other = await compileUVMWasm(source, selectedInput, { wireProviderHashes: [source.relAlias[source.main]] });
  assert.notEqual(other.artifactCacheKey, artifactCacheKey);
  assert.notEqual(other.providerManifest.slots[0].hash, hash);

  const decline = await instantiateUVMWasm(wasmBytes, {
    providers: [provider(manifest, slot, () => assert.fail("a guard miss called its implementation"), { guard: () => false })]
  });
  const missed = decline.execute(blue);
  assert.deepEqual(missed.wire, second.wire);
  assert.equal(missed.stats.providerFallbacks, 1);
  assert.equal(missed.stats.providerAccepted, 0);
  const ordered = await instantiateUVMWasm(wasmBytes, {
    providers: [
      provider(manifest, slot, () => ({ status: "DECLINED" })),
      provider(manifest, slot, () => ({ status: "OK", wire: unitFrame }))
    ]
  });
  assert.equal(ordered.execute(red).stats.providerAccepted, 1);
  assert.equal(ordered.execute(red).stats.providerFallbacks, 0);

  let faults = 0;
  const throws = await instantiateUVMWasm(wasmBytes, {
    providers: [provider(manifest, slot, () => {
      faults++;
      if (faults === 1) throw new Error("callback fault");
      if (faults === 2) return { status: "OK", wire: red };
      return { status: "FAILED" };
    })]
  });
  assert.throws(() => throws.execute(blue), error => error instanceof UVMProviderError && error.cause.message === "callback fault");
  assert.throws(() => throws.execute(blue), UVMProviderError);
  assert.deepEqual(throws.execute(blue).wire, second.wire);

  for (const mismatch of [
    { target: "native" }, { abiVersion: 2 }, { callingConvention: "other" },
    { input: unitPattern }, { output: selectedInput }, { capabilities: ["unavailable"] }
  ]) {
    const runner = await instantiateUVMWasm(wasmBytes, {
      providers: [provider(manifest, slot, () => assert.fail("wrong provider selected"), mismatch)]
    });
    assert.deepEqual(runner.execute(red).wire, first.wire);
  }
  await assert.rejects(instantiateUVMWasm(wasmBytes, {
    providers: [provider(manifest, slot, () => assert.fail(), { output: [["closed-product", [["bad", 4]]]] })]
  }), /output layout/);

  const generated = generateUVMC(source, selectedInput, options);
  assert.deepEqual(generated.providerManifest, manifest);
  await testNative(generated, `
    ${bytes("red", red)}
    ${bytes("padded_red", paddedRed)}
    ${bytes("blue", blue)}
    ${bytes("first", first.wire)}
    ${bytes("second", second.wire)}
    ${bytes("unit_frame", unitFrame)}

    typedef struct { int mode, calls; } Control;
    static int32_t callback(void *ctx, uint32_t slot, const uint8_t *in, uint32_t n,
        const uint8_t **out, uint32_t *size) {
      Control *state = ctx;
      state->calls++;
      assert(slot == 0 && n == sizeof(red));
      if (state->mode == 1) return UVM_PROVIDER_ERROR;
      if (state->mode == 2) {
        *out = red;
        *size = sizeof(red);
        return UVM_PROVIDER_OK;
      }
      if (state->mode == 3) return UVM_PROVIDER_DECLINED;
      if (memcmp(in, blue, n) == 0) return UVM_PROVIDER_FAILED;
      assert(memcmp(in, red, n) == 0);
      *out = unit_frame;
      *size = sizeof(unit_frame);
      return UVM_PROVIDER_OK;
    }
    static int run(UVMWireInstance *instance, const uint8_t *in, uint32_t n,
        const uint8_t *expected, uint32_t expected_size) {
      const uint8_t *out;
      uint32_t size;
      int status = uvm_wire_instance_run(instance, in, n, &out, &size);
      if (expected) assert(status == UVM_WIRE_OK && size == expected_size && memcmp(out, expected, size) == 0);
      else assert(status == UVM_WIRE_HOST_ERROR && out == NULL && size == 0u);
      return status;
    }
    int main(void) {
      uint32_t count;
      const UVMWireSlot *slots = uvm_wire_slots(&count);
      assert(count == 1 && strcmp(slots[0].hash, "${hash}") == 0);
      assert(strstr(uvm_provider_manifest(), slots[0].hash) != NULL);
      Control state = { 0, 0 };
      UVMWireProvider row = { slots[0], "fixture", "1", "native",
        UVM_WIRE_PROVIDER_ABI, UVM_WIRE_PROVIDER_CALL, NULL, 0, NULL, callback, &state };
      const char *error = NULL;
      UVMWireInstance *empty = uvm_wire_registry_instance_new(NULL, 0, NULL, 0, &error);
      UVMWireInstance *bound = uvm_wire_registry_instance_new(&row, 1, NULL, 0, &error);
      assert(empty && bound && !error);
      UVMWireProvider wrong[] = { row, row, row, row, row, row };
      const char *required[] = { "unavailable" };
      wrong[0].target = "wasm";
      wrong[1].abi_version = 2u;
      wrong[2].calling_convention = "other";
      wrong[3].contract.input_key = slots[0].output_key;
      wrong[4].contract.output_key = slots[0].input_key;
      wrong[5].capabilities = required;
      wrong[5].capability_count = 1u;
      UVMWireInstance *incompatible = uvm_wire_registry_instance_new(wrong, 6, NULL, 0, &error);
      assert(incompatible && !error);
      row.invoke = NULL;
      assert(!uvm_wire_registry_instance_new(&row, 1, NULL, 0, &error));
      assert(strcmp(error, "implementation callback") == 0);
      run(empty, red, sizeof(red), first, sizeof(first));
      run(incompatible, red, sizeof(red), first, sizeof(first));
      assert(state.calls == 0);
      assert(uvm_wire_instance_stats(incompatible).fallbacks == 1);
      run(bound, red, sizeof(red), first, sizeof(first));
      run(bound, blue, sizeof(blue), second, sizeof(second));
      assert(state.calls == 2);
      assert(uvm_wire_instance_stats(bound).accepted == 1);
      assert(uvm_wire_instance_stats(bound).fallbacks == 0);
      {
        const uint8_t *out = NULL;
        uint32_t size = 0u;
        assert(uvm_wire_instance_run(bound, padded_red, sizeof(padded_red), &out, &size) == UVM_WIRE_MALFORMED);
        assert(uvm_wire_instance_run_trusted(bound, padded_red, sizeof(padded_red), &out, &size) == UVM_WIRE_OK);
        assert(size == sizeof(first) && memcmp(out, first, size) == 0);
        assert(state.calls == 3);
      }
      state.mode = 1;
      run(bound, blue, sizeof(blue), NULL, 0);
      state.mode = 2;
      run(bound, blue, sizeof(blue), NULL, 0);
      state.mode = 3;
      run(bound, blue, sizeof(blue), second, sizeof(second));
      assert(uvm_wire_instance_stats(bound).fallbacks == 1);
      assert(uvm_wire_instance_stats(bound).accepted == 0);
      uvm_wire_instance_free(empty);
      uvm_wire_instance_free(bound);
      uvm_wire_instance_free(incompatible);
    }
  `);
}

async function testProvenance() {
  const local = normalizeKObject("pick = .x; { .a pick left, .b pick right }");
  const input = [
    ["closed-product", [["a", 1], ["b", 2]]],
    ["closed-product", [["extra", 3], ["x", 3]]],
    ["closed-product", [["x", 3], ["z", 3]]],
    unitPattern[0]
  ];
  const original = local.relAlias.pick;
  const specialized = specializeObjectRelations(local, null, input);
  assert.equal(specialized.relationOrigins["pick$1"], original);
  assert.equal(specialized.relationOrigins["pick$2"], original);
  const retyped = retypeObjectRelationForBackend(local, local.main, input, { includeRelationOrigins: true });
  assert.equal(retyped.kir.relationOrigins["pick$2"], original);

  const library = loadLibrary(compileLibrary("pick = .x;"));
  const imported = compileObject(`
    pickLeft = renamed;
    different = .extra;
    { .a pickLeft left, .b pick right, .a different other }
  `, { libraries: [library], useSpecs: ["pick", "pick:renamed"] });
  const options = { wireProviderHashes: [original] };
  const artifact = await compileUVMWasm(imported, input, options);
  const { providerManifest: manifest, wasmBytes } = artifact;
  assert.equal(manifest.slots.length, 2);
  assert.ok(manifest.slots.every(slot => slot.hash === original));
  const left = manifest.slots.find(slot => slot.input[0][1][0][0] === "extra");
  assert.ok(left);
  const a = Value.product({ extra: unit, x: unit });
  const b = Value.product({ x: unit, z: unit });
  const frame = encodeToWire(Value.product({ a, b }), input);
  const unitFrame = encodeToWire(unit, left.output);
  const empty = await instantiateUVMWasm(wasmBytes);
  const expected = empty.execute(frame);
  let selected = 0;
  const runner = await instantiateUVMWasm(wasmBytes, {
    providers: [provider(manifest, left, () => {
      selected++;
      return { status: "OK", wire: unitFrame };
    })]
  });
  const result = runner.execute(frame);
  assert.deepEqual(result.wire, expected.wire);
  assert.equal(selected, 1);
  assert.equal(result.stats.providerAccepted, 1);
  assert.equal(result.stats.providerFallbacks, 1);

  const root = await compileUVMWasm(imported, left.input, { ...options, relation: original });
  const rootRunner = await instantiateUVMWasm(root.wasmBytes, {
    providers: [provider(root.providerManifest, left, () => ({ status: "OK", wire: unitFrame }))]
  });
  const rootInput = encodeToWire(a, left.input);
  const rootResult = rootRunner.execute(rootInput);
  assert.equal(rootResult.stats.providerAccepted, 1);
  assert.deepEqual(rootResult.wire, unitFrame);

  const nativeCases = [
    [generateUVMC(imported, input, options), frame, expected.wire, 1],
    [generateUVMC(imported, left.input, { ...options, relation: original }), rootInput, unitFrame, 0]
  ];
  for (const [generated, inputWire, outputWire, fallbacks] of nativeCases) {
    await testNative(generated, `
      ${bytes("frame", inputWire)}
      ${bytes("expected", outputWire)}
      ${bytes("unit_frame", unitFrame)}
      static int32_t callback(void *ctx, uint32_t slot, const uint8_t *in, uint32_t n,
          const uint8_t **out, uint32_t *size) {
        (*(int *)ctx)++;
        (void)slot; (void)in; (void)n;
        *out = unit_frame;
        *size = sizeof(unit_frame);
        return UVM_PROVIDER_OK;
      }
      int main(void) {
        uint32_t count;
        const UVMWireSlot *slots = uvm_wire_slots(&count);
        const UVMWireSlot *left = NULL;
        for (uint32_t i = 0; i < count; i++) {
          assert(strcmp(slots[i].hash, "${original}") == 0);
          if (strstr(slots[i].input_key, "extra")) left = &slots[i];
        }
        assert(left);
        int selected = 0;
        UVMWireProvider row = { *left, "fixture", "1", "native",
          UVM_WIRE_PROVIDER_ABI, UVM_WIRE_PROVIDER_CALL, NULL, 0, NULL, callback, &selected };
        UVMWireInstance *instance = uvm_wire_registry_instance_new(&row, 1, NULL, 0, NULL);
        assert(instance);
        const uint8_t *out;
        uint32_t size;
        assert(uvm_wire_instance_run(instance, frame, sizeof(frame), &out, &size) == UVM_WIRE_OK);
        assert(size == sizeof(expected) && memcmp(out, expected, size) == 0);
        assert(selected == 1);
        assert(uvm_wire_instance_stats(instance).accepted == 1);
        assert(uvm_wire_instance_stats(instance).fallbacks == ${fallbacks});
        uvm_wire_instance_free(instance);
      }
    `);
  }
}

async function testPackedOutputAndChoiceAbort() {
  const echo = normalizeKObject("echo = (); echo");
  const fields = Array.from({ length: 57 }, (_, index) => `f${String(index).padStart(2, "0")}`);
  const pattern = [
    ["closed-product", fields.map(label => [label, 1])],
    ["closed-union", [["blue", 2], ["red", 2]]],
    unitPattern[0]
  ];
  const record = Value.product(Object.fromEntries(fields.map((label, index) =>
    [label, tag(index % 2 === 0 ? "red" : "blue")])));
  const frame = encodeToWire(record, pattern);
  const echoArtifact = await compileUVMWasm(echo, pattern, { wireProviderHashes: [echo.relAlias.echo] });
  const echoManifest = echoArtifact.providerManifest;
  const echoRunner = await instantiateUVMWasm(echoArtifact.wasmBytes, {
    providers: [provider(echoManifest, echoManifest.slots[0], wire => ({ status: "OK", wire }))]
  });
  const result = echoRunner.execute(frame);
  assert.deepEqual(result.wire, frame);
  assert.equal(result.stats.providerAccepted, 1);
  assert.equal(result.stats.liveRcObjects, 0);

  const choice = normalizeKObject("first = /red; second = {} |second; < first |first, second >");
  const choose = await compileUVMWasm(choice, selectedInput, {
    wireProviderHashes: [choice.relAlias.first, choice.relAlias.second]
  });
  const manifest = choose.providerManifest;
  const first = manifest.slots.find(slot => slot.hash === choice.relAlias.first);
  const second = manifest.slots.find(slot => slot.hash === choice.relAlias.second);
  assert.ok(first && second);
  let enteredSecond = 0;
  const chooser = await instantiateUVMWasm(choose.wasmBytes, {
    providers: [
      provider(manifest, first, () => { throw new Error("first arm fault"); }),
      provider(manifest, second, () => {
        enteredSecond++;
        return { status: "DECLINED" };
      })
    ]
  });
  assert.throws(() => chooser.execute(blue), error =>
    error instanceof UVMProviderError && error.cause.message === "first arm fault");
  assert.equal(enteredSecond, 0);

  const guarded = normalizeKObject(`
    observe = {};
    < { .a observe z, .b /red a } |first, .b /blue |second >
  `);
  const guardedInput = [
    ["closed-product", [["a", 2], ["b", 1]]],
    ...selectedInput.map(([kind, edges]) => [kind, edges.map(([label, target]) => [label, target + 1])])
  ];
  const guardedFrame = encodeToWire(Value.product({ a: unit, b: tag("blue") }), guardedInput);
  const guardedArtifact = await compileUVMWasm(guarded, guardedInput, {
    wireProviderHashes: [guarded.relAlias.observe]
  });
  const guardedManifest = guardedArtifact.providerManifest;
  const guardedEmpty = await instantiateUVMWasm(guardedArtifact.wasmBytes);
  assert.equal(decodeWire(guardedEmpty.execute(guardedFrame).wire).value.tag, "second");
  const guardedRunner = await instantiateUVMWasm(guardedArtifact.wasmBytes, {
    providers: [provider(guardedManifest, guardedManifest.slots[0], () => {
      throw new Error("provider before a later field mismatch");
    })]
  });
  assert.throws(() => guardedRunner.execute(guardedFrame), error =>
    error instanceof UVMProviderError && error.cause.message === "provider before a later field mismatch");
}

await testOutcomeAndSnapshots();
await testProvenance();
await testPackedOutputAndChoiceAbort();
console.log("OK: uVM native and Wasm wire providers");
