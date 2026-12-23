#!/usr/bin/env node

import { argv } from "node:process";
import { runConverter } from "../codecs/runtime/cli-entry.mjs";
import { extractAliasesFromObjectBuffer } from "../object.mjs";

function helpText() {
  const prog = argv[1] || "extract-aliases.mjs";
  return [
    "Extract metadata aliases from a .ko or .klib as valid k source.",
    "",
    `Usage: ${prog} [options] [ object-file [ k-file ] ]`,
    "",
    "Output is grouped by metadata type (code, then rel), then sorted",
    "by alias name and compiledAt. Earlier definitions of the same alias",
    "are commented out so only the latest one remains active.",
    "",
    "Arguments:",
    "  object-file        Input .ko or .klib path.",
    "                     Reads object data from stdin when omitted.",
    "  k-file             Output .k path (default: stdout).",
    "",
    "Options:",
    "  -o, --output path  Specify output file path explicitly.",
    "  -h, --help         Show this help.",
    "",
    "Examples:",
    `  ${prog} core.klib -o aliases.k`,
    `  ${prog} core.klib aliases.k`
  ].join("\n");
}

await runConverter(helpText, extractAliasesFromObjectBuffer);
