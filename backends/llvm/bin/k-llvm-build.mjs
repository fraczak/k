#!/usr/bin/env node

import { argv, stdin } from "node:process";
import {
  OUTPUT_OPTION,
  readIfExists,
  runCommand,
  splitOptions
} from "../../../codecs/runtime/cli-entry.mjs";
import { parseCompileOptions, resolveProgramInput } from "../src/cli.mjs";
import { compileInputToExecutable } from "../src/executable.mjs";

function helpText() {
  const prog = argv[1] || "k-llvm-build.mjs";
  return [
    "Compile k source, .ko, .klib, or .kvm into a native",
    "standalone executable.",
    "",
    `Usage: ${prog} [options]`,
    "       [source-snippet | input-file [output-exe]]",
    "",
    "Arguments:",
    "  source-snippet   Inline k source snippet (in the style of k.mjs).",
    "  input-file       Source .k, .ko, .klib, or .kvm file.",
    "                   Reads UTF-8 source from stdin when omitted.",
    "  output-exe       Output executable path.",
    "",
    "The executable reads a binary k pattern+value envelope from stdin",
    "and writes a binary k pattern+value envelope to stdout.",
    "The stdin envelope pattern must match the compiled input pattern;",
    "stdout is encoded with the compiled output pattern.",
    "",
    "Options:",
    "  -o, --output path        Specify output file path explicitly.",
    "  --input-pattern pattern  Input pattern JSON or file for spec.",
    "  --retype rel             Relation to specialize (default: main).",
    "  --lib file               Load .klib or .k library before build.",
    "  --use spec               Use library alias in scope (repeatable).",
    "                           spec is 'name' or 'libname:localname'.",
    "  --opt flag               Clang optimization flag (default: -O3).",
    "  -h, --help               Show this help.",
    "",
    "Environment Variables:",
    "  CLANG, CC            Path to Clang compiler (default: clang).",
    "  K_LLVM_CLANG_OPT     Clang optimization flag (default: -O3).",
    "  K_LLVM_RUNTIME_MODE  Runtime mode: fast, compact (default: fast).",
    "",
    "Examples:",
    `  ${prog} 'x = |x; x x' -o program.exe`,
    `  ${prog} program.k program.exe`,
    `  ${prog} --lib Examples/poly.k --use concat 's' -o s.exe`
  ].join("\n");
}

await runCommand(helpText, async (args) => {
  const { values, rest } = splitOptions(args, {
    ...OUTPUT_OPTION,
    "--input-pattern": "--input-pattern requires a JSON or file argument",
    "--retype": "--retype requires a relation name",
    "--opt": "--opt requires a flag (e.g. -O3)"
  });
  const rawInputPattern = values["--input-pattern"];
  const inputPattern = rawInputPattern ? JSON.parse(readIfExists(rawInputPattern)) : null;

  const { libraries, useSpecs } = parseCompileOptions(rest);
  const input = resolveProgramInput(rest, { allowStdinSource: true });
  if (rest.length > 1) throw new Error("Too many arguments");
  const outputPath = values["--output"] || rest[0];
  if (!outputPath) {
    throw new Error(
      "Output executable path required (pass output-exe or -o/--output)"
    );
  }

  const relation = values["--retype"];
  await compileInputToExecutable(input, outputPath, {
    libraries,
    useSpecs,
    stdin,
    relation,
    entry: relation,
    inputPattern,
    clangOpt: values["--opt"] || process.env.K_LLVM_CLANG_OPT || "-O3",
    runtimeMode: process.env.K_LLVM_RUNTIME_MODE || "fast"
  });
});
