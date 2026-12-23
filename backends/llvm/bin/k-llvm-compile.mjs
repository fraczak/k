#!/usr/bin/env node

import fs from "node:fs";
import { argv, stdin } from "node:process";
import {
  OUTPUT_OPTION,
  runCommand,
  splitOptions,
  writeOutput
} from "../../../codecs/runtime/cli-entry.mjs";
import {
  compileProgramInputToObject,
  parseCompileOptions,
  resolveProgramInput
} from "../src/cli.mjs";
import {
  compileObjectToLLVM,
  compileLLVMArtifactFromKVM
} from "../src/llvm.mjs";
import { inputPatternForObjectRelation } from "../src/executable.mjs";

function helpText() {
  const prog = argv[1] || "k-llvm-compile.mjs";
  return [
    "Compile a k .ko/.klib object, source, or .kvm into LLVM IR.",
    "",
    `Usage: ${prog} [options]`,
    "       [source-snippet | input-file [output.ll]]",
    "",
    "Arguments:",
    "  source-snippet   Inline k source snippet (in the style of k.mjs).",
    "  input-file       Source .k, .ko, .klib, or .kvm file.",
    "                   Reads UTF-8 source from stdin when omitted.",
    "  output.ll        Output LLVM IR path (default: stdout).",
    "",
    "Options:",
    "  -o, --output path  Specify output file path explicitly.",
    "  --retype rel       Relation to compile (default: object main).",
    "  --lib file         Load one .klib or .k library before compiling.",
    "  --use spec         Use library alias in scope (repeatable).",
    "                     spec is 'name' or 'libname:localname'.",
    "  -h, --help         Show this help.",
    "",
    "Examples:",
    `  ${prog} 'x = |x; x x' program.ll`,
    `  ${prog} program.k -o program.ll`,
    `  ${prog} --lib core.klib --use add program.k program.ll`
  ].join("\n");
}

await runCommand(helpText, async (args) => {
  const { values, rest } = splitOptions(args, {
    ...OUTPUT_OPTION,
    "--retype": "--retype requires a relation name"
  });
  const relation = values["--retype"];
  const { libraries, useSpecs } = parseCompileOptions(rest);
  const input = resolveProgramInput(rest, { allowStdinSource: true });
  if (rest.length > 1) throw new Error("Too many arguments");

  let llvm;
  if (input.kind === "kvm") {
    const kvm = JSON.parse(fs.readFileSync(input.path, "utf8"));
    const entry = relation || kvm.entry || kvm.relation || "__main__";
    const mainFunc = kvm.functions?.[entry];
    const artifact = compileLLVMArtifactFromKVM(kvm, {
      relation: entry,
      inputPattern: mainFunc?.inputPattern || kvm.inputPattern,
      outputPattern: mainFunc?.outputPattern || kvm.outputPattern
    });
    llvm = typeof artifact === "string" ? artifact : artifact.llvm;
  } else {
    const object = await compileProgramInputToObject(input, {
      libraries,
      useSpecs,
      stdin
    });

    const targetRel = relation || object.main;
    const res = compileObjectToLLVM(object, {
      relation: targetRel,
      inputPattern: inputPatternForObjectRelation(object, targetRel)
    });
    llvm = res.llvm;
  }

  writeOutput(values["--output"] || rest[0] || null, llvm);
});
