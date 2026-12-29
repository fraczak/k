#!/usr/bin/env node

/**
 * Comprehensive Verification Suite for UVM (`tests/test-uvm.mjs`).
 *
 * Covers both `wasm` and `llvm` targets across:
 *   1. 64-bit `UVal` boundaries (`TAG_IMM` at 0/1/55/56/57 bits, `TAG_SPAN`,
 *      `TAGGED_TUPLE` match/demux & standalone match, `TAG_PACKED` headroom/sharing)
 *   2. Exact Perceus RC leak checks (`liveRcObjects === 0` on OK, FAILED, and `spec` rollbacks)
 *   3. Malformed `k-wire` rejection & non-canonical equivalent header acceptance
 *   4. Deep non-tail recursion (`append`-based `reverse` at N = 10,000 on both Wasm and LLVM!)
 *   5. Shared `conformance/` fixtures, `Examples/poly.k`, `lib/integer.k`, `lib/djson.k`,
 *      and standalone `stdio` executable exit codes.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { Value } from "../Value.mjs";
import k from "../index.mjs";
import { parseValue } from "../valueIO.mjs";
import { compileLibrary, loadLibrary, compileObjectBuffer, decodeObject } from "../object.mjs";
import { relationPatternPropertyList } from "../kir.mjs";
import { encodeToWire, decodeWire, readBitsAt } from "../codecs/runtime/prefix-codec.mjs";
import { compileObjectToKTVM } from "../ktvm/lower-kir.mjs";
import { optimizeKTVM } from "../ktvm/optimize/index.mjs";
import { parseModule, compileSchemaExprToPlist, splitWireHeaderOnly } from "../ktvm/index.mjs";
import { encodeHeaderBitsForPlist } from "../ktvm/wasm/lower-wasm.mjs";
import { useSpecsFor } from "./helpers/cli.mjs";
import { createPolySuite } from "../harness/suites/poly.mjs";
import { makeWorkloads } from "../harness/experiments/workloads.mjs";
import { analyzeSchemas, compileUVMTarget, compileUVMExecutable, compileUVMWasm, compileMonoModuleToUVMC, planProcs } from "../uvm/index.mjs";
import { instantiateUVMWasm, UVM_WASM_LINKER_FLAGS } from "../uvm/wasm.mjs";
import { compileWithBundledToolchain } from "../uvm/wasm-toolchain.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const UNIT = Value.product({});

function assertSameKValue(actualWire, expectedVal, msg) {
  const decoded = decodeWire(actualWire).value;
  assert.deepEqual(
    JSON.parse(JSON.stringify(decoded.toJSON())),
    JSON.parse(JSON.stringify(expectedVal.toJSON())),
    msg
  );
}

function makeFixedTupleSourceAndVal(nBits) {
  const fieldsSchema = [];
  const valObj = {};
  const swapBody = [];
  for (let i = 0; i < nBits; i++) {
    const lbl = `f${String(i).padStart(2, "0")}`;
    fieldsSchema.push(`< {} 0, {} 1 > ${lbl}`);
    valObj[lbl] = Value.variant(i % 2 === 0 ? "1" : "0", UNIT);
    const srcLbl = `f${String((i + 1) % nBits).padStart(2, "0")}`;
    swapBody.push(`.${srcLbl} ${lbl}`);
  }
  const patSrc = `{ ${fieldsSchema.join(", ")} }`;
  const prog = `${nBits === 0 ? "()" : `?${patSrc} { ${swapBody.join(", ")} } ?${patSrc}`}\n`;
  const mod = parseModule(`ktvm 0.1 mono; schema $b = union { 0: unit, 1: unit }; schema $p = ${
    nBits === 0
      ? "unit"
      : `product { ${Array.from({ length: nBits }, (_, i) => `f${String(i).padStart(2, "0")}: $b`).join(", ")} }`
  };`);
  const plist = compileSchemaExprToPlist(mod.schemas[1].expr, mod.schemas);

  const expObj = {};
  for (let i = 0; i < nBits; i++) {
    const lbl = `f${String(i).padStart(2, "0")}`;
    expObj[lbl] = Value.variant((i + 1) % nBits % 2 === 0 ? "1" : "0", UNIT);
  }
  return { prog, plist, inputVal: Value.product(valObj), expectedVal: Value.product(expObj) };
}

async function testImmediateBoundaries() {
  console.log("  [1/6] Testing UVal TAG_IMM boundaries (0, 1, 55, 56, 57 bits)...");
  for (const target of ["wasm", "llvm"]) {
    for (const nBits of [0, 1, 55, 56, 57]) {
      const { prog, plist, inputVal, expectedVal } = makeFixedTupleSourceAndVal(nBits);
      const runner = await compileUVMTarget(prog, plist, { target });
      try {
        if (target === "wasm" && nBits === 0) {
          assert.equal(runner.exports.uvm_prepare(0x10000000), 0, "oversized input must be rejected before allocation");
        }
        const res = await runner.execute(encodeToWire(inputVal, plist));
        assert.equal(res.status, "OK", `${target} ${nBits}b status`);
        assert.equal(res.stats.liveRcObjects, 0, `${target} ${nBits}b RC leak`);
        if (nBits <= 56) {
          assert.equal(res.stats.heapAllocs, 0, `${target} ${nBits}b should stay unboxed TAG_IMM (0 heapAllocs)`);
        } else {
          assert.ok(res.stats.heapAllocs >= 1, `${target} 57b should allocate a STRUCT tuple`);
        }
        assertSameKValue(res.wire, expectedVal, `${target} ${nBits}b value`);
      } finally {
        await runner.close();
      }
    }
  }
}

async function testPerceusRcAndTaggedTuples() {
  console.log("  [2/6] Testing Perceus RC cleanup on partial failure, spec rollbacks & TAGGED_TUPLE sharing...");
  const mod = parseModule(`ktvm 0.1 mono;
    schema $bits = union { 0: $bits, 1: $bits, _: unit };
    schema $list = union { cons: product { car: $bits, cdr: $list }, nil: unit };`);
  const bitsPlist = compileSchemaExprToPlist(mod.schemas[0].expr, mod.schemas);
  const listPlist = compileSchemaExprToPlist(mod.schemas[1].expr, mod.schemas);

  const makeBits = (len) => {
    let v = Value.variant("_", UNIT);
    for (let i = 0; i < len; i++) v = Value.variant(i & 1 ? "1" : "0", v);
    return v;
  };
  const tailList = Value.variant("cons", Value.product({
    car: makeBits(90),
    cdr: Value.variant("nil", UNIT)
  }));
  const bigList = Value.variant("cons", Value.product({
    car: makeBits(80), // > 56 wire bits -> TAG_PACKED!
    cdr: tailList
  }));

  // Program that allocates deep heap tuples + shared wrapped variants in failing branches,
  // tests standalone `/cons` match (without immediate demux) on both rc==1 and rc>1,
  // and exercises multi-branch speculative rollback!
  const prog = `
    B[] = < {} _, B 0, B 1 > = B;
    L[] = < {} nil, { B[] car, L cdr } cons > = L;
    build_junk = ?L[] /cons { { .car |0 car, .cdr cdr } |cons x, { .car |1 car, .cdr cdr } |cons y } .x /cons .cdr;
    main = ?L[] <
      -- Branch 0: allocates heap structures, then fails late dynamically!
      { build_junk kept, /cons .cdr /cons .cdr /cons never_matches } .kept,
      -- Branch 1: wraps large packed bits (> 56b) multiple times, builds cons, then fails dynamically!
      { { /cons .car |0 |1 |0 car, {} |nil cdr } |cons p, /cons .cdr /nil fail_here } .p,
      -- Branch 2: shares fused variant-tuple (rc > 1) across standalone /cons match!
      /cons { .car |1 car, .cdr cdr } |cons { () u1, () u2 } { .u1 /cons p1, .u2 /cons p2 } .p1 |cons
    > ?L[];
    main
  `;

  // Also test total failure (all branches fail dynamically -> status === "FAILED" & liveRcObjects === 0)
  const failProg = `
    B[] = < {} _, B 0, B 1 > = B;
    L[] = < {} nil, { B[] car, L cdr } cons > = L;
    ?L[] <
      { { () x, () y } .x junk, /cons .cdr /nil dead } .junk,
      /nil |nil
    > ?L[]
  `;

  for (const target of ["wasm", "llvm"]) {
    const runner = await compileUVMTarget(prog, listPlist, { target });
    try {
      const res = await runner.execute(encodeToWire(bigList, listPlist));
      assert.equal(res.status, "OK", `${target} spec rollback OK`);
      assert.equal(res.stats.liveRcObjects, 0, `${target} spec rollback liveRcObjects === 0`);
      const expected = Value.variant("cons", Value.product({
        car: Value.variant("1", makeBits(80)),
        cdr: tailList
      }));
      assertSameKValue(res.wire, expected, `${target} spec rollback output`);
    } finally {
      await runner.close();
    }

    const failRunner = await compileUVMTarget(failProg, listPlist, { target });
    try {
      const res = await failRunner.execute(encodeToWire(bigList, listPlist));
      assert.equal(res.status, "FAILED", `${target} total failure status`);
      assert.equal(res.stats.liveRcObjects, 0, `${target} total failure liveRcObjects === 0`);
    } finally {
      await failRunner.close();
    }
  }
  void bitsPlist;
}

async function testMalformedWireAndHeaderEquivalence() {
  console.log("  [3/6] Testing malformed k-wire rejection & non-canonical header bisimulation...");
  const mod = parseModule(`ktvm 0.1 mono;
    schema $t = union { a: unit, b: unit, c: unit };
    schema $p = product { kept: $t, ignored: $t };`);
  const plist = compileSchemaExprToPlist(mod.schemas[1].expr, mod.schemas);
  const prog = `?{ < {} a, {} b, {} c > kept, < {} a, {} b, {} c > ignored } .kept\n`;

  const validInput = Value.product({
    kept: Value.variant("a", UNIT),
    ignored: Value.variant("b", UNIT)
  });
  const validWire = encodeToWire(validInput, plist);

  // Build an unminimized / duplicated-state closed property-list graph that is bisimilar to `plist`!
  const nonCanonicalPlist = [
    ["closed-product", [["ignored", 2], ["kept", 1]]],
    ["closed-union", [["a", 3], ["b", 4], ["c", 3]]],
    ["closed-union", [["a", 4], ["b", 3], ["c", 4]]],
    ["closed-product", []],
    ["closed-product", []]
  ];
  const { headerBitLen: canonHdrBitLen } = splitWireHeaderOnly(validWire);
  const nonCanonHdr = encodeHeaderBitsForPlist(nonCanonicalPlist);
  const payloadBits = 4; // 2-bit `ignored` + 2-bit `kept`
  const totalNonCanonBits = nonCanonHdr.bitLen + payloadBits;
  const nonCanonWire = Buffer.alloc((totalNonCanonBits + 7) >> 3);
  const setBit = (buf, bitIdx, v) => {
    if (v) buf[bitIdx >> 3] |= (0x80 >>> (bitIdx & 7));
  };
  for (let i = 0; i < nonCanonHdr.bitLen; i++) {
    setBit(nonCanonWire, i, readBitsAt(nonCanonHdr.bytes, i, 1));
  }
  for (let i = 0; i < payloadBits; i++) {
    setBit(nonCanonWire, nonCanonHdr.bitLen + i, readBitsAt(validWire, canonHdrBitLen + i, 1));
  }
  assert.notDeepEqual(nonCanonWire, validWire, "non-canonical header wire should have distinct header bytes");
  assertSameKValue(nonCanonWire, validInput, "JS decodeWire accepts nonCanonWire");

  for (const target of ["wasm", "llvm"]) {
    const runner = await compileUVMTarget(prog, plist, { target });
    try {
      // 1. Non-canonical bisimilar header succeeds!
      const okRes = await runner.execute(nonCanonWire);
      assert.equal(okRes.status, "OK", `${target} non-canonical bisimilar header`);
      assertSameKValue(okRes.wire, Value.variant("a", UNIT), `${target} non-canonical result`);

      const otherSchema = [
        ["closed-product", [["changed", 1], ["ignored", 1]]],
        ["closed-union", [["a", 2], ["b", 2], ["c", 2]]],
        ["closed-product", []]
      ];
      const otherWire = encodeToWire(Value.product({
        changed: validInput.product.kept, ignored: validInput.product.ignored
      }), otherSchema);
      await assert.rejects(async () => runner.execute(otherWire), TypeError,
        `${target} incompatible header with the same payload width`);

      // 2. Empty buffer -> TypeError
      await assert.rejects(async () => runner.execute(Buffer.alloc(0)), TypeError, `${target} empty buffer`);

      // 3. Truncated buffer -> TypeError
      await assert.rejects(
        async () => runner.execute(validWire.subarray(0, validWire.length - 1)),
        TypeError,
        `${target} truncated wire`
      );

      // 4. Non-zero trailing padding bit -> TypeError
      const badPad = Buffer.from(validWire);
      badPad[badPad.length - 1] |= 1;
      await assert.rejects(async () => runner.execute(badPad), TypeError, `${target} non-zero pad bit`);

      // 5. Invalid choice ordinal `0b11` (= 3 >= 3 arms!) inside IGNORED field -> TypeError!
      // Lexicographically, `ignored` is field 0 (first 2 payload bits) and `kept` is field 1!
      const badIgnored = Buffer.from(validWire);
      const ignBit = canonHdrBitLen; // `ignored` field's 2-bit ordinal
      badIgnored[ignBit >> 3] |= (0x80 >>> (ignBit & 7));
      badIgnored[(ignBit + 1) >> 3] |= (0x80 >>> ((ignBit + 1) & 7));
      await assert.rejects(
        async () => runner.execute(badIgnored),
        TypeError,
        `${target} invalid ordinal in ignored field`
      );
    } finally {
      await runner.close();
    }
  }
}

async function testDeepNonTailAppend10k() {
  console.log("  [4/6] Testing non-tail append-based reverse at N = 10,000 on BOTH Wasm & LLVM...");
  const appendProgram = `
    append = ?{ X x, L list } <
      { .list /nil _if, { .x car, {}|nil cdr } |cons then } .then,
      { .list/cons.car car, { .x x, .list/cons.cdr ?L list } append cdr } |cons,
      { .x car, {}|nil cdr } |cons
    > ?L;
    reverse = ?L < { /cons.car x, /cons.cdr ?L reverse list } append, () >;
    reverse
  `;
  const mod = parseModule(`ktvm 0.1 mono;
    schema $e = union { a: unit, b: unit };
    schema $list = union { cons: product { car: $e, cdr: $list }, nil: unit };`);
  const listPlist = compileSchemaExprToPlist(mod.schemas[1].expr, mod.schemas);

  const N = 10000;
  let inList = Value.variant("nil", UNIT);
  const tags = [];
  for (let i = 0; i < N; i++) {
    const t = (i * 7 + 3) % 2 === 0 ? "a" : "b";
    tags.push(t);
  }
  for (let i = N - 1; i >= 0; i--) {
    inList = Value.variant("cons", Value.product({ car: Value.variant(tags[i], UNIT), cdr: inList }));
  }
  let expList = Value.variant("nil", UNIT);
  for (let i = 0; i < N; i++) {
    expList = Value.variant("cons", Value.product({ car: Value.variant(tags[i], UNIT), cdr: expList }));
  }

  const inWire = encodeToWire(inList, listPlist);
  const expWire = encodeToWire(expList, listPlist);

  for (const target of ["wasm", "llvm"]) {
    const runner = await compileUVMTarget(appendProgram, listPlist, { target });
    try {
      assert.equal(runner.compiledStats.modes.SELF_TMC, 1, "append should compile as SELF_TMC");
      assert.equal(runner.compiledStats.modes.CONT_STACK, 1, "reverse should compile as CONT_STACK");
      const t0 = performance.now();
      const res = await runner.execute(inWire);
      const elapsed = (performance.now() - t0).toFixed(1);
      assert.equal(res.status, "OK", `${target} append-reverse N=10000 status`);
      assert.equal(res.stats.liveRcObjects, 0, `${target} append-reverse N=10000 liveRcObjects === 0`);
      assert.ok(res.stats.heapReuses > 40000000, `${target} Perceus LIFO slot reuse active (${res.stats.heapReuses})`);
      assert.deepEqual(res.wire, expWire, `${target} append-reverse N=10000 exact wire match`);
      console.log(`    -> ${target} N=10,000 non-tail append-reverse completed in ${elapsed} ms (reuses=${res.stats.heapReuses})`);
    } finally {
      await runner.close();
    }
  }
}

async function testConformanceAndSuites() {
  console.log("  [5/6] Testing shared conformance/ fixtures, poly suite, integer & djson workloads...");
  const confDir = path.join(rootDir, "conformance");
  const dirs = fs.readdirSync(confDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(confDir, d.name, "case.json")))
    .map((d) => path.join(confDir, d.name))
    .sort();

  for (const dir of dirs) {
    const spec = JSON.parse(fs.readFileSync(path.join(dir, "case.json"), "utf8"));
    const program = fs.readFileSync(path.join(dir, spec.program || "program.k"), "utf8");
    const input = parseValue(fs.readFileSync(path.join(dir, spec.input || "input.kv"), "utf8"));
    const expected = parseValue(fs.readFileSync(path.join(dir, spec.expected || "expected.kv"), "utf8"));
    const inWire = encodeToWire(input);
    const inPlist = decodeWire(inWire).pattern;

    for (const target of ["wasm", "llvm"]) {
      const runner = await compileUVMTarget(program, inPlist, { target });
      try {
        const res = await runner.execute(inWire);
        assert.equal(res.status, "OK", `conformance/${path.basename(dir)}/${target}`);
        assert.equal(res.stats.liveRcObjects, 0);
        assertSameKValue(res.wire, expected, `conformance/${path.basename(dir)}/${target}`);
      } finally {
        await runner.close();
      }
    }
  }

  const poly = await createPolySuite({ listLength: 100 });
  try {
    for (const tc of poly.cases) {
      for (const target of ["wasm", "llvm"]) {
        const runner = await compileUVMTarget(tc.object, tc.inputPattern, {
          target,
          relation: tc.relHash || tc.relName
        });
        try {
          const res = await runner.execute(tc.inputWire);
          assert.equal(res.status, "OK", `poly/${tc.op}/${target}`);
          assert.equal(res.stats.liveRcObjects, 0, `poly/${tc.op}/${target} RC`);
          assertSameKValue(res.wire, tc.expectedVal, `poly/${tc.op}/${target}`);
        } finally {
          await runner.close();
        }
      }
    }
  } finally {
    await poly.close();
  }

  for (const w of makeWorkloads()) {
    for (const target of ["wasm", "llvm"]) {
      const runner = await compileUVMTarget(w.lib, w.schema, { relation: w.entry, target });
      try {
        for (const c of w.cases) {
          const res = await runner.execute(encodeToWire(c.input, w.schema));
          assert.equal(res.status, "OK", `workload/${w.name}/${c.size}/${target}`);
          assert.equal(res.stats.liveRcObjects, 0);
          assertSameKValue(res.wire, c.expected, `workload/${w.name}/${c.size}/${target}`);
        }
        if (w.failure) {
          const fres = await runner.execute(encodeToWire(w.failure, w.schema));
          assert.equal(fres.status, "FAILED", `workload/${w.name}/failure/${target}`);
          assert.equal(fres.stats.liveRcObjects, 0);
        }
      } finally {
        await runner.close();
      }
    }
  }
}

async function testWireLabelOrder() {
  const bmp = "\uE000";
  const astral = "😀";
  const inputSchema = [
    ["closed-union", [[bmp, 1], [astral, 1]]],
    ["closed-product", []]
  ];
  const program = `?< {} "${bmp}", {} "${astral}" > ()`;
  for (const target of ["wasm", "llvm"]) {
    const runner = await compileUVMTarget(program, inputSchema, { target });
    try {
      for (const tag of [bmp, astral]) {
        const wire = encodeToWire(Value.variant(tag, UNIT), inputSchema);
        const result = await runner.execute(wire);
        assert.equal(result.status, "OK", `${target} UTF-8 label order`);
        assert.deepEqual(result.wire, wire, `${target} UTF-8 tag ${JSON.stringify(tag)}`);
      }
    } finally {
      await runner.close();
    }
  }

  const bitNodes = [["closed-union", [["f", 2], ["t", 2]]], ["closed-product", []]];
  const namedInputs = [[bmp, 1], [astral, 1]];
  const plainInputs = [["x", 1], ["y", 1]];
  const f = Value.variant("f", UNIT);
  const t = Value.variant("t", UNIT);
  const zeros = Value.variant("0", Value.variant("_", UNIT));
  const ones = Value.variant("1", Value.variant("1", Value.variant("_", UNIT)));
  const fixed = `B[]=<{} f, {} t>; P[]={B[] "${bmp}", B[] "${astral}"};`;
  const variable = `B[]=<{} _, B 0, B 1>=B; U[]=<{B[] "${bmp}", B[] "${astral}"} item, {} empty>;`;
  const payload = Value.product({ [bmp]: zeros, [astral]: ones });
  const variantSchema = [
    ["closed-union", [["empty", 1], ["item", 2]]],
    ["closed-product", []],
    ["closed-product", [[bmp, 3], [astral, 3]]],
    ["closed-union", [["0", 3], ["1", 3], ["_", 1]]]
  ];
  const cases = [
    [`${fixed} ?{B[] x, B[] y} {.x "${bmp}", .y "${astral}"}`,
      [["closed-product", plainInputs], ...bitNodes], Value.product({ x: f, y: t }),
      Value.product({ [bmp]: f, [astral]: t })],
    [`${fixed} ?P[] ."${bmp}"`,
      [["closed-product", namedInputs], ...bitNodes], Value.product({ [bmp]: f, [astral]: t }), f],
    [`${variable} ?{B[] x, B[] y} {.x "${bmp}", .y "${astral}"} |item ?U[]`,
      [["closed-product", plainInputs], ["closed-union", [["0", 1], ["1", 1], ["_", 2]]], ["closed-product", []]],
      Value.product({ x: zeros, y: ones }), Value.variant("item", payload)],
    [`${variable} ?U[] /item ."${bmp}"`, variantSchema, Value.variant("item", payload), zeros]
  ];
  for (const target of ["wasm", "llvm"]) {
    for (const [source, schema, input, expected] of cases) {
      const runner = await compileUVMTarget(source, schema, { target, fuse: false, tables: false });
      try {
        const result = await runner.execute(encodeToWire(input, schema));
        assert.equal(result.status, "OK", `${target} product label order`);
        assertSameKValue(result.wire, expected, `${target} product label order`);
        assert.equal(result.stats.liveRcObjects, 0);
      } finally {
        await runner.close();
      }
    }
  }
}

async function testBarrierReadiness() {
  const multiple = parseModule(`
    ktvm 0.1 mono entry @guarded;
    schema $bit = union { a: unit, b: unit };
    schema $input = product { first: $bit, second: $bit, value: unit };
    proc @guarded(%in: $input) -> (%out: unit) {
      chan %first : $bit;
      chan %second : $bit;
      chan %value : unit;
      chan %guard1 : unit;
      chan %guard2 : unit;
      barrier %ready;
      demux %in : $input -> (first: %first, second: %second, value: %value);
      match /a %first -> %guard1;
      drain %guard1 : unit -> %ready;
      gate %ready, %value -> %out;
      match /a %second -> %guard2;
      drain %guard2 : unit -> %ready;
    }
  `);
  for (const optimize of [false, true]) {
    const plan = planProcs(multiple, analyzeSchemas(multiple), { optimize });
    const body = plan.procs.find(p => p.name === "@guarded").body;
    const forward = body.findIndex(s => s.op === "splice" && s.dst === "%out");
    assert.ok(forward > 0);
    assert.equal(body.slice(0, forward).filter(s => s.op === "drain").length, 2);
  }

  const nested = parseModule(`
    ktvm 0.1 mono entry @guarded;
    schema $bit = union { a: unit, b: unit };
    proc @guarded(%in: $bit) -> (%out: unit) {
      barrier %ready;
      switch (%in) {
        case (/a): {
          chan %u : unit;
          chan %value : unit;
          match /a %in -> %u;
          drain %u : unit -> %ready;
          const_unit -> %value;
          gate %ready, %value -> %out;
        }
        default: {
          chan %u : unit;
          match /b %in -> %u;
          gate %ready, %u -> %out;
        }
      }
    }
  `);
  const { cSource } = compileMonoModuleToUVMC(nested);
  const wasm = await compileWithBundledToolchain(cSource, UVM_WASM_LINKER_FLAGS, "-O0");
  const runner = await instantiateUVMWasm(wasm);
  const schema = [["closed-union", [["a", 1], ["b", 1]]], ["closed-product", []]];
  for (const tag of ["a", "b"]) {
    const result = await runner.execute(encodeToWire(Value.variant(tag, UNIT), schema));
    assert.equal(result.status, "OK", `enclosing barrier in arm /${tag}`);
    assertSameKValue(result.wire, UNIT, `enclosing barrier in arm /${tag}`);
  }
  await runner.close();
}

async function testExhaustiveOrderedChoice() {
  console.log("  Checking every input of a finite schema against the K evaluator...");
  const inputSchema = [
    ["closed-product", [["x", 1], ["y", 1]]],
    ["closed-union", [["f", 2], ["t", 2]]],
    ["closed-product", []]
  ];
  const outputSchema = [
    ["closed-union", [["left", 1], ["other", 1], ["right", 1]]],
    ["closed-product", []]
  ];
  const program = `
    B[] = < {} f, {} t >;
    ?{ B[] x, B[] y } <
      { .x /t |left result, .y /f gate } .result,
      .x /t |right,
      .y /t |other
    > ?< {} left, {} other, {} right >
  `;
  const reference = k.compile(program);
  const cases = [];
  for (const x of ["f", "t"]) {
    for (const y of ["f", "t"]) {
      const input = Value.product({ x: Value.variant(x, UNIT), y: Value.variant(y, UNIT) });
      const wire = encodeToWire(input, inputSchema);
      const result = reference(decodeWire(wire).value);
      cases.push({ wire, result, label: `${x},${y}` });
    }
  }
  assert.deepEqual(cases.map(({ result }) => result?.tag), [undefined, "other", "left", "right"]);

  for (const target of ["wasm", "llvm"]) {
    const runner = await compileUVMTarget(program, inputSchema, { target });
    try {
      for (const { wire, result, label } of cases) {
        const actual = await runner.execute(wire);
        assert.equal(actual.status, result ? "OK" : "FAILED", `${target} ${label}`);
        if (result) {
          assert.deepEqual(actual.wire, encodeToWire(result, outputSchema), `${target} ${label} wire`);
        }
        assert.equal(actual.stats.liveRcObjects, 0, `${target} ${label} live references`);
      }
    } finally {
      await runner.close();
    }
  }
}

async function testScopedChannelSchemas() {
  const modulePrefix = `
    ktvm 0.1 mono entry @main;
    schema $bits = union { more: $bits, stop: unit };
    schema $input = union { data: $bits, other: unit };
  `;
  const dataBody = `{
    chan %payload : $bits;
    match /data %in -> %payload;
    wrap |data %payload -> %out;
  }`;
  const otherBody = `{
    chan %payload : unit;
    match /other %in -> %payload;
    wrap |other %payload -> %out;
  }`;
  const schema = [
    ["closed-union", [["data", 1], ["other", 2]]],
    ["closed-union", [["more", 1], ["stop", 2]]],
    ["closed-product", []]
  ];
  let payload = Value.variant("stop", UNIT);
  for (let i = 0; i < 80; i++) payload = Value.variant("more", payload);
  const inputs = [Value.variant("data", payload), Value.variant("other", UNIT)];
  const cases = [
    `switch (%in) { case (/data): ${dataBody} default: ${otherBody} }`,
    `spec (%in) -> (%out) { branch 0: ${dataBody} branch 1: ${otherBody} }`
  ];
  for (const stmt of cases) {
    const mod = parseModule(`${modulePrefix} proc @main(%in: $input) -> (%out: $input) { ${stmt} }`);
    const { cSource } = compileMonoModuleToUVMC(mod);
    const wasm = await compileWithBundledToolchain(cSource, UVM_WASM_LINKER_FLAGS, "-O0");
    const runner = await instantiateUVMWasm(wasm);
    try {
      for (const input of inputs) {
        const result = await runner.execute(encodeToWire(input, schema));
        assert.equal(result.status, "OK", `${stmt.split(" ")[0]} arm ${input.tag}`);
        assertSameKValue(result.wire, input, `lexically scoped payload ${input.tag}`);
        assert.equal(result.stats.liveRcObjects, 0);
      }
    } finally {
      await runner.close();
    }
  }
}

async function testMixedTmcAndNonTailSelfRecursion() {
  console.log("  [5b/6] Testing CONT_STACK fallback when earlier arms are TMC- or TAIL-eligible...");
  const hasStaleSelfAnnotation = (stmts) => {
    for (const s of stmts || []) {
      if (s._elidedByTmc || s._selfMode) return true;
      if (s.op === "switch") {
        for (const a of s.arms) if (hasStaleSelfAnnotation(a.body)) return true;
        if (s.defaultBody && hasStaleSelfAnnotation(s.defaultBody)) return true;
      } else if (s.op === "spec") {
        for (const b of s.branches) if (hasStaleSelfAnnotation(b.body)) return true;
      }
    }
    return false;
  };

  // Case 1: TMC-eligible `a` arm followed by non-tail two-call `b` arm -> must be CONT_STACK with no stale annotations.
  const mixedTmcSource = [
    "bits[] = < {} _, B 0, B 1 > = B;",
    "t[] = < { bits[] car, T cdr } a, { T l, T r } b, {} nil > = T;",
    "f = ?t[] < { /a .car car, /a .cdr f cdr } |a, { /b .r f l, /b .l f r } |b, /nil |nil > ?t[];",
    "f"
  ].join("\n");
  const mixedSchemaMod = parseModule(`
    ktvm 0.1 mono;
    schema $bits = union { _: unit, 0: $bits, 1: $bits };
    schema $t = union {
      a: product { car: $bits, cdr: $t },
      b: product { l: $t, r: $t },
      nil: unit
    };
  `);
  const tPlist = compileSchemaExprToPlist(mixedSchemaMod.schemas[1].expr, mixedSchemaMod.schemas);
  const kObj = decodeObject(compileObjectBuffer(mixedTmcSource));
  const lowered = compileObjectToKTVM(kObj, kObj.main || "__main__", tPlist);
  const optimized = optimizeKTVM(lowered.module, { fuse: false }).module;
  const plan = planProcs(optimized, analyzeSchemas(optimized));
  const contProcs = plan.procs.filter((p) => p.mode === "CONT_STACK");
  assert.ok(contProcs.length >= 1, "mixed TMC + non-tail recursion must classify as CONT_STACK");
  for (const p of contProcs) {
    assert.equal(
      hasStaleSelfAnnotation(p.body),
      false,
      `CONT_STACK proc ${p.name} must not retain tentative _elidedByTmc or _selfMode annotations`
    );
  }

  const nilVal = Value.variant("nil", UNIT);
  const b0 = Value.variant("0", Value.variant("_", UNIT));
  const b1 = Value.variant("1", Value.variant("_", UNIT));
  const bEmpty = Value.variant("_", UNIT);
  const sampleInputs = [
    Value.variant("a", Value.product({
      car: bEmpty,
      cdr: Value.variant("a", Value.product({ car: b0, cdr: nilVal }))
    })),
    Value.variant("b", Value.product({
      l: Value.variant("a", Value.product({ car: b1, cdr: nilVal })),
      r: Value.variant("b", Value.product({
        l: nilVal,
        r: Value.variant("a", Value.product({ car: b0, cdr: nilVal }))
      }))
    })),
    nilVal
  ];
  const refFn = k.compile(mixedTmcSource);

  for (const target of ["wasm", "llvm"]) {
    const runner = await compileUVMTarget(mixedTmcSource, tPlist, { target });
    try {
      for (let i = 0; i < sampleInputs.length; i++) {
        const input = sampleInputs[i];
        const res = await runner.execute(encodeToWire(input, tPlist));
        assert.equal(res.status, "OK", `mixed TMC/CONT_STACK ${target} case ${i}`);
        assertSameKValue(res.wire, refFn(input), `mixed TMC/CONT_STACK ${target} output ${i}`);
        assert.equal(res.stats.liveRcObjects, 0, `mixed TMC/CONT_STACK ${target} RC leak ${i}`);
      }
    } finally {
      await runner.close();
    }
  }

  // Case 2: TAIL-eligible arm combined with non-tail arm in both arm orders -> must be CONT_STACK with no stale _selfMode.
  for (const tailFirst of [true, false]) {
    const tailArm = "/a .cdr f";
    const nonTailArm = "{ /b .r f l, /b .l f r } |b";
    const arms = tailFirst ? `${tailArm}, ${nonTailArm}` : `${nonTailArm}, ${tailArm}`;
    const tailMixedSource = [
      "bits[] = < {} _, B 0, B 1 > = B;",
      "t[] = < { bits[] car, T cdr } a, { T l, T r } b, {} nil > = T;",
      `f = ?t[] < ${arms}, /nil |nil > ?t[];`,
      "f"
    ].join("\n");
    const tailObj = decodeObject(compileObjectBuffer(tailMixedSource));
    const tailLowered = compileObjectToKTVM(tailObj, tailObj.main || "__main__", tPlist);
    const tailOpt = optimizeKTVM(tailLowered.module, { fuse: false }).module;
    const tailPlan = planProcs(tailOpt, analyzeSchemas(tailOpt));
    const tailCont = tailPlan.procs.filter((p) => p.mode === "CONT_STACK");
    assert.ok(tailCont.length >= 1, `mixed TAIL(${tailFirst}) + non-tail must classify as CONT_STACK`);
    for (const p of tailCont) {
      assert.equal(
        hasStaleSelfAnnotation(p.body),
        false,
        `CONT_STACK proc ${p.name} (tailFirst=${tailFirst}) must not retain stale _selfMode`
      );
    }
    const tailRefFn = k.compile(tailMixedSource);
    const runner = await compileUVMTarget(tailMixedSource, tPlist, { target: "llvm" });
    try {
      for (let i = 0; i < sampleInputs.length; i++) {
        const res = await runner.execute(encodeToWire(sampleInputs[i], tPlist));
        assert.equal(res.status, "OK", `mixed TAIL(${tailFirst})/CONT_STACK case ${i}`);
        assertSameKValue(res.wire, tailRefFn(sampleInputs[i]), `mixed TAIL(${tailFirst})/CONT_STACK output ${i}`);
        assert.equal(res.stats.liveRcObjects, 0, `mixed TAIL(${tailFirst})/CONT_STACK RC leak ${i}`);
      }
    } finally {
      await runner.close();
    }
  }
}

async function testStandaloneExecutableCli() {
  console.log("  [6/6] Testing standalone stdio executable exit codes (0=OK, 1=FAILED, 2=MALFORMED)...");
  const scratch = await mkdtemp(path.join(tmpdir(), "k-uvm-cli-"));
  try {
    const exe = path.join(scratch, "only_a");
    const mod = parseModule(`ktvm 0.1 mono; schema $u = union { a: unit, b: unit };`);
    const plist = compileSchemaExprToPlist(mod.schemas[0].expr, mod.schemas);
    await compileUVMExecutable("?< {} a, {} b > /a |b ?< {} a, {} b >\n", plist, exe);

    const okRun = spawnSync(exe, [], { input: encodeToWire(Value.variant("a", UNIT), plist) });
    assert.equal(okRun.status, 0);
    assertSameKValue(okRun.stdout, Value.variant("b", UNIT), "stdio OK output");

    const failRun = spawnSync(exe, [], { input: encodeToWire(Value.variant("b", UNIT), plist) });
    assert.equal(failRun.status, 1, "K partial failure should exit with 1");

    const badRun = spawnSync(exe, [], { input: Buffer.from([0xff, 0x00]) });
    assert.equal(badRun.status, 2, "Malformed wire should exit with 2");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function main() {
  console.log("Running UVM test suite...");
  const wasmProgram = "?{} {} |ok";
  const unitSchema = [["closed-product", []]];
  const { wasmBytes } = await compileUVMWasm(wasmProgram, unitSchema, {
    clang: "unavailable-host-clang",
    clangOpt: "-O0"
  });
  assert.ok(WebAssembly.validate(wasmBytes), "UVM Wasm builds without host Clang");
  const priorExitCode = process.exitCode;
  await assert.rejects(compileUVMWasm(wasmProgram, unitSchema, {
    clangOpt: "--invalid-option"
  }), /unknown argument/);
  assert.equal(process.exitCode, priorExitCode, "bundled compiler failure leaves host exit status alone");
  const emptyBarrier = parseModule(`
    ktvm 0.1 mono entry @forward;
    proc @forward(%in: unit) -> (%out: unit) {
      barrier %ready;
      gate %ready, %in -> %out;
    }
  `);
  assert.doesNotThrow(() => compileMonoModuleToUVMC(emptyBarrier), "a barrier with no drains is already satisfied");
  await testImmediateBoundaries();
  await testPerceusRcAndTaggedTuples();
  await testMalformedWireAndHeaderEquivalence();
  await testDeepNonTailAppend10k();
  await testConformanceAndSuites();
  await testWireLabelOrder();
  await testBarrierReadiness();
  await testScopedChannelSchemas();
  await testExhaustiveOrderedChoice();
  await testMixedTmcAndNonTailSelfRecursion();
  await testStandaloneExecutableCli();
  console.log("All UVM tests passed!");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

void compileLibrary;
void loadLibrary;
void compileObjectBuffer;
void decodeObject;
void relationPatternPropertyList;
void useSpecsFor;
