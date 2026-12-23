#!/usr/bin/env node

import { argv } from "node:process";
import { runConverter } from "../codecs/runtime/cli-entry.mjs";
import { decompileObjectBuffer } from "../object.mjs";

function helpText() {
  const prog = argv[1] || "decompile.mjs";
  return [
    "Decompile a .ko or .klib object into readable k source.",
    "",
    `Usage: ${prog} [options] [ object-file [ k-file ] ]`,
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
    `  ${prog} program.ko -o program.decompiled.k`,
    `  ${prog} program.ko program.decompiled.k`
  ].join("\n");
}

await runConverter(helpText, decompileObjectBuffer);
