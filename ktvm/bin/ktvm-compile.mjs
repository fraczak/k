#!/usr/bin/env node

import { runCompilerCLI } from "../../objects/compiler-cli.mjs";
import { compileKIRToKTVM } from "../lower-kir.mjs";
import { optimizeKTVM } from "../optimize/index.mjs";
import { compileKTVMToExecutable } from "../llvm/index.mjs";
import { compileKTVMToWasm } from "../wasm/index.mjs";

await runCompilerCLI("ktvm", async (program, { target, outputPath, relation, inputPattern }) => {
  const lowered = compileKIRToKTVM(program, relation, inputPattern);
  const { module } = optimizeKTVM(lowered.module);
  const options = { entry: lowered.entry, validate: false };

  if (target === "wasm") return (await compileKTVMToWasm(module, options)).wasmBytes;
  return compileKTVMToExecutable(module, outputPath, { ...options, inputPattern, optimize: false });
}, { requiresClosedInput: true });
