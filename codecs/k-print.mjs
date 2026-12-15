#!/usr/bin/env node

import fs from "node:fs";
import { argv, stdin, stdout } from "node:process";
import { isMainEntrypoint } from "./runtime/cli-entry.mjs";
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

function usage(stream = console.error) {
  stream(helpText());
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
    return;
  }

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
      usage();
      process.exit(1);
    }
  }

  stdout.on("error", (err) => {
    if (err.code === "EPIPE") process.exit(0);
  });

  const input = fileArg ? fs.createReadStream(fileArg) : stdin;
  const buffer = await readAll(input);
  const { pattern, value } = decodeWire(buffer, { trusted });

  if (debug) {
    stdout.write(`${JSON.stringify({ pattern, value })}\n`);
    return;
  }

  stdout.write(`${printValue(value)}\n`);
}

if (isMainEntrypoint(import.meta.url, argv[1])) {
  main().catch((error) => {
    console.error(error.stack || error.message || String(error));
    process.exit(1);
  });
}
