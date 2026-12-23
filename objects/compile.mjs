#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { argv, stdin } from "node:process";
import { readAll, runCommand, writeOutput } from "../codecs/runtime/cli-entry.mjs";
import {
  compileObjectBuffer,
  compileLibraryBuffer,
  decodeObject,
  loadLibrary
} from "../object.mjs";
import { objectToKVMArtifact } from "../kvm.mjs";
import { addLibrary } from "./compiler-input.mjs";

function helpText() {
  const prog = argv[1] || "compile.mjs";
  return [
    "Compile k source, .ko, or .klib into .ko, .klib, or .kvm output.",
    "Output format is inferred from the output extension or --format.",
    "",
    `Usage: ${prog} [options]`,
    "       [source-snippet | input-file [output-file]]",
    "",
    "Arguments:",
    "  source-snippet   Inline k source, in the same style as k.mjs.",
    "  input-file       Source .k, .ko, or .klib file.",
    "                   Reads UTF-8 source from stdin when omitted.",
    "  output-file      Output path (.ko, .klib, or .kvm).",
    "                   Writes to stdout when omitted.",
    "",
    "Options:",
    "  -o, --output path  Specify output file path explicitly.",
    "  --format fmt       Output format: ko, klib, or kvm.",
    "                     Overrides extension detection.",
    "  --lib file         Load one .klib or .k library before compiling.",
    "  --use spec         Use library alias in scope (repeatable).",
    "                     spec is 'name' or 'libname:localname'.",
    "  -h, --help         Show this help.",
    "",
    "Existing input paths are read as files. A non-existing input with",
    ".k, .ko, or .klib extension is reported as missing; otherwise it is",
    "compiled as inline k source.",
    "",
    ".kvm is a polymorphic kVM template artifact (layer: KVM-P).",
    "A .klib input can only be copied to .klib output.",
    "",
    "Examples:",
    `  ${prog} 'x = |x; x x'`,
    `  ${prog} program.k -o program.ko`,
    `  ${prog} program.k program.klib`,
    `  ${prog} program.k program.kvm`,
    `  ${prog} --lib core.klib --use add program.k program.ko`
  ].join("\n");
}

const FORMATS = ["ko", "klib", "kvm"];

function extension(filePath) {
  return path.extname(filePath).toLowerCase().slice(1);
}

function resolveInput(inputArg) {
  if (inputArg == null) {
    return { type: "k", sourceName: "<stdin>", read: () => readAll(stdin) };
  }

  const type = extension(inputArg);
  const isKnownType = ["k", "ko", "klib"].includes(type);
  if (fs.existsSync(inputArg)) {
    return { type: isKnownType ? type : "k", sourceName: inputArg, read: () => fs.readFileSync(inputArg) };
  }
  if (isKnownType) {
    throw new Error(`Input file not found: ${inputArg}`);
  }
  return { type: "k", sourceName: "<inline>", read: () => inputArg };
}

function objectToKVM(object) {
  return JSON.stringify(objectToKVMArtifact(object), null, 2) + "\n";
}

function convertObject(buffer, type, format) {
  const object = decodeObject(buffer);
  if (type === "klib") loadLibrary(object); // rejects an executable
  if (type === format) return buffer;
  if (type === "ko" && format === "kvm") return objectToKVM(object);
  if (type === "ko") {
    throw new Error("Cannot produce .klib from .ko; provide .k source instead.");
  }
  throw new Error(format === "kvm"
    ? "Cannot produce .kvm from .klib alone; use a .ko or .k input."
    : "Cannot produce .ko from .klib without a main expression; provide .k source instead.");
}

function compileSource(source, format, options) {
  if (format === "klib") return compileLibraryBuffer(source, options);
  const buffer = compileObjectBuffer(source, options);
  return format === "ko" ? buffer : objectToKVM(decodeObject(buffer));
}

await runCommand(helpText, async (args) => {
  const libraries = [];
  const useSpecs = [];
  let format = null;
  let explicitOutput = null;

  while (args[0]?.startsWith("-")) {
    const option = args.shift();
    if (option === "--") break;
    if (option === "-o" || option === "--output") {
      explicitOutput = args.shift();
      if (!explicitOutput) {
        throw new Error("-o/--output requires a file argument");
      }
    } else if (option === "--lib") {
      addLibrary(libraries, args[0], extension(args[0] ?? "") === "k");
      args.shift();
    } else if (option === "--use") {
      const spec = args.shift();
      if (!spec) throw new Error("--use requires a spec argument (name or libname:localname)");
      useSpecs.push(spec);
    } else if (option === "--format") {
      format = args.shift();
      if (!FORMATS.includes(format))
        throw new Error(`Unknown format: ${format}. Use ko, klib, or kvm.`);
    } else {
      throw new Error(`Unknown option: ${option}`);
    }
  }

  const [inputArg, positionalOutput] = args;
  if (args.length > 2) {
    throw new Error(`Unexpected argument: ${args[2]}`);
  }

  const outputPath = explicitOutput || positionalOutput || null;
  if (!format) {
    const type = extension(outputPath ?? "");
    format = FORMATS.includes(type) ? type : "ko";
  }
  const input = resolveInput(inputArg || null);
  const content = await input.read();
  writeOutput(outputPath, input.type === "k"
    ? compileSource(content.toString("utf8"), format, { source: input.sourceName, libraries, useSpecs })
    : convertObject(content, input.type, format));
}, { stack: false, helpOnError: true });
