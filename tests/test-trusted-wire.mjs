import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import k from "../index.mjs";
import { Value } from "../Value.mjs";
import { compileObject, hydrateObject } from "../object.mjs";
import { decodeWire, encodeToWire } from "../codecs/runtime/prefix-codec.mjs";
import { compileUVMTarget, compileUVMExecutable } from "../uvm/index.mjs";
import { executeKTVMWire } from "../ktvm/index.mjs";
import { compileKIRToKTVM } from "../ktvm/lower-kir.mjs";
import { compileObjectToKTVMWasm, instantiateKTVMWasm } from "../ktvm/wasm/index.mjs";
import {
  compileObjectToKTVMExecutable,
  executeKTVMExecutable,
  isClangAvailable
} from "../ktvm/llvm/index.mjs";
import {
  compileWasmArtifactFromObject,
  instantiateWasmArtifact
} from "../backends/wasm/src/wasm.mjs";
import { compileObjectToExecutable } from "../backends/llvm/src/executable.mjs";
import {
  compilePolymorphicNative,
  loadPolymorphicNative
} from "../backends/polymorphic-native.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const node = process.execPath;
const hasClang = isClangAvailable();

const UNIT = Value.product({});
const BIT0 = Value.variant("0", UNIT);
const BIT1 = Value.variant("1", UNIT);

// Closed schemas used across engines:
// 1) `bit[]`: 1 payload bit (leaves nonzero pad bits when header+1 is not a multiple of 8)
const BIT_PLIST = [
  ["closed-union", [["0", 1], ["1", 1]]],
  ["closed-product", []]
];

// 2) `{ bit[] x, tri[] y }` where `tri[]` has 3 tags (2 bits; ordinal 3 = 0b11 is invalid!)
const PAIR_BIT_TRI_PLIST = [
  ["closed-product", [["x", 1], ["y", 2]]],
  ["closed-union", [["0", 3], ["1", 3]]],
  ["closed-union", [["a", 3], ["b", 3], ["c", 3]]],
  ["closed-product", []]
];

// 3) `{ bit[] x, list_tri[] ys }` (variable-width list of 3-tag variants)
const PAIR_BIT_LIST_TRI_PLIST = [
  ["closed-product", [["x", 1], ["ys", 2]]],
  ["closed-union", [["0", 5], ["1", 5]]],
  ["closed-union", [["cons", 3], ["nil", 5]]],
  ["closed-product", [["car", 4], ["cdr", 2]]],
  ["closed-union", [["a", 5], ["b", 5], ["c", 5]]],
  ["closed-product", []]
];

// 4) `list_bit[]` (variable-width list of bits; `[1, 0]` = `0 1 0 0 1` = 5 payload bits)
const LIST_BIT_PLIST = [
  ["closed-union", [["cons", 1], ["nil", 2]]],
  ["closed-product", [["car", 3], ["cdr", 0]]],
  ["closed-product", []],
  ["closed-union", [["0", 2], ["1", 2]]]
];

function setBitInBuffer(buf, bitIndex, bitValue) {
  const byteIdx = bitIndex >> 3;
  const mask = 1 << (7 - (bitIndex & 7));
  if (bitValue) buf[byteIdx] |= mask;
  else buf[byteIdx] &= ~mask;
}

function makeListTriValue(tags) {
  let cur = Value.variant("nil", UNIT);
  for (let i = tags.length - 1; i >= 0; i--) {
    cur = Value.variant("cons", Value.product({
      car: Value.variant(tags[i], UNIT),
      cdr: cur
    }));
  }
  return cur;
}

function makeListBitValue(bits) {
  let cur = Value.variant("nil", UNIT);
  for (let i = bits.length - 1; i >= 0; i--) {
    cur = Value.variant("cons", Value.product({
      car: bits[i] ? BIT1 : BIT0,
      cdr: cur
    }));
  }
  return cur;
}

function runCli(scriptOrExe, args, inputBuf) {
  return spawnSync(scriptOrExe, args, {
    cwd: root,
    input: inputBuf
  });
}

