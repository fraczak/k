#!/usr/bin/env node

import path from "node:path";
import { fileURLToPath } from "node:url";
import { stdin, stdout, stderr, exit } from "node:process";
import {
  Value,
  isProduct,
  isVariant,
  withPattern
} from "../../Value.mjs";
import {
  decodeWire,
  decodeWireLazy,
  encodeToWire
} from "./prefix-codec.mjs";
import { exitOnClosedPipe, isMainEntrypoint, readAll } from "./cli-entry.mjs";
import { patternFromFilter } from "./pattern-k.mjs";

function printUsage(fileName, doc) {
  stdout.write(`Usage: ${fileName} --parse | --print [--trusted]\n\n`);
  if (doc) {
    stdout.write(`${doc.trim()}\n\n`);
  }
  stdout.write(
    "Options:\n" +
    "  --parse      Read external text from stdin, write binary\n" +
    "               pattern+value stream to stdout.\n" +
    "  --print      Read binary pattern+value stream from stdin,\n" +
    "               write external text to stdout.\n" +
    "  --trusted    With --print, trust incoming k-wire payload bits.\n" +
    "  -h, --help   Show this help.\n"
  );
}

function runCodecCLI(metaUrl, codec) {
  if (typeof process === "undefined" || !process.argv) return;
  if (!isMainEntrypoint(metaUrl, process.argv[1])) return;

  const filePath = fileURLToPath(metaUrl);
  const fileName = path.basename(filePath);
  const rawArgs = process.argv.slice(2);

  if (rawArgs.includes("-h") || rawArgs.includes("--help")) {
    printUsage(fileName, codec.doc);
    exit(0);
  }

  const trusted = rawArgs.includes("--trusted");
  const args = rawArgs.filter((arg) => arg !== "--trusted");
  const [mode] = args;

  if (args.length !== 1 || (mode !== "--parse" && mode !== "--print") || (trusted && mode !== "--print")) {
    stderr.write(`Usage: ${fileName} --parse | --print [--trusted]\n`);
    stderr.write("Try '--help' for more information.\n");
    exit(1);
  }

  exitOnClosedPipe();

  (async () => {
    if (mode === "--parse") {
      let parsed;
      if (typeof codec.parse === "function" && codec.parse.length === 0) {
        parsed = codec.parse();
      } else {
        const buf = await readAll(stdin);
        parsed = codec.parse(codec.readBuffer ? buf : buf.toString("utf8"));
      }
      const pattern = parsed?.pattern || codec.pattern || null;
      stdout.write(encodeToWire(parsed, pattern));
    } else {
      const buf = await readAll(stdin);
      if (buf.length === 0) throw new Error("No k-wire input received on stdin");
      const { value } = decodeWire(buf, { trusted });
      const output = codec.print(value);
      stdout.write(Buffer.isBuffer(output) || codec.addNewline === false ? output : `${output}\n`);
    }
  })().catch((err) => {
    stderr.write(`${fileName}: ${err.message || String(err)}\n`);
    exit(1);
  });
}

export {
  Value,
  isProduct,
  isVariant,
  withPattern,
  encodeToWire,
  decodeWire,
  decodeWireLazy,
  isMainEntrypoint,
  runCodecCLI,
  patternFromFilter
};
