#!/usr/bin/env node
/**
 * Isolated worker for `uvm-compare.mjs`.
 *
 * Compiles ONE `(vm, target, workload)` once and evaluates `sizes` in increasing order,
 * flushing one `CELL {...}` JSON line per size so that even if the largest size hits
 * an external wall-clock timeout or OOM, all smaller sizes are already recorded.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const args = JSON.parse(process.argv[2]);
const { vm, target, workload } = args;
const sizes = Array.isArray(args.sizes) ? args.sizes : [args.size];
const root = pathToFileURL(path.resolve(args.root) + "/");
const load = (p) => import(new URL(p, root));

const WARMUPS = Number(args.warmups ?? 2);
const MAX_SAMPLES = Number(args.samples ?? 7);
const SAMPLE_BUDGET_MS = Number(args.budgetMs ?? 4000);
const RSS_CAP_KB = Number(args.rssCapMiB ?? 1536) * 1024;

const { Value } = await load("Value.mjs");
const { compileLibrary, loadLibrary, encodeObject, decodeObject } = await load("object.mjs");
const { relationPatternPropertyList } = await load("kir.mjs");
const { encodeToWire, decodeWire } = await load("codecs/runtime/prefix-codec.mjs");
const codes = (await load("codes.mjs")).default;
const { useSpecsFor } = await load("tests/helpers/cli.mjs");

const unit = Value.product({});
const readText = (rel) => fs.readFileSync(new URL(rel, root), "utf8");

function valuesEqualIterative(rootA, rootB) {
  const stack = [[rootA, rootB]];
  while (stack.length > 0) {
    const [a, b] = stack.pop();
    if (a === b) continue;
    if (!a || !b) return false;
    const aTag = typeof a.tag === "string" ? a.tag : null;
    const bTag = typeof b.tag === "string" ? b.tag : null;
    if (aTag !== null || bTag !== null) {
      if (aTag !== bTag) return false;
      stack.push([a.value, b.value]);
      continue;
    }
    const aFields = a.fields && typeof a.fields === "object" ? a.fields : a;
    const bFields = b.fields && typeof b.fields === "object" ? b.fields : b;
    const aKeys = Object.keys(aFields).filter((k) => k !== "pattern" && !k.startsWith("_")).sort();
    const bKeys = Object.keys(bFields).filter((k) => k !== "pattern" && !k.startsWith("_")).sort();
    if (aKeys.length !== bKeys.length) return false;
    for (let i = 0; i < aKeys.length; i++) {
      if (aKeys[i] !== bKeys[i]) return false;
      stack.push([aFields[aKeys[i]], bFields[bKeys[i]]]);
    }
  }
  return true;
}
const library = (rel, deps = [], extra = "") =>
  loadLibrary(compileLibrary(readText(rel) + extra, { source: rel, libraries: deps, use: useSpecsFor(rel) }));
const list = (xs) =>
  xs.reduceRight((cdr, car) => Value.variant("cons", Value.product({ car, cdr })), Value.variant("nil", unit));

function bitsLSB(n) {
  let r = Value.variant("_", unit);
  for (const d of n.toString(2)) r = Value.variant(d, r);
  return r;
}

function operands(bits) {
  const high = 1n << BigInt(bits - 1);
  const low = high - 1n;
  return [high | (low / 3n), high | (low / 5n)];
}

function withRelPlists(lib, relation) {
  const rel = lib.rels[lib.relAlias[relation]];
  return {
    lib,
    relation,
    inPlist: relationPatternPropertyList(rel, 0),
    outPlist: relationPatternPropertyList(rel, 1)
  };
}

// Build program metadata + per-size `{ size, wire, expected, failureWire? }`
async function buildWorkloadCases() {
  if (workload === "append" || workload === "identity") {
    const appendText = fs.readFileSync(args.appendK, "utf8");
    const depth = workload === "identity" ? 128 : 0;
    const plist = [
      ["closed-union", [["cons", 1], ["nil", 3]]],
      ["closed-product", [["car", 2], ["cdr", 0]]],
      ["closed-union", depth ? [["a", 2], ["b", 2], ["end", 3]] : [["a", 3], ["b", 3]]],
      ["closed-product", []]
    ];
    const lib = loadLibrary(compileLibrary(workload === "identity" ? "ident = ();" : appendText));
    const cases = sizes.map((sz) => {
      const vals = Array.from({ length: sz }, (_, i) => {
        if (!depth) return Value.variant([1, 2, 4].includes(i % 7) ? "a" : "b", unit);
        let v = Value.variant("end", unit);
        for (let j = 0; j < depth + (i % 7); j++) v = Value.variant(((i >> (j % 5)) & 1) ? "a" : "b", v);
        return v;
      });
      const input = list(vals);
      const expected = workload === "identity" ? input : list(vals.toReversed());
      return { size: sz, wire: encodeToWire(input, plist), expected };
    });
    return {
      lib,
      relation: workload === "identity" ? "ident" : "reverse",
      inPlist: plist,
      outPlist: plist,
      sampleWire: cases[0].wire,
      sampleExpected: cases[0].expected,
      cases
    };
  }

  if (workload.startsWith("poly-")) {
    const op = workload.slice(5);
    const { createPolySuite } = await load("harness/suites/poly.mjs");
    const cases = [];
    let firstTc = null;
    for (const sz of sizes) {
      const suite = await createPolySuite({ listLength: sz });
      const tc = suite.cases.find((c) => c.op === op);
      if (!firstTc) firstTc = tc;
      cases.push({ size: sz, wire: tc.inputWire, expected: tc.expectedVal });
      await suite.close?.();
    }
    return {
      lib: firstTc.object,
      relation: firstTc.relHash || firstTc.relName,
      relName: firstTc.relName,
      inPlist: firstTc.inputPattern,
      outPlist: firstTc.outputPattern,
      sampleWire: cases[0].wire,
      sampleExpected: cases[0].expected,
      cases
    };
  }

  const core = library("core.k");
  if (workload === "lsb_add") {
    const lib = library("ktvm/fixtures/integer-streaming.k", [core]);
    codes.load(lib.codes);
    const base = withRelPlists(lib, "lsb_add");
    const cases = sizes.map((sz) => {
      const [x, y] = operands(sz);
      return {
        size: sz,
        wire: encodeToWire(Value.product({ x: bitsLSB(x), y: bitsLSB(y) }), base.inPlist),
        expected: bitsLSB(x + y)
      };
    });
    return { ...base, sampleWire: cases[0].wire, sampleExpected: cases[0].expected, cases };
  }

  const { parse: integer } = await load("codecs/int.mjs");
  if (workload === "times") {
    const lib = library("lib/integer.k", [core]);
    codes.load(lib.codes);
    const base = withRelPlists(lib, "times");
    const cases = sizes.map((sz) => {
      const [x, y] = operands(sz);
      return {
        size: sz,
        wire: encodeToWire(Value.product({ x: integer(String(x)), y: integer(String(y)) }), base.inPlist),
        expected: integer(String(x * y))
      };
    });
    return { ...base, sampleWire: cases[0].wire, sampleExpected: cases[0].expected, cases };
  }

  if (workload === "square12" || workload === "square9") {
    const reps = workload === "square12" ? 12 : 9;
    const extra = `\nuvm_sq = { () x, () y } times;\nuvm_${workload} = ${Array(reps).fill("uvm_sq").join(" ")};\n`;
    const lib = library("lib/integer.k", [core], extra);
    codes.load(lib.codes);
    const base = withRelPlists(lib, `uvm_${workload}`);
    const cases = sizes.map((sz) => {
      const b = BigInt(sz);
      return {
        size: sz,
        wire: encodeToWire(integer(String(b)), base.inPlist),
        expected: integer(String(b ** (1n << BigInt(reps))))
      };
    });
    return { ...base, sampleWire: cases[0].wire, sampleExpected: cases[0].expected, cases };
  }

  if (workload === "json") {
    const generic = library("lib/generic.k", [core]);
    const ieee = library("lib/ieee.k", [core]);
    const lib = library("lib/djson.k", [core, generic, ieee]);
    codes.load(lib.codes);
    const { fromJsonValue } = await load("codecs/djson.mjs");
    const { textToStringValue } = await load("codecs/string-codec.mjs");
    const base = withRelPlists(lib, "parse_json");
    const failureWire = encodeToWire(textToStringValue('[{"x":1}'), base.inPlist);
    const cases = sizes.map((sz) => {
      const text = JSON.stringify(Array.from({ length: sz }, (_, idx) => ({ x: 7 + (idx % 3), y: "é" })));
      return {
        size: sz,
        wire: encodeToWire(textToStringValue(text), base.inPlist),
        expected: fromJsonValue(JSON.parse(text)),
        failureWire
      };
    });
    return { ...base, sampleWire: cases[0].wire, sampleExpected: cases[0].expected, cases };
  }

  throw new Error(`Unknown workload '${workload}'`);
}

async function buildRunner(w, scratch) {
  const rel = w.relation;
  if (vm === "uvm") {
    const { compileUVMTarget } = await load("uvm/index.mjs");
    const r = await compileUVMTarget(w.lib, w.inPlist, { relation: rel, target, inputWire: w.sampleWire });
    return {
      info: r.compiledStats,
      wasmMemBytes: () => (r.exports?.memory ? r.exports.memory.buffer.byteLength : null),
      run: async (b) => {
        const res = await r.execute(b);
        return { wire: res.status === "OK" ? res.wire : null, stats: res.stats };
      },
      close: () => r.close()
    };
  }

  if (vm === "ktvm") {
    if (target === "wasm") {
      const { compileObjectToKTVMWasm, instantiateKTVMWasm } = await load("ktvm/wasm/index.mjs");
      const art = await compileObjectToKTVMWasm(w.lib, rel, w.inPlist, { optimize: true });
      const r = await instantiateKTVMWasm(art);
      return {
        wasmMemBytes: () => r.exports?.memory?.buffer.byteLength ?? null,
        run: async (b) => {
          const res = r.executeWire(b);
          if (res.status === "QUOTA_EXCEEDED") throw new Error("KTVM_QUOTA_EXCEEDED");
          return { wire: res.status === "OK" ? Buffer.from(res.wire) : null };
        },
        close: () => {}
      };
    }
    const { compileObjectToKTVMExecutable } = await load("ktvm/llvm/index.mjs");
    const exe = path.join(scratch, "ktvm");
    compileObjectToKTVMExecutable(w.lib, rel, w.inPlist, exe, { optimize: true, clangOpt: "-O3" });
    return persistent(exe);
  }

  if (vm === "kvm") {
    const mainHash = w.lib.relAlias?.[w.relName || rel] || w.lib.main || rel;
    const obj = w.lib.main != null ? w.lib : { ...w.lib, main: mainHash };
    if (target === "wasm") {
      const { compileWasmArtifactFromObject, instantiateWasmArtifact } = await load("backends/wasm/src/wasm.mjs");
      const art = await compileWasmArtifactFromObject(obj, {
        entry: mainHash,
        inputEnvelopePattern: w.inPlist
      });
      const r = await instantiateWasmArtifact(art);
      return {
        wasmMemBytes: () => r.exports?.memory?.buffer.byteLength ?? null,
        run: async (b) => ({ wire: r.execute(b) || null }),
        close: () => {}
      };
    }
    const { compileObjectToExecutable } = await load("backends/llvm/src/executable.mjs");
    const exe = path.join(scratch, "kvm");
    compileObjectToExecutable(obj, exe, {
      relation: w.lib.main != null ? (w.relName || rel) : mainHash,
      inputPattern: w.inPlist,
      runtimeMode: "fast",
      clangOpt: "-O3"
    });
    return persistent(exe);
  }

  if (vm === "mixedvm") {
    const { compileMixedVMTarget } = await load("mixedvm/targets/index.mjs");
    const prefixMod = await load("codecs/runtime/prefix-codec.mjs");
    const mainHash = w.lib.relAlias?.[w.relName || rel] || w.lib.main || rel;
    const obj = w.lib.main != null ? w.lib : { ...w.lib, main: mainHash };
    const inPat = prefixMod.decodeWireSpan ? prefixMod.decodeWireSpan(w.sampleWire).propertyList : w.inPlist;
    const outPat = prefixMod.decodeWireSpan
      ? prefixMod.decodeWireSpan(encodeToWire(w.sampleExpected)).propertyList
      : w.outPlist;
    let r;
    try {
      r = await compileMixedVMTarget(obj, inPat, {
        target,
        relation: mainHash,
        inputWire: w.sampleWire,
        outputPattern: w.outPlist
      });
    } catch {
      r = await compileMixedVMTarget(obj, inPat, {
        target,
        relation: mainHash,
        inputWire: w.sampleWire,
        outputPattern: outPat
      });
    }
    return {
      wasmMemBytes: () => null,
      run: async (b) => {
        const res = await r.execute(b);
        return { wire: res.status === "OK" ? res.wire : null, stats: res.stats };
      },
      close: () => r.close()
    };
  }

  throw new Error(`Unknown vm '${vm}'`);
}

async function persistent(exe) {
  const { PersistentExecutable } = await load("harness/persistent.mjs");
  const server = new PersistentExecutable(exe, { env: { K_TRACE: "0" } });
  return {
    exe,
    run: async (b) => ({ wire: await server.request(b) }),
    close: () => server.close()
  };
}

function childPids() {
  const out = [];
  for (const t of fs.readdirSync(`/proc/${process.pid}/task`)) {
    try {
      const raw = fs.readFileSync(`/proc/${process.pid}/task/${t}/children`, "utf8").trim();
      if (raw) out.push(...raw.split(/\s+/).map(Number));
    } catch { /* exited */ }
  }
  return out;
}

