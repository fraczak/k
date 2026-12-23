#!/usr/bin/env node

import { argv, stdout, stderr } from "node:process";
import { exitOnClosedPipe, isMainEntrypoint, readInput, runCommand } from "./runtime/cli-entry.mjs";
import { decodeWire } from "./runtime/prefix-codec.mjs";
import { propertyListToFilter, valueToK } from "./runtime/show-value.mjs";

function helpText() {
  const prog = argv[1] || "show.mjs";
  return [
    "Pass a binary wire stream through unchanged on stdout while",
    "printing the decoded value and filter to stderr.",
    "",
    `Usage: ${prog} [--trusted] [wire-file]`,
    "",
    "Arguments:",
    "  wire-file    Input binary wire file (default: stdin).",
    "",
    "Options:",
    "  --trusted    Trust incoming k-wire payload bits (still verifies header).",
    "  -h, --help   Show this help.",
    "",
    "Examples:",
    `  echo '"hello"' | k-parse | ${prog} | k-print`
  ].join("\n");
}

async function main(args) {
  let trusted = false;
  let fileArg = null;
  for (const arg of args) {
    if (arg === "--trusted") trusted = true;
    else if (fileArg == null && !arg.startsWith("-")) fileArg = arg;
    else { console.error(helpText()); process.exit(1); }
  }

  exitOnClosedPipe();

  const buffer = await readInput(fileArg || null);

  // decode and print: value filter
  const { pattern, value } = decodeWire(buffer, { trusted });

  // forward unchanged to stdout
  stdout.write(buffer);

  const valueStr = valueToK(value);
  const filterStr = propertyListToFilter(pattern);
  stderr.write(`${valueStr} ?${filterStr}\n`);
}

if (isMainEntrypoint(import.meta.url, argv[1])) {
  runCommand(helpText, main);
}
