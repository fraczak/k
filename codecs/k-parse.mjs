#!/usr/bin/env node

import fs from "node:fs";
import { argv, stdin, exit, stdout } from "node:process";
import { parseValue } from "../valueIO.mjs";
import { isMainEntrypoint } from "./runtime/cli-entry.mjs";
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

function usage(stream = console.error) {
  stream(helpText());
}

function maybeReadFile(s) {
  if (!s) return s;
  if (fs.existsSync(s) && fs.statSync(s).isFile()) {
    return fs.readFileSync(s, "utf8");
  }
  return s;
}

function readAll(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(chunk));
    stream.on("end", () => resolve(Buffer.concat(chunks.map((c) => Buffer.isBuffer(c) ? c : Buffer.from(c)))));
    stream.on("error", reject);
  });
}

async function main() {
  const args = argv.slice(2);

  if (args.includes("-h") || args.includes("--help")) {
    usage(console.log);
    return exit(0);
  }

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
      usage();
      return exit(1);
    }
  }

  if (inputTypeArg != null && inputPatternArg != null) {
    usage();
    return exit(1);
  }

  stdout.on("error", (err) => {
    if (err.code === "EPIPE") exit(0);
  });

  const inputBuffer = valueFile
    ? fs.readFileSync(valueFile)
    : await readAll(stdin);
  const inputText = inputBuffer.toString("utf8");
  const value = parseValue(inputText);

  const propertyList = (() => {
    if (inputTypeArg != null) return patternFromFilter(maybeReadFile(inputTypeArg));
    if (inputPatternArg != null) return patternFromFilter(maybeReadFile(inputPatternArg));
    return null;
  })();

  stdout.write(encodeToWire(value, propertyList));
}

if (isMainEntrypoint(import.meta.url, argv[1])) {
  main().catch((error) => {
    console.error(error.stack || error.message || String(error));
    process.exit(1);
  });
}
