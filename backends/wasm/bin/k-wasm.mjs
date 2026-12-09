#!/usr/bin/env node

import fs from "node:fs";
import { argv, exit, stdin, stdout } from "node:process";
import { decodeWire } from "@fraczak/k/backend-api.mjs";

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
    `  echo '"abc"' | k-parse | ${prog} '{.1 0}' | k-print`,
    `  echo '{"x":1,"y":2}' | k-json --parse | \\`,
    `    ${prog} --lib Examples/poly.k --use concat \\`,
    `      's={()xs,()ys}concat; s' | k-json --print`
  ].join("\n");
}

function usage(stream = console.error) {
  stream(helpText());
}

async function main() {
  const rawArgs = argv.slice(2);
  if (rawArgs.includes("-h") || rawArgs.includes("--help")) {
    usage(console.log);
    return;
  }

  let trusted = false;
  const args = [];
  for (const arg of rawArgs) {
    if (arg === "--trusted") trusted = true;
    else args.push(arg);
  }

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

main().catch((error) => {
  console.error(error.stack || error.message || String(error));
  exit(1);
});
