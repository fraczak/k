#!/usr/bin/env node

import { runCompilerCLI } from "../../objects/compiler-cli.mjs";
import { compileUVMExecutable, compileUVMWasm } from "../index.mjs";

await runCompilerCLI("uvm", async (program, { target, outputPath, relation, inputPattern }) => {
  if (target === "wasm") return (await compileUVMWasm(program, inputPattern, { relation })).wasmBytes;
  return compileUVMExecutable(program, inputPattern, outputPath, { relation });
}, { requiresClosedInput: true });
