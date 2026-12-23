#!/usr/bin/env node

import fs from "node:fs";
import { argv, stdin, stdout } from "node:process";
import { exitOnClosedPipe, isMainEntrypoint, readAll, runCommand } from "./runtime/cli-entry.mjs";
import { printValue } from "../valueIO.mjs";
import { decodeWire } from "./runtime/prefix-codec.mjs";

function helpText() {
  const prog = argv[1] || "k-print.mjs";
  return [
    "Read a binary pattern+value stream and print the decoded",
    "textual value. Strings use double quotes, tags use bare or single-quoted labels.",
    "",
    `Usage: ${prog} [options] [file]`,
    "",
    "Arguments:",
    "  file         Input binary wire file (default: stdin).",
    "",
    "Options:",
    "  --debug      Print decoded pattern and value as JSON.",
    "  --trusted    Trust incoming k-wire payload bits (still verifies header).",
    "  -h, --help   Show this help.",
    "",
    "Examples:",
    `  echo '"hello"' | k-parse | ${prog}`,
    `  ${prog} input.wire`
  ].join("\n");
}

async function main(args) {
  let debug = false;
  let trusted = false;
  let fileArg = null;

  for (const arg of args) {
    if (arg === "--debug") {
      debug = true;
    } else if (arg === "--trusted") {
      trusted = true;
    } else if (fileArg == null && !arg.startsWith("-")) {
      fileArg = arg;
    } else {
      console.error(helpText());
      process.exit(1);
    }
  }

  exitOnClosedPipe();

  const buffer = await readAll(fileArg ? fs.createReadStream(fileArg) : stdin);
  const { pattern, value } = decodeWire(buffer, { trusted });

  if (debug) {
    stdout.write(`${JSON.stringify({ pattern, value })}\n`);
    return;
  }

  stdout.write(`${printValue(value)}\n`);
}

if (isMainEntrypoint(import.meta.url, argv[1])) {
  runCommand(helpText, main);
}