async function main() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "k-trusted-wire-"));
  try {
    // --- Build canonical valid and intentionally corrupted test frames ---
    const validBit1Wire = encodeToWire(BIT1, BIT_PLIST);
    // Flip the final LSB (guaranteed to be a trailing zero pad bit for 1-bit payload,
    // verify by checking safe decodeWire rejects it!).
    const badPadBit1Wire = Buffer.from(validBit1Wire);
    badPadBit1Wire[badPadBit1Wire.length - 1] ^= 0x01;
    assert.throws(() => decodeWire(badPadBit1Wire, { trusted: false }), /padding/i);

    // Fixed-width `{ x: 1, y: a }` where `.y` (2 choice bits right after 1-bit `.x`) is corrupted to ordinal 3 (`0b11`).
    const validPairVal = Value.product({ x: BIT1, y: Value.variant("a", UNIT) });
    const validPairWire = encodeToWire(validPairVal, PAIR_BIT_TRI_PLIST);
    const badPadPairWire = Buffer.from(validPairWire);
    badPadPairWire[badPadPairWire.length - 1] ^= 0x01;
    assert.throws(() => decodeWire(badPadPairWire, { trusted: false }), /padding/i);
    // Locate payload bit offset by decoding header via trusted decodeWire
    const lazyPair = decodeWire(validPairWire, { trusted: true }).value;
    // `encode(header)` length in bits: `validPairWire` has 3 payload bits (`x` = 1 bit, `y` = 2 bits).
    // Compute exact header bit length by encoding unit under same header? Simpler: `splitWireHeaderOnly`!
    const { splitWireHeaderOnly } = await import("../ktvm/wire.mjs");
    const pairHdrBits = splitWireHeaderOnly(validPairWire).headerBitLen;
    const badUninspectedPairWire = Buffer.from(validPairWire);
    // `.x` is at `pairHdrBits` (1 bit); `.y` ordinal is 2 bits at `pairHdrBits + 1` and `pairHdrBits + 2`.
    setBitInBuffer(badUninspectedPairWire, pairHdrBits + 1, 1);
    setBitInBuffer(badUninspectedPairWire, pairHdrBits + 2, 1); // ordinal 3 >= 3!
    assert.throws(() => decodeWire(badUninspectedPairWire, { trusted: false }), /Invalid choice 3/);

    // Variable-width `{ x: 1, ys: [a x 400] }` where element 250 has invalid `tri[]` ordinal 3 (`0b11`).
    const tags400 = new Array(400).fill("a");
    const validVarPairWire = encodeToWire(
      Value.product({ x: BIT1, ys: makeListTriValue(tags400) }),
      PAIR_BIT_LIST_TRI_PLIST
    );
    const varPairHdrBits = splitWireHeaderOnly(validVarPairWire).headerBitLen;
    const badVarPairWire = Buffer.from(validVarPairWire);
    // `.x` = 1 bit; each `cons(a, ...)` is 1 bit (`cons`=0) + 2 bits (`car`=00) = 3 bits!
    // Element 250's `car` starts at `varPairHdrBits + 1 + 250 * 3 + 1`.
    const elem250CarBit = varPairHdrBits + 1 + 250 * 3 + 1;
    setBitInBuffer(badVarPairWire, elem250CarBit, 1);
    setBitInBuffer(badVarPairWire, elem250CarBit + 1, 1); // ordinal 3 >= 3!
    assert.throws(() => decodeWire(badVarPairWire, { trusted: false }), /Invalid choice 3/);

    // Variable-width `list_bit[]` `[1, 0]` (5 payload bits -> guaranteed trailing pad bits) for whole-span duplication `{ () a, () b }`!
    const listBitVal = makeListBitValue([1, 0]);
    const validListBitWire = encodeToWire(listBitVal, LIST_BIT_PLIST);
    const badPadListBitWire = Buffer.from(validListBitWire);
    badPadListBitWire[badPadListBitWire.length - 1] ^= 0x01;
    assert.throws(() => decodeWire(badPadListBitWire, { trusted: false }), /padding/i);

    // Incompatible schema frame (`{ z: {} }`) and 0-byte EOF frame (upstream `P_1` failing with `⊥`).
    const wrongSchemaWire = encodeToWire(
      Value.product({ z: UNIT }),
      [["closed-product", [["z", 1]]], ["closed-product", []]]
    );
    const emptyEofWire = Buffer.alloc(0);

    // =========================================================================
    // 1. Codec `decodeWire` safe vs. trusted
    // =========================================================================
    {
      const projX = k.compile(".x");
      assert.throws(() => decodeWire(badUninspectedPairWire, { trusted: false }));
      const decFixed = decodeWire(badUninspectedPairWire, { trusted: true });
      assert.equal(projX(decFixed.value).tag, "1");

      assert.throws(() => decodeWire(badVarPairWire, { trusted: false }));
      const decVar = decodeWire(badVarPairWire, { trusted: true });
      assert.equal(projX(decVar.value).tag, "1");

      // Both modes reject 0-byte EOF
      assert.throws(() => decodeWire(emptyEofWire, { trusted: false }));
      assert.throws(() => decodeWire(emptyEofWire, { trusted: true }));
    }

    // =========================================================================
    // 2. UVM Wasm & Native: lazy `TAG_SPAN` sublinear ingress + bit-exact `dup`
    // =========================================================================
    const projVarSource = `
      bit[] = < {} 0, {} 1 >;
      tri[] = < {} a, {} b, {} c >;
      list[X] = < {} nil, { X car, L cdr } cons > = L;
      ?{ bit[] x, list[tri[]] ys } .x
    `;
    const projVarObj = compileObject(projVarSource);

    const dupListSource = `
      bit[] = < {} 0, {} 1 >;
      list[X] = < {} nil, { X car, L cdr } cons > = L;
      ?list[bit[]] { () a, () b }
    `;
    const dupListObj = compileObject(dupListSource);

    const polyProjSource = "?{ < {} 0, {} 1 > x, ... } .x";
    const polyProjObj = hydrateObject(compileObject(polyProjSource));
    const polyDupObj = hydrateObject(compileObject("{ () a, () b }"));

    const uvmTargets = hasClang ? ["wasm", "llvm"] : ["wasm"];
    for (const target of uvmTargets) {
      // 2a. Monomorphic variable-width projection: O(1) sublinear ingress in trusted mode
      const uvmProj = await compileUVMTarget(projVarObj, PAIR_BIT_LIST_TRI_PLIST, { target, clangOpt: "-O1" });
      try {
        const okSafe = await uvmProj.execute(validVarPairWire, { trusted: false });
        const okTrusted = await uvmProj.execute(validVarPairWire, { trusted: true });
        assert.equal(okSafe.status, "OK");
        assert.equal(okTrusted.status, "OK");
        assert.deepEqual(okTrusted.wire, okSafe.wire);
        // Zero heap/packed allocations and zero split scans on `.ys`!
        assert.equal(okTrusted.stats.heapAllocs, 0);
        assert.equal(okTrusted.stats.packedAllocs, 0);
        assert.equal(okTrusted.stats.splitHits, 0);

        // Safe rejects corrupted element 250 of discarded `.ys`; trusted succeeds without touching `.ys`!
        await assert.rejects(async () => uvmProj.execute(badVarPairWire, { trusted: false }), /Invalid or malformed k-wire/);
        const bypassed = await uvmProj.execute(badVarPairWire, { trusted: true });
        assert.equal(bypassed.status, "OK");
        assert.deepEqual(bypassed.wire, okSafe.wire);

        // Both modes reject 0-byte EOF and incompatible header!
        await assert.rejects(async () => uvmProj.execute(emptyEofWire, { trusted: false }));
        await assert.rejects(async () => uvmProj.execute(emptyEofWire, { trusted: true }));
        await assert.rejects(async () => uvmProj.execute(wrongSchemaWire, { trusted: false }));
        await assert.rejects(async () => uvmProj.execute(wrongSchemaWire, { trusted: true }));
        // Truncated variable-width frame passed to `--trusted` stays memory-safe without out-of-bounds reads
        const truncatedVarWire = validVarPairWire.subarray(0, Math.ceil((varPairHdrBits + 8) / 8));
        await assert.rejects(async () => uvmProj.execute(truncatedVarWire, { trusted: false }));
        const truncTrusted = await uvmProj.execute(truncatedVarWire, { trusted: true });
        assert.equal(truncTrusted.status, "OK");
      } finally {
        await uvmProj.close();
      }

      // 2b. Monomorphic variable-width whole-span duplication `{ () a, () b }`:
      // verifies `UVM_SPAN_LAZY_END` resolves exact bit boundary without splicing trailing pad bits!
      const uvmDup = await compileUVMTarget(dupListObj, LIST_BIT_PLIST, { target, clangOpt: "-O1" });
      try {
        const safeDup = await uvmDup.execute(validListBitWire, { trusted: false });
        const trustedDup = await uvmDup.execute(validListBitWire, { trusted: true });
        assert.equal(safeDup.status, "OK");
        assert.equal(trustedDup.status, "OK");
        assert.deepEqual(trustedDup.wire, safeDup.wire);

        await assert.rejects(async () => uvmDup.execute(badPadListBitWire, { trusted: false }));
        const trustedBadPad = await uvmDup.execute(badPadListBitWire, { trusted: true });
        assert.equal(trustedBadPad.status, "OK");
        assert.deepEqual(trustedBadPad.wire, safeDup.wire);
      } finally {
        await uvmDup.close();
      }

      // 2c. Polymorphic UVM adapter (`inputPattern = null`) on discarded variable-width field & whole-value `dup`
      const uvmPolyProj = await compileUVMTarget(polyProjObj, null, { target, clangOpt: "-O1" });
      try {
        await assert.rejects(async () => uvmPolyProj.execute(badVarPairWire, { trusted: false }));
        const res = await uvmPolyProj.execute(badVarPairWire, { trusted: true });
        assert.equal(res.status, "OK");
        assert.equal(decodeWire(res.wire, { eager: true }).value.tag, "1");

        await assert.rejects(async () => uvmPolyProj.execute(wrongSchemaWire, { trusted: false }));
        await assert.rejects(async () => uvmPolyProj.execute(wrongSchemaWire, { trusted: true }));
        await assert.rejects(async () => uvmPolyProj.execute(emptyEofWire, { trusted: true }));
      } finally {
        await uvmPolyProj.close();
      }

      const uvmPolyDup = await compileUVMTarget(polyDupObj, null, { target, clangOpt: "-O1" });
      try {
        const safeRes = await uvmPolyDup.execute(validListBitWire, { trusted: false });
        const trustedRes = await uvmPolyDup.execute(badPadListBitWire, { trusted: true });
        assert.equal(safeRes.status, "OK");
        assert.equal(trustedRes.status, "OK");
        assert.deepEqual(trustedRes.wire, safeRes.wire);
      } finally {
        await uvmPolyDup.close();
      }
    }

    // =========================================================================
    // 3. kTVM (JS, Wasm monomorphic + polymorphic, and Native LLVM)
    // =========================================================================
    {
      const idBitObj = compileObject("?< {} 0, {} 1 > ()");
      const ktvmIdBit = compileKIRToKTVM(idBitObj, idBitObj.main, BIT_PLIST);
      const ktvmDupList = compileKIRToKTVM(dupListObj, dupListObj.main, LIST_BIT_PLIST);

      // 3a. JS reference kTVM
      assert.throws(() => executeKTVMWire(ktvmIdBit.module, badPadBit1Wire, { entry: ktvmIdBit.entry, trusted: false }));
      const jsFixed = executeKTVMWire(ktvmIdBit.module, badPadBit1Wire, { entry: ktvmIdBit.entry, trusted: true });
      assert.equal(jsFixed.status, "OK");
      assert.deepEqual(Buffer.from(jsFixed.wire), validBit1Wire);

      const jsDupSafe = executeKTVMWire(ktvmDupList.module, validListBitWire, { entry: ktvmDupList.entry, trusted: false });
      assert.throws(() => executeKTVMWire(ktvmDupList.module, badPadListBitWire, { entry: ktvmDupList.entry, trusted: false }));
      const jsDupTrusted = executeKTVMWire(ktvmDupList.module, badPadListBitWire, { entry: ktvmDupList.entry, trusted: true });
      assert.deepEqual(Buffer.from(jsDupTrusted.wire), Buffer.from(jsDupSafe.wire));

      assert.throws(() => executeKTVMWire(ktvmIdBit.module, wrongSchemaWire, { entry: ktvmIdBit.entry, trusted: true }));
      assert.throws(() => executeKTVMWire(ktvmIdBit.module, emptyEofWire, { entry: ktvmIdBit.entry, trusted: true }));

      // 3b. kTVM Wasm (monomorphic fixed-width, monomorphic variable-width `dup`, and polymorphic projection)
      const wasmIdArt = await compileObjectToKTVMWasm(idBitObj, idBitObj.main, BIT_PLIST);
      const wasmIdRunner = await instantiateKTVMWasm(wasmIdArt);
      assert.throws(() => wasmIdRunner.executeWire(badPadBit1Wire, { trusted: false }));
      assert.deepEqual(wasmIdRunner.executeWire(badPadBit1Wire, { trusted: true }).wire, validBit1Wire);
      assert.throws(() => wasmIdRunner.executeWire(wrongSchemaWire, { trusted: true }));
      assert.throws(() => wasmIdRunner.executeWire(emptyEofWire, { trusted: true }));

      const wasmDupArt = await compileObjectToKTVMWasm(dupListObj, dupListObj.main, LIST_BIT_PLIST);
      const wasmDupRunner = await instantiateKTVMWasm(wasmDupArt);
      const wasmDupSafe = wasmDupRunner.executeWire(validListBitWire, { trusted: false });
      assert.throws(() => wasmDupRunner.executeWire(badPadListBitWire, { trusted: false }));
      const wasmDupTrusted = wasmDupRunner.executeWire(badPadListBitWire, { trusted: true });
      assert.deepEqual(wasmDupTrusted.wire, wasmDupSafe.wire);

      const wasmPolyProjArt = await compileObjectToKTVMWasm(polyProjObj, polyProjObj.main, null);
      const wasmPolyProjRunner = await instantiateKTVMWasm(wasmPolyProjArt);
      assert.throws(() => wasmPolyProjRunner.executeWire(badVarPairWire, { trusted: false }));
      const polyTrusted = wasmPolyProjRunner.executeWire(badVarPairWire, { trusted: true });
      assert.equal(polyTrusted.status, "OK");
      assert.equal(decodeWire(polyTrusted.wire, { eager: true }).value.tag, "1");

      // 3c. kTVM Native LLVM
      if (hasClang) {
        const ktvmIdExe = path.join(scratch, "ktvm_id_bit");
        compileObjectToKTVMExecutable(idBitObj, idBitObj.main, BIT_PLIST, ktvmIdExe, { clangOpt: "-O1" });
        assert.equal(executeKTVMExecutable(ktvmIdExe, badPadBit1Wire, { trusted: false }).status, "ERROR");
        const natTrusted = executeKTVMExecutable(ktvmIdExe, badPadBit1Wire, { trusted: true });
        assert.equal(natTrusted.status, "OK");
        assert.deepEqual(natTrusted.wire, validBit1Wire);
        assert.equal(executeKTVMExecutable(ktvmIdExe, wrongSchemaWire, { trusted: true }).status, "ERROR");
        assert.equal(executeKTVMExecutable(ktvmIdExe, emptyEofWire, { trusted: true }).status, "ERROR");

        const ktvmDupExe = path.join(scratch, "ktvm_dup_list");
        compileObjectToKTVMExecutable(dupListObj, dupListObj.main, LIST_BIT_PLIST, ktvmDupExe, { clangOpt: "-O1" });
        const natDupSafe = executeKTVMExecutable(ktvmDupExe, validListBitWire, { trusted: false });
        assert.equal(executeKTVMExecutable(ktvmDupExe, badPadListBitWire, { trusted: false }).status, "ERROR");
        const natDupTrusted = executeKTVMExecutable(ktvmDupExe, badPadListBitWire, { trusted: true });
        assert.equal(natDupTrusted.status, "OK");
        assert.deepEqual(natDupTrusted.wire, natDupSafe.wire);
      }
    }

    // =========================================================================
    // 4. kVM Wasm & Native + CLI tools (`k.mjs`, `kvm.mjs`, `k-wasm`, `k-wasm-run`, `k-llvm`, `k-native-run`)
    // =========================================================================
    {
      // 4a. kVM Wasm (`wireIdentity` + general projection + polymorphic)
      const idBitObj = hydrateObject(compileObject("?< {} 0, {} 1 > ()"));
      const kvmIdWasm = await compileWasmArtifactFromObject(idBitObj, { inputEnvelopePattern: BIT_PLIST });
      const kvmIdRunner = await instantiateWasmArtifact(kvmIdWasm);
      assert.throws(() => kvmIdRunner.execute(badPadBit1Wire, { trusted: false }));
      assert.deepEqual(kvmIdRunner.execute(badPadBit1Wire, { trusted: true }), validBit1Wire);

      const projFixedObj = hydrateObject(compileObject("?{ < {} 0, {} 1 > x, < {} a, {} b, {} c > y } .x"));
      const kvmProjWasm = await compileWasmArtifactFromObject(projFixedObj, {
        inputEnvelopePattern: PAIR_BIT_TRI_PLIST
      });
      const kvmProjRunner = await instantiateWasmArtifact(kvmProjWasm);
      assert.throws(() => kvmProjRunner.execute(badPadBit1Wire, { trusted: true })); // wrong schema still rejected!
      const kvmWasmPath = path.join(scratch, "kvm_id.wasm");
      fs.writeFileSync(kvmWasmPath, kvmIdWasm);

      // `k-wasm-run.mjs` safe vs `--trusted`
      assert.notEqual(runCli(node, ["backends/wasm/bin/k-wasm-run.mjs", kvmWasmPath], badPadBit1Wire).status, 0);
      const kwRunOk = runCli(node, ["backends/wasm/bin/k-wasm-run.mjs", "--trusted", kvmWasmPath], badPadBit1Wire);
      assert.equal(kwRunOk.status, 0, kwRunOk.stderr?.toString("utf8"));
      assert.deepEqual(kwRunOk.stdout, validBit1Wire);

      // `k-wasm.mjs` safe vs `--trusted` (materializes pointer tree into Wasm arena, skipping pad check in trusted mode)
      assert.notEqual(runCli(node, ["backends/wasm/bin/k-wasm.mjs", ".x"], badPadPairWire).status, 0);
      const kwOk = runCli(node, ["backends/wasm/bin/k-wasm.mjs", "--trusted", ".x"], badPadPairWire);
      assert.equal(kwOk.status, 0, kwOk.stderr?.toString("utf8"));
      assert.equal(decodeWire(kwOk.stdout, { eager: true }).value.tag, "1");

      // `k.mjs` across `--engine=js-interpreter`, `--engine=uvm-wasm` (and `--engine=uvm-native` if clang)
      const kEngines = hasClang ? ["js-interpreter", "uvm-wasm", "uvm-native"] : ["js-interpreter", "uvm-wasm"];
      for (const eng of kEngines) {
        const badRes = runCli(node, ["k.mjs", `--engine=${eng}`, ".x"], badVarPairWire);
        assert.notEqual(badRes.status, 0, `Expected k.mjs (${eng}) safe mode to reject badVarPairWire`);

        const goodRes = runCli(node, ["k.mjs", `--engine=${eng}`, "--trusted", ".x"], badVarPairWire);
        assert.equal(goodRes.status, 0, goodRes.stderr?.toString("utf8"));
        assert.equal(decodeWire(goodRes.stdout, { eager: true }).value.tag, "1");

        const eofRes = runCli(node, ["k.mjs", `--engine=${eng}`, "--trusted", ".x"], emptyEofWire);
        assert.notEqual(eofRes.status, 0, `Expected k.mjs (${eng}) --trusted to reject 0-byte EOF`);
      }

      // `kvm.mjs` safe vs `--trusted`
      assert.notEqual(runCli(node, ["kvm.mjs", ".x"], badVarPairWire).status, 0);
      const kvmCliOk = runCli(node, ["kvm.mjs", "--trusted", ".x"], badVarPairWire);
      assert.equal(kvmCliOk.status, 0, kvmCliOk.stderr?.toString("utf8"));
      assert.equal(decodeWire(kvmCliOk.stdout, { eager: true }).value.tag, "1");

      // `k-print.mjs`, `show.mjs`, and `codec-sdk.mjs` (`--print` vs `--print --trusted`)
      assert.notEqual(runCli(node, ["codecs/k-print.mjs"], badPadBit1Wire).status, 0);
      const kpOk = runCli(node, ["codecs/k-print.mjs", "--trusted"], badPadBit1Wire);
      assert.equal(kpOk.status, 0, kpOk.stderr?.toString("utf8"));
      assert.equal(kpOk.stdout.toString("utf8").trim(), '"1"');

      assert.notEqual(runCli(node, ["codecs/show.mjs"], badPadBit1Wire).status, 0);
      const ksOk = runCli(node, ["codecs/show.mjs", "--trusted"], badPadBit1Wire);
      assert.equal(ksOk.status, 0, ksOk.stderr?.toString("utf8"));
      assert.deepEqual(ksOk.stdout, badPadBit1Wire);

      const validUnitWire = runCli(node, ["codecs/unit.mjs", "--parse"], Buffer.alloc(0)).stdout;
      const badPadUnitWire = Buffer.from(validUnitWire);
      badPadUnitWire[badPadUnitWire.length - 1] ^= 0x01;
      assert.notEqual(runCli(node, ["codecs/unit.mjs", "--print"], badPadUnitWire).status, 0);
      assert.notEqual(runCli(node, ["codecs/unit.mjs", "--parse", "--trusted"], Buffer.alloc(0)).status, 0);
      const kuOk = runCli(node, ["codecs/unit.mjs", "--print", "--trusted"], badPadUnitWire);
      assert.equal(kuOk.status, 0, kuOk.stderr?.toString("utf8"));
      assert.equal(kuOk.stdout.toString("utf8").trim(), "{}");

      // Native standalone drivers & polymorphic native (`uvm`, `ktvm`, `kvm`) when clang is available
      if (hasClang) {
        // Standalone UVM `stdio.c` binary (`--trusted`)
        const uvmStdioExe = path.join(scratch, "uvm_stdio_proj");
        await compileUVMExecutable(projVarObj, PAIR_BIT_LIST_TRI_PLIST, uvmStdioExe, { clangOpt: "-O1" });
        assert.notEqual(runCli(uvmStdioExe, [], badVarPairWire).status, 0);
        const uvmStdioOk = runCli(uvmStdioExe, ["--trusted"], badVarPairWire);
        assert.equal(uvmStdioOk.status, 0, uvmStdioOk.stderr?.toString("utf8"));
        assert.equal(decodeWire(uvmStdioOk.stdout, { eager: true }).value.tag, "1");

        // Standalone kVM LLVM binary (`--trusted`) & `k-llvm.mjs --trusted`
        const kvmNatExe = path.join(scratch, "kvm_nat_id");
        compileObjectToExecutable(idBitObj, kvmNatExe, { inputPattern: BIT_PLIST, clangOpt: "-O1" });
        assert.notEqual(runCli(kvmNatExe, [], badPadBit1Wire).status, 0);
        const kvmNatOk = runCli(kvmNatExe, ["--trusted"], badPadBit1Wire);
        assert.equal(kvmNatOk.status, 0, kvmNatOk.stderr?.toString("utf8"));
        assert.deepEqual(kvmNatOk.stdout, validBit1Wire);

        assert.notEqual(runCli(node, ["backends/llvm/bin/k-llvm.mjs", "--no-cache", "()"], badPadBit1Wire).status, 0);
        const kllvmOk = runCli(node, ["backends/llvm/bin/k-llvm.mjs", "--no-cache", "--trusted", "()"], badPadBit1Wire);
        assert.equal(kllvmOk.status, 0, kllvmOk.stderr?.toString("utf8"));
        assert.deepEqual(kllvmOk.stdout, validBit1Wire);

        // Polymorphic native (`compilePolymorphicNative` + `k-native-run --trusted`) across all 3 engines!
        for (const polyEngine of ["uvm", "ktvm", "kvm"]) {
          const polyExe = path.join(scratch, `poly_${polyEngine}`);
          await compilePolymorphicNative(polyEngine, polyProjObj, polyProjObj.main, polyExe);
          const runner = await loadPolymorphicNative(polyExe);
          await assert.rejects(() => runner.execute(badVarPairWire, { trusted: false }));
          const okApi = await runner.execute(badVarPairWire, { trusted: true });
          assert.equal(okApi.status, "OK");
          assert.equal(decodeWire(okApi.wire, { eager: true }).value.tag, "1");

          assert.notEqual(runCli(node, ["backends/bin/k-native-run.mjs", polyExe], badVarPairWire).status, 0);
          const okCli = runCli(node, ["backends/bin/k-native-run.mjs", "--trusted", polyExe], badVarPairWire);
          assert.equal(okCli.status, 0, okCli.stderr?.toString("utf8"));
          assert.equal(decodeWire(okCli.stdout, { eager: true }).value.tag, "1");
        }
      }
    }

    console.log("Trusted vs. safe k-wire ingress tests passed.");
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
