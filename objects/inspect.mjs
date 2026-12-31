#!/usr/bin/env node

import fs from "node:fs";
import { argv, exit, stdin, stdout } from "node:process";
import { decodeObject } from "./format.mjs";

function helpText() {
  const prog = argv[1] || "inspect.mjs";
  return [
    "Inspect a k .ko or .klib object.",
    "",
    `Usage: ${prog} [options] [object-file]`,
    "",
    "Arguments:",
    "  object-file    Input .ko or .klib file (default: stdin).",
    "",
    "Options:",
    "  --kir          Print the KIR-P JSON view.",
    "  --summary      Print a compact section summary (default).",
    "  -h, --help     Show this help.",
    "",
    "KIR-P is an inspection/export view; it does not change the stored",
    "object format.",
    "",
    "Examples:",
    `  ${prog} program.ko`,
    `  ${prog} --kir program.ko`
  ].join("\n");
}

function usage(stream = console.error) {
  stream(helpText());
}

async function readStdinBytes() {
  const chunks = [];
  for await (const chunk of stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function inspectSummary(object) {
  const relationEntries = Object.entries(object.rels || {});
  const codeCount = Object.keys(object.codes || {}).length;
  const aliasCount = Object.keys(object.relAlias || {}).length;
  const metaCount = Object.keys(object.meta || {}).length;
  const statuses = new Map();
  for (const [, rel] of relationEntries) {
    const status = rel.typeDerivation?.status || "unknown";
    statuses.set(status, (statuses.get(status) || 0) + 1);
  }

  return [
    `format: ${object.format}`,
    `kind: ${object.main == null ? "library" : "executable"}`,
    `main: ${object.main ?? "null"}`,
    `codes: ${codeCount}`,
    `relations: ${relationEntries.length}`,
    `aliases: ${aliasCount}`,
    `metadata entries: ${metaCount}`,
    `type derivation: ${[...statuses.entries()].map(([status, count]) => `${status}=${count}`).join(", ") || "none"}`
  ].join("\n") + "\n";
}

try {
  const args = argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    usage(console.log);
    exit(0);
  }

  let mode = "summary";
  let inputPath = null;
  for (const arg of args) {
    if (arg === "--kir") {
      mode = "kir";
    } else if (arg === "--summary") {
      mode = "summary";
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (inputPath == null) {
      inputPath = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  const buffer = inputPath == null ? await readStdinBytes() : fs.readFileSync(inputPath);
  const object = decodeObject(buffer);
  if (mode === "kir") {
    const { objectToKIRP } = await import("../kir.mjs");
    stdout.write(JSON.stringify(objectToKIRP(object), null, 2) + "\n");
  } else {
    stdout.write(inspectSummary(object));
  }
} catch (error) {
  console.error(error.message || String(error));
  usage();
  exit(1);
}
