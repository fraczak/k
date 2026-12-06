#!/usr/bin/env node

import { runCompilerCLI } from "../../objects/compiler-cli.mjs";
import { compileKIRToKTVM } from "../lower-kir.mjs";
import { optimizeKTVM } from "../optimize/index.mjs";
import { compileKTVMToExecutable } from "../llvm/index.mjs";
import { compileObjectToKTVMWasm } from "../wasm/index.mjs";

await runCompilerCLI("ktvm", async (program, { target, outputPath, relation, inputPattern }) => {
  if (target === "wasm") return (await compileObjectToKTVMWasm(program, relation, inputPattern)).wasmBytes;
  const lowered = compileKIRToKTVM(program, relation, inputPattern);
  const { module } = optimizeKTVM(lowered.module);
  const options = { entry: lowered.entry, validate: false };

  return compileKTVMToExecutable(module, outputPath, { ...options, inputPattern, optimize: false });
}, { requiresClosedInput: true });
