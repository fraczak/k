#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { argv, stdin, stdout } from "node:process";
import { fileURLToPath } from "node:url";

import { decodeWire } from "@fraczak/k/backend-api.mjs";
import { runCommand, splitOptions } from "../../../codecs/runtime/cli-entry.mjs";
import { parseCompileOptions, readAll, resolveProgramInput } from "../src/cli.mjs";
import { compileInputToExecutable } from "../src/executable.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function helpText() {
  const prog = argv[1] || "k-llvm.mjs";
  const defaultCache = path.join(os.tmpdir(), "k-llvm-cache");
  return [
    "Compile k source, .ko, or .kvm to native machine code via",
    "LLVM and execute it over a binary pattern+value wire stream.",
    "",
    `Usage: ${prog} [options]`,
    "       ( source-snippet | input-file ) [ input-wire-file ]",
    "",
    "Arguments:",
    "  source-snippet   Inline k source snippet (in the style of k.mjs).",
    "  input-file       Source .k, .ko, .klib, or .kvm file.",
    "  input-wire-file  Optional binary wire input (default: stdin).",
    "",
    "Options:",
    "  --lib file        Load one .klib or .k library before compiling.",
    "  --use spec        Use library alias in scope (repeatable).",
    "                    spec is 'name' or 'libname:localname'.",
    "  --retype rel      Relation to specialize (default: object main).",
    "  --cache-dir path  Directory to store compiled native executables.",
    "  --no-cache        Compile in a temporary directory and discard.",
    "  --opt flag        Clang optimization level (-O0, -O1, -O2, -O3).",
    "  --trusted         Trust incoming k-wire payload bits (still verifies header).",
    "  -h, --help        Show this help.",
    "",
    "Environment Variables:",
    `  K_LLVM_CACHE_DIR  Cache directory (default: ${defaultCache}).`,
    "  K_LLVM_CLANG_OPT  Default Clang optimization flag (default: -O1).",
    "  CLANG, CC         Path to Clang compiler binary (default: clang).",
    "  K_TRACE, TRACE    When '1', output phase tracing to stderr.",
    "",
    "Examples:",
    `  echo '[a,b,c]' | k-parse | ${prog} '.1' | k-print`,
    `  echo '{"x":1,"y":2}' | k-json --parse | \\`,
    `    ${prog} --lib Examples/poly.k --use concat \\`,
    `      's={()xs,()ys}concat; s' | k-json --print`
  ].join("\n");
}

function sha256(parts) {
  const hash = crypto.createHash("sha256");
  for (const part of parts) {
    hash.update(part);
    hash.update("\0");
  }
  return hash.digest("hex");
}

function getBackendFingerprint() {
  const files = [
    "src/llvm.mjs",
    "src/kvm2llvm.mjs",
    "src/executable.mjs",
    "runtime/krt.c",
    "runtime/krt.h"
  ];
  return sha256(files.flatMap((relPath) => [relPath, fs.readFileSync(path.join(root, relPath))])).slice(0, 16);
}

function runNativeExecutable(exePath, inputBuffer, { trusted = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(exePath, trusted ? ["--trusted"] : [], {
      stdio: ["pipe", "pipe", "inherit"]
    });
    const chunks = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.on("error", reject);
    child.on("close", (status) => {
      if (status !== 0) {
        reject(new Error(`${exePath} exited with status ${status}`));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
    child.stdin.end(inputBuffer);
  });
}

async function main(args) {
  const { values, rest: remainingArgs } = splitOptions(args, {
    "--cache-dir": "--cache-dir requires a directory path",
    "--no-cache": null,
    "--trusted": null,
    "--retype": "--retype requires a relation name",
    "--opt": "--opt requires a flag (e.g. -O1)"
  });
  const cacheDir = values["--cache-dir"] || process.env.K_LLVM_CACHE_DIR ||
    path.join(os.tmpdir(), "k-llvm-cache");
  const relation = values["--retype"] ?? null;
  const clangOpt = values["--opt"] || process.env.K_LLVM_CLANG_OPT || "-O1";
  const trusted = values["--trusted"] === true;

  const { libraries, useSpecs } =
    parseCompileOptions(remainingArgs);
  const programInput = resolveProgramInput(remainingArgs);
  const inputWirePath = remainingArgs.shift();
  if (remainingArgs.length > 0) {
    throw new Error(`Unexpected argument: ${remainingArgs[0]}`);
  }

  const inputBuffer = await readAll(
    inputWirePath == null ? stdin : fs.createReadStream(inputWirePath)
  );
  if (inputBuffer.length === 0) {
    throw new Error("No input wire data received on stdin");
  }

  const { pattern: inputEnvelopePattern } = decodeWire(inputBuffer, { trusted });

  const build = (outputPath) => compileInputToExecutable(programInput, outputPath, {
    libraries,
    useSpecs,
    stdin,
    relation,
    inputPattern: inputEnvelopePattern,
    clangOpt
  });
  let exePath;
  let tempExeDir = null;

  if (!values["--no-cache"]) {
    fs.mkdirSync(cacheDir, { recursive: true });
    const key = sha256([
      "k-llvm-runner-v1",
      getBackendFingerprint(),
      relation || "",
      JSON.stringify(inputEnvelopePattern),
      clangOpt,
      JSON.stringify({
        programInput,
        libraries: libraries.map((lib) => Object.keys(lib.rels || {})),
        useSpecs
      })
    ]);
    exePath = path.join(cacheDir, `${key}.exe`);
    if (!fs.existsSync(exePath)) {
      const tmpPath = path.join(cacheDir, `${key}.${process.pid}.tmp`);
      await build(tmpPath);
      fs.renameSync(tmpPath, exePath);
    }
  } else {
    tempExeDir = fs.mkdtempSync(path.join(os.tmpdir(), "k-llvm-run-"));
    exePath = path.join(tempExeDir, "prog.exe");
    await build(exePath);
  }

  try {
    const outputBuffer = await runNativeExecutable(exePath, inputBuffer, { trusted });
    stdout.write(outputBuffer);
  } finally {
    if (tempExeDir) {
      fs.rmSync(tempExeDir, { recursive: true, force: true });
    }
  }
}

await runCommand(helpText, main);