function procKB(pid, key) {
  try {
    const m = fs.readFileSync(`/proc/${pid}/status`, "utf8").match(new RegExp(`^${key}:\\s+(\\d+)`, "m"));
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "uvm-cmp-"));
let runner = null;
let watch = null;
let peakChildKB = 0;
let rssCapHit = false;

try {
  const w = await buildWorkloadCases();
  const tb = performance.now();
  runner = await buildRunner(w, scratch);
  const buildMs = Math.round(performance.now() - tb);
  process.stdout.write(`BUILT ${JSON.stringify({ vm, target, workload, buildMs })}\n`);

  const pids = target === "llvm" ? childPids() : [];
  if (pids.length) {
    watch = setInterval(() => {
      for (const p of pids) {
        const rss = procKB(p, "VmRSS");
        peakChildKB = Math.max(peakChildKB, procKB(p, "VmHWM"), rss);
        if (rss > RSS_CAP_KB) {
          rssCapHit = true;
          try { process.kill(p, "SIGKILL"); } catch { /* gone */ }
        }
      }
    }, 20);
  }

  for (const c of w.cases) {
    const cell = {
      vm,
      target,
      workload,
      size: c.size,
      inputBytes: c.wire.length,
      buildMs
    };
    if (runner.info) cell.info = runner.info;

    try {
      const t0 = performance.now();
      const first = await runner.run(c.wire);
      cell.firstMs = +(performance.now() - t0).toFixed(3);
      if (!first.wire) throw new Error("returned FAILED on valid input");
      cell.outputBytes = first.wire.length;
      if (first.stats) cell.stats = first.stats;

      const outBuf = Buffer.from(first.wire);
      let parity = false;
      try {
        const expWire = encodeToWire(c.expected, w.outPlist);
        if (outBuf.equals(expWire)) parity = true;
      } catch { /* fallback to decoded iterative check */ }
      if (!parity) {
        parity = valuesEqualIterative(decodeWire(outBuf, { eager: true }).value, c.expected);
      }
      cell.parity = parity;
      if (!cell.parity) throw new Error("output parity mismatch");

      // Warmups (skipped if single cold run already exceeded 1.5s)
      let warmSpent = cell.firstMs;
      for (let wIdx = 0; wIdx < WARMUPS && warmSpent < 1500; wIdx++) {
        const tw = performance.now();
        await runner.run(c.wire);
        warmSpent += performance.now() - tw;
      }

      const samples = [];
      let sampleSpent = 0;
      if (cell.firstMs >= SAMPLE_BUDGET_MS) {
        // Very slow multi-second case (e.g. kTVM append N=10000): use measured run directly
        samples.push(cell.firstMs);
      } else {
        while (samples.length < MAX_SAMPLES && (samples.length === 0 || sampleSpent < SAMPLE_BUDGET_MS)) {
          const ts = performance.now();
          const out = await runner.run(c.wire);
          const dt = performance.now() - ts;
          if (!out.wire || out.wire.length !== cell.outputBytes) throw new Error("warm run output diverged");
          samples.push(dt);
          sampleSpent += dt;
        }
      }

      samples.sort((a, b) => a - b);
      const q = (p) => samples[Math.min(samples.length - 1, Math.floor(p * (samples.length - 1) + 0.5))];
      cell.samples = samples.length;
      cell.medianMs = +q(0.5).toFixed(3);
      cell.iqrMs = +(q(0.75) - q(0.25)).toFixed(3);
      cell.status = "OK";

      for (const p of pids) peakChildKB = Math.max(peakChildKB, procKB(p, "VmHWM"));
      if (target === "llvm") {
        cell.peakRssMiB = +(peakChildKB / 1024).toFixed(2);
      } else {
        const wb = runner.wasmMemBytes?.();
        if (wb != null) cell.wasmMemMiB = +(wb / 1048576).toFixed(2);
        cell.peakRssMiB = +(process.resourceUsage().maxRSS / 1024).toFixed(2);
      }

      // Run failure rejection check ONLY on the final size (because kvm/ktvm --server exit(1) on failure!)
      if (c.failureWire && c === w.cases[w.cases.length - 1]) {
        try {
          const fres = await runner.run(c.failureWire);
          cell.failureRejected = !fres.wire;
        } catch {
          cell.failureRejected = true;
        }
        if (!cell.failureRejected) throw new Error("failed to reject malformed/truncated input");
      }
    } catch (err) {
      cell.status = rssCapHit ? "RSS_CAP" : "ERROR";
      cell.error = String(err?.message || err).replace(/\s+/g, " ").trim().slice(0, 240);
      for (const p of pids) peakChildKB = Math.max(peakChildKB, procKB(p, "VmHWM"));
      cell.peakRssMiB = target === "llvm"
        ? +(peakChildKB / 1024).toFixed(2)
        : +(process.resourceUsage().maxRSS / 1024).toFixed(2);
    }

    process.stdout.write(`CELL ${JSON.stringify(cell)}\n`);
    if (rssCapHit || (cell.status !== "OK" && target === "llvm")) break;
  }
} catch (err) {
  for (const sz of sizes) {
    process.stdout.write(`CELL ${JSON.stringify({
      vm,
      target,
      workload,
      size: sz,
      status: "BUILD_ERROR",
      error: String(err?.message || err).replace(/\s+/g, " ").trim().slice(0, 240)
    })}\n`);
  }
} finally {
  if (watch) clearInterval(watch);
  try { await runner?.close(); } catch { /* ignore */ }
  fs.rmSync(scratch, { recursive: true, force: true });
  process.exit(0);
}
