#!/usr/bin/env node

import fs from "node:fs";
import { argv, stdin, stdout } from "node:process";
import { decodeWire } from "@fraczak/k/backend-api.mjs";
import { runCommand } from "../../../codecs/runtime/cli-entry.mjs";
import {
  compileProgramInput,
  parseCompileOptions,
  readAll,
  resolveProgramInput
} from "../src/cli.mjs";
import { runWasmArtifact } from "../src/wasm.mjs";

function helpText() {
  const prog = argv[1] || "k-wasm.mjs";
  return [
    "Compile k source, .ko, or .kvm to WebAssembly in memory",
    "and run it over a binary pattern+value wire stream.",
    "",
    `Usage: ${prog} [options]`,
    "       ( source-snippet | input-file ) [ input-wire-file ]",
    "",
    "Arguments:",
    "  source-snippet   Inline k source snippet (in the style of k.mjs).",
    "  input-file       Source .k, .ko, or .kvm file.",
    "  input-wire-file  Optional binary wire input (default: stdin).",
    "",
    "Options:",
    "  --lib file        Load one .klib or .k library before compiling.",
    "  --use spec        Use library alias in scope (repeatable).",
    "                    spec is 'name' or 'libname:localname'.",
    "  --trusted         Trust incoming k-wire payload bits (still verifies header).",
    "  -h, --help        Show this help.",
    "",
    "Environment Variables:",
    "  K_TRACE, TRACE    When '1', output phase tracing to stderr.",
    "",
    "Examples:",
    `  echo '[a,b,c]' | k-parse | ${prog} '.1' | k-print`,
    `  echo '{"x":1,"y":2}' | k-json --parse | \\`,
    `    ${prog} --lib Examples/poly.k --use concat \\`,
    `      's={()xs,()ys}concat; s' | k-json --print`
  ].join("\n");
}

async function main(rawArgs) {
  const trusted = rawArgs.includes("--trusted");
  const args = rawArgs.filter((arg) => arg !== "--trusted");
  const { libraries, useSpecs } = parseCompileOptions(args);
  const programInput = resolveProgramInput(args);
  const inputPath = args.shift();
  if (args.length > 0) throw new Error("Too many arguments");

  const inputBuffer = await readAll(
    inputPath == null ? stdin : fs.createReadStream(inputPath)
  );
  if (inputBuffer.length === 0) {
    throw new Error("No input wire data received on stdin");
  }

  const { pattern: inputEnvelopePattern } = decodeWire(inputBuffer, { trusted });
  const artifact = await compileProgramInput(programInput, {
    libraries,
    useSpecs,
    inputEnvelopePattern
  });
  stdout.write(await runWasmArtifact(artifact, inputBuffer, { trusted }));
}

await runCommand(helpText, main);
