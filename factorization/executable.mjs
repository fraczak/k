import { readFileSync } from "node:fs";
import { BitDeque } from "../ktvm/bit-deque.mjs";
import { compileCToExecutable, compileKTVMToC } from "../ktvm/llvm/index.mjs";
import { compileKIRToKTVM } from "../ktvm/lower-kir.mjs";
import { optimizeKTVM } from "../ktvm/optimize/index.mjs";
import { isClosedPlist, mooreMinimize, schemasEquivalent } from "../ktvm/schema.mjs";
import { frameEnvelopedWire } from "../ktvm/wire.mjs";
import { compileMonoModuleToUVMC } from "../uvm/codegen-c.mjs";
import { compileWithBundledToolchain } from "../uvm/wasm-toolchain.mjs";
import { factorize } from "./factorize.mjs";
import { bind } from "./patterns.mjs";

const source = name => readFileSync(new URL(name, import.meta.url), "utf8");

function header(name, graph) {
  const empty = new BitDeque(-1);
  try {
    const bytes = frameEnvelopedWire(graph, empty);
    return `static const uint8_t ${name}[] = {${bytes.join(",")}};`;
  } finally {
    empty.release();
  }
}

const exports = ["prepare", "run", "run_trusted", "output", "output_size",
  "input_rules", "output_rules", "handles"];
const flags = ["--no-entry", "--export-memory", "-z", "stack-size=1048576",
  ...exports.map(name => "--export=k_" + name)];

// Both standalone targets compile the very same closed KIR-P used by
// k-factorize. An optional fixed layout is a guard on the outer envelope.
export function generateExecutableC(engine, plan, { inputPattern = null, target = "native" } = {}) {
  if (engine !== "ktvm" && engine !== "uvm") throw new TypeError("Expected ktvm or uvm");
  const tape = engine === "ktvm";
  const fixed = [];
  if (inputPattern) {
    if (!isClosedPlist(inputPattern)) throw new TypeError("Expected a closed input pattern");
    bind(plan.signature, inputPattern);
    fixed.push("#define K_FIXED_PATTERN 1", header("k_fixed", mooreMinimize(inputPattern).plist));
  }
  const lowered = compileKIRToKTVM(plan.factor, plan.factor.main, plan.inputPattern,
    { allowRetypeFallback: false });
  const { module } = optimizeKTVM(lowered.module, tape ? {} : { unfold: false });
  const kernel = (tape ? compileKTVMToC : compileMonoModuleToUVMC)(module, { entry: lowered.entry });
  if (!schemasEquivalent(plan.inputPattern, 0, kernel.inPlist, 0) ||
      !schemasEquivalent(plan.outputPattern, 0, kernel.outPlist, 0)) {
    throw new TypeError("The optimized factor changed the closed signature");
  }
  return [
    tape ? "#define K_FACTOR_TAPE 1" : "#define K_FACTOR_STRUCTURAL 1",
    source("runtime/storage.h"),
    kernel.cSource,
    header("k_signature", plan.signature),
    ...fixed,
    ...["wire", "binding", "grammar", "machine", "executable"].map(name => source("runtime/" + name + ".h")),
    !tape && target === "native" ? source("../uvm/runtime/stdio.c") : ""
  ].join("\n");
}

export function compileExecutableWasm(engine, plan, options) {
  const code = generateExecutableC(engine, plan, { ...options, target: "wasm" });
  return compileWithBundledToolchain(code, flags, "-O2");
}

export async function compileExecutable(engine, object, options) {
  const { target, relation, outputPath } = options;
  const plan = factorize(object, relation);
  if (target === "wasm") return compileExecutableWasm(engine, plan, options);
  const code = generateExecutableC(engine, plan, options);
  compileCToExecutable(code, outputPath, {
    standard: "c11",
    compiler: process.env.CLANG || process.env.CC || "clang"
  });
}
