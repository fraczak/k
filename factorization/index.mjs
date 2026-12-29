import { isDeepStrictEqual } from "node:util";
import { executeKVM, lowerKIRToKVM } from "../kvm.mjs";
import { compileKIRToKTVM } from "../ktvm/lower-kir.mjs";
import { schemasEquivalent } from "../ktvm/schema.mjs";
import { executeKTVMWire } from "../ktvm/vm.mjs";
import { readFactorArtifacts } from "./artifacts.mjs";
import { compileTransformations } from "./grammars.mjs";
import { compileNativeGrammars } from "./native.mjs";
import { interpretClosed } from "./interpret.mjs";
import { bind } from "./patterns.mjs";
import { prepare, readClosedValue, restore, writeClosedValue } from "./wire.mjs";

export { factorize } from "./factorize.mjs";
export { compileTransformations };
export { emitFactorArtifacts } from "./artifacts.mjs";
export { parseCFG } from "./cfg.mjs";
export { runSimple } from "./simple.mjs";

// The boundary depends on the joint signature and effective input graph.
// All engines use the same wire interface.
function withBoundary(plan, run, fixed) {
  function execute(input, options) {
    const prepared = prepare(plan, input, fixed);
    const result = run(prepared.wire, options);
    if (result.status !== "OK") return result;
    return { status: "OK", wire: restore(plan, prepared, result.wire, fixed) };
  }

  return {
    ...plan,
    bind: input => bind(plan.signature, input),
    prepare: input => prepare(plan, input, fixed),
    run,
    restore: (prepared, wire) => restore(plan, prepared, wire, fixed),
    execute
  };
}

// Preparations expose the shared binding and the action objects. A caller
// must not be able to change the input guard or a later run's instructions.
function freezeData(data) {
  if (data && typeof data === "object" && !Object.isFrozen(data)) {
    Object.freeze(data);
    for (const part of Object.values(data)) freezeData(part);
  }
  return data;
}

export function loadFactorArtifacts(files, compile = compileFactor) {
  const { plan, binding, grammars } = readFactorArtifacts(files);
  const fixed = freezeData({ binding, grammars });
  const attach = program => withBoundary(program, program.run, fixed);
  const program = compile(plan);
  return program instanceof Promise ? program.then(attach) : attach(program);
}

// Compile once for a chosen effective graph. Never invoke a C compiler
// automatically in response to a header supplied by the wire peer.
export function compileNativeBoundary(program, effectiveInput, options) {
  const binding = freezeData(program.bind(structuredClone(effectiveInput)));
  const grammars = freezeData(compileTransformations(program.signature, binding));
  const run = compileNativeGrammars([grammars.input, grammars.output], options);
  return withBoundary(program, program.run, { binding, grammars, run });
}

export function interpretFactor(plan, { depth }) {
  if (!Number.isSafeInteger(depth) || depth < 0) throw new RangeError("Invalid unfolding depth");
  return withBoundary(plan, wire => interpretClosed(plan, wire, depth));
}

function checkPorts(plan, input, output) {
  if (!schemasEquivalent(plan.inputPattern, 0, input, 0) ||
      !schemasEquivalent(plan.outputPattern, 0, output, 0)) {
    throw new TypeError("The compiled factor changed the closed signature");
  }
}

function lowerMono(plan) {
  const { factor, inputPattern } = plan;
  const compiled = compileKIRToKTVM(factor, factor.main, inputPattern, { allowRetypeFallback: false });
  checkPorts(plan, compiled.inputPlist, compiled.outputPlist);
  return compiled.module;
}

export function compileFactor(plan) {
  const module = lowerMono(plan);
  function run(wire, { quota } = {}) {
    const result = executeKTVMWire(module, wire, { quota, decodeValue: false });
    return { status: result.status, wire: result.wire ?? null };
  }
  return { ...withBoundary(plan, run), module };
}

function lowerKVM(plan) {
  const functions = lowerKIRToKVM(plan.factor);
  const entry = functions[plan.factor.main];
  checkPorts(plan, entry.inputPattern, entry.outputPattern);
  // Equivalent nodes may still be distinct inside the KIR graph. Use the
  // plan's minimized graphs at the entry for both kVM implementations.
  entry.inputPattern = plan.inputPattern;
  entry.outputPattern = plan.outputPattern;
  return functions;
}

function withValueBoundary(plan, evaluate) {
  return withBoundary(plan, wire => {
    const value = evaluate(readClosedValue(plan.inputPattern, wire));
    if (value === undefined) return { status: "FAILED", wire: null };
    return { status: "OK", wire: writeClosedValue(plan.outputPattern, value) };
  });
}

export function compileKVMFactor(plan) {
  const functions = lowerKVM(plan);
  const rels = {};
  for (const [name, rel] of Object.entries(plan.factor.rels)) {
    rels[name] = { typeDerivation: rel.typeDerivation, _kvmFunc: functions[name] };
  }
  const context = { rels, options: { envelopeFree: true, requireConverged: true } };
  const evaluate = value => executeKVM(functions[plan.factor.main], value, context);
  return { ...withValueBoundary(plan, evaluate), functions };
}

export async function compileKVMWasmFactor(plan) {
  const { compileWasmArtifactFromKVM, instantiateWasmArtifact } = await import("../backends/wasm/src/wasm.mjs");
  const wasm = await compileWasmArtifactFromKVM(lowerKVM(plan), { entry: plan.factor.main });
  const target = await instantiateWasmArtifact(wasm);
  return { ...withValueBoundary(plan, target.executeValue), wasm };
}

export async function compileUVMFactor(plan) {
  const { compileMonoModuleToUVMC } = await import("../uvm/codegen-c.mjs");
  const { compileWithBundledToolchain } = await import("../uvm/wasm-toolchain.mjs");
  const { instantiateUVMWasm, UVM_WASM_LINKER_FLAGS } = await import("../uvm/wasm.mjs");
  const generated = compileMonoModuleToUVMC(lowerMono(plan), { optimize: false });
  // The uVM wire driver embeds both headers in its generated code.
  if (!isDeepStrictEqual(plan.inputPattern, generated.inPlist) ||
      !isDeepStrictEqual(plan.outputPattern, generated.outPlist)) {
    throw new TypeError("The uVM factor changed the closed wire header");
  }
  const wasm = await compileWithBundledToolchain(generated.cSource, UVM_WASM_LINKER_FLAGS, "-O0");
  const target = await instantiateUVMWasm(wasm);
  function run(input) {
    const { status, wire, stats } = target.execute(input);
    if (stats.liveRcObjects !== 0) throw new Error("uVM retained objects after factor execution");
    return { status, wire };
  }
  return { ...withBoundary(plan, run), wasm };
}
