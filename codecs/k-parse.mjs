#!/usr/bin/env node

import { argv, exit, stdout } from "node:process";
import { parseValue } from "../valueIO.mjs";
import {
  exitOnClosedPipe,
  isMainEntrypoint,
  readIfFile,
  readInput,
  runCommand
} from "./runtime/cli-entry.mjs";
import { patternFromFilter } from "./runtime/pattern-k.mjs";
import { encodeToWire } from "./runtime/prefix-codec.mjs";

function helpText() {
  const prog = argv[1] || "k-parse.mjs";
  return [
    "Parse a textual k value and emit a binary pattern+value stream.",
    "Use double quotes for Unicode strings and bare or single-quoted labels for tags.",
    "Without an input pattern, derive one from the value.",
    "",
    `Usage: ${prog} [options] [value-file]`,
    "",
    "Arguments:",
    "  value-file             Input textual k value file.",
    "                         Reads from stdin when omitted.",
    "",
    "Options:",
    "  --input-type type      Type filter script or file for pattern.",
    "  --input-pattern json   Pattern JSON string or file.",
    "  -h, --help             Show this help.",
    "",
    "Examples:",
    `  echo '[hello,"hello"]' | ${prog} | k-print`,
    `  ${prog} --input-type '?<{} a, {} b>' value.kv`
  ].join("\n");
}

function usageError() {
  console.error(helpText());
  exit(1);
}

async function main(args) {
  let inputTypeArg = null;
  let inputPatternArg = null;
  let valueFile = null;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--input-type") {
      inputTypeArg = args[++i];
    } else if (args[i] === "--input-pattern") {
      inputPatternArg = args[++i];
    } else if (valueFile == null) {
      valueFile = args[i];
    } else {
      return usageError();
    }
  }

  if (inputTypeArg != null && inputPatternArg != null) {
    return usageError();
  }

  exitOnClosedPipe();

  const value = parseValue((await readInput(valueFile || null)).toString("utf8"));
  const inputPattern = inputTypeArg ?? inputPatternArg;
  const propertyList = inputPattern == null ? null : patternFromFilter(readIfFile(inputPattern));
  stdout.write(encodeToWire(value, propertyList));
}

if (isMainEntrypoint(import.meta.url, argv[1])) {
  runCommand(helpText, main);
}
