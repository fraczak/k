#!/usr/bin/env node

import { argv, stdout } from "node:process";
import { readInput, runCommand, splitOptions } from "../codecs/runtime/cli-entry.mjs";
import { decodeObject } from "../object.mjs";
import { objectToKIRP } from "../kir.mjs";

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

await runCommand(helpText, async (args) => {
  const { rest: [inputPath] } = splitOptions(args, { "--kir": null, "--summary": null }, { strict: true, maxRest: 1 });
  const mode = args.findLast((arg) => arg.startsWith("-"));
  const object = decodeObject(await readInput(inputPath));
  if (mode === "--kir") {
    stdout.write(JSON.stringify(objectToKIRP(object), null, 2) + "\n");
  } else {
    stdout.write(inspectSummary(object));
  }
}, { stack: false, helpOnError: true });
