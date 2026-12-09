import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import {
  adaptPolymorphicInput, buildPolymorphicPlan, restorePolymorphicOutput
} from "../codecs/runtime/polymorphic-wire.mjs";

const ENGINES = new Set(["kvm", "ktvm", "uvm"]);

async function executableHash(path) {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

async function compileNativeKernel(engine, object, relation, outputPath) {
  switch (engine) {
    case "kvm": {
      const { compileKVMToExecutable } = await import("./llvm/src/executable.mjs");
      const { compilePolymorphicKVM } = await import("./polymorphic-kvm.mjs");
      const { kvm, plan } = compilePolymorphicKVM(object, relation);
      compileKVMToExecutable(kvm, outputPath);
      return plan;
    }
    case "ktvm": {
      const { compileKIRToKTVM } = await import("../ktvm/lower-kir.mjs");
      const { compileKTVMToExecutable } = await import("../ktvm/llvm/index.mjs");
      const { checkCarrierInterface, planPolymorphicRelation } = await import("../objects/polymorphic.mjs");
      const plan = planPolymorphicRelation(object, relation);
      const compiled = compileKIRToKTVM(plan.carrierObject, plan.relation, plan.inputPattern);
      checkCarrierInterface(plan, compiled.inputPlist, compiled.outputPlist);
      compileKTVMToExecutable(compiled.module, outputPath, {
        entry: compiled.entry,
        inputPattern: plan.inputPattern
      });
      return plan;
    }
    case "uvm": {
      const { compileUVMExecutable } = await import("../uvm/index.mjs");
      const { planPolymorphicRelation } = await import("../objects/polymorphic.mjs");
      const plan = planPolymorphicRelation(object, relation);
      await compileUVMExecutable(plan.carrierObject, plan.inputPattern, outputPath, {
        relation: plan.relation,
        expectedOutputPattern: plan.outputPattern
      });
      return plan;
    }
    default:
      throw new TypeError("Unknown native polymorphic engine");
  }
}

export async function compilePolymorphicNative(engine, object, relation, outputPath) {
  const path = resolve(outputPath);
  const scratch = await mkdtemp(join(dirname(path), ".kpoly-"));
  try {
    const kernel = join(scratch, "kernel");
    const metadataPath = join(scratch, "contract.json");
    const plan = await compileNativeKernel(engine, object, relation, kernel);
    await writeFile(metadataPath, JSON.stringify({
      version: plan.version,
      engine,
      executableHash: await executableHash(kernel),
      contract: plan.contract
    }));
    await rename(kernel, path);
    await rename(metadataPath, path + ".kpoly.json");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function isFailure(engine, code, diagnostics) {
  switch (engine) {
    case "kvm": return code === 3 && /\(runtime status 1\)/u.test(diagnostics);
    case "ktvm": return code === 1 && /KTVM_ERROR code=-1\b/u.test(diagnostics);
    case "uvm": return code === 1;
  }
}

function runKernel(path, engine, input, { trusted = false } = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(path, trusted ? ["--trusted"] : [], { stdio: ["pipe", "pipe", "pipe"] });
    const output = [];
    const diagnostics = [];
    child.on("error", reject);
    child.stdout.on("data", (chunk) => output.push(chunk));
    child.stderr.on("data", (chunk) => diagnostics.push(chunk));
    child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE") reject(error);
    });
    child.on("close", (code, signal) => {
      const message = Buffer.concat(diagnostics).toString().trim();
      if (code === 0) resolveRun({ status: "OK", wire: Buffer.concat(output) });
      else if (isFailure(engine, code, message)) resolveRun({ status: "FAILED", wire: null });
      else reject(new Error(`Native ${engine} kernel exited with ${signal ?? code}${message ? ": " + message : ""}`));
    });
    child.stdin.end(input);
  });
}

export async function loadPolymorphicNative(executablePath) {
  const path = resolve(executablePath);
  const { version, engine, executableHash: expectedHash, contract } =
    JSON.parse(await readFile(path + ".kpoly.json", "utf8"));
  if ((version !== 1 && version !== 2) || !ENGINES.has(engine) || typeof expectedHash !== "string") {
    throw new TypeError("Invalid native polymorphic contract file");
  }
  if (await executableHash(path) !== expectedHash) {
    throw new TypeError("The native executable does not match its polymorphic contract file");
  }
  const plan = buildPolymorphicPlan(contract, version);
  return {
    async execute(input, options = {}) {
      const trusted = Boolean(options?.trusted);
      const state = adaptPolymorphicInput(plan, input, { trusted });
      const result = await runKernel(path, engine, state.wire, { trusted });
      if (result.status !== "OK") return result;
      return { status: "OK", wire: restorePolymorphicOutput(plan, state, result.wire) };
    }
  };
}
