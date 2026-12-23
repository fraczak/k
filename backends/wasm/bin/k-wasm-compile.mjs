#!/usr/bin/env node

import { argv, stdin } from "node:process";
import {
  OUTPUT_OPTION,
  runCommand,
  splitOptions,
  writeOutput
} from "../../../codecs/runtime/cli-entry.mjs";
import {
  compileProgramInput,
  parseCompileOptions,
  resolveProgramInput
} from "../src/cli.mjs";

function helpText() {
  const prog = argv[1] || "k-wasm-compile.mjs";
  return [
    "Compile k source, .ko, or .kvm into a WebAssembly (.wasm)",
    "artifact.",
    "",
    `Usage: ${prog} [options]`,
    "       [source-snippet | input-file [output-wasm]]",
    "",
    "Arguments:",
    "  source-snippet   Inline k source snippet (in the style of k.mjs).",
    "  input-file       Source .k, .ko, or .kvm file.",
    "                   Reads UTF-8 source from stdin when omitted.",
    "  output-wasm      Output .wasm path. Writes to stdout if omitted.",
    "",
    "Options:",
    "  -o, --output path  Specify output file path explicitly.",
    "  --lib file         Load one .klib or .k library before compiling.",
    "  --use spec         Use library alias in scope (repeatable).",
    "                     spec is 'name' or 'libname:localname'.",
    "  -h, --help         Show this help.",
    "",
    "Examples:",
    `  ${prog} 'x = |x; x x' program.wasm`,
    `  ${prog} program.k -o program.wasm`,
    `  ${prog} --lib core.klib --use add program.k program.wasm`
  ].join("\n");
}

await runCommand(helpText, async (args) => {
  const { values, rest } = splitOptions(args, OUTPUT_OPTION);
  const { libraries, useSpecs } = parseCompileOptions(rest);
  const input = resolveProgramInput(rest, { allowStdinSource: true });
  if (rest.length > 1) throw new Error("Too many arguments");
  const artifact = await compileProgramInput(input, { libraries, useSpecs, stdin });
  writeOutput(values["--output"] || rest[0] || null, artifact);
});
