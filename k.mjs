#!/usr/bin/env node
// !/usr/bin/node --stack-size=8000

import fs from "node:fs";
import { argv, stdin, stdout } from "node:process";
import k from "./index.mjs";
import { DEFAULT_REPL_ENGINE, UVM_FRONTEND_OPTIONS, resolveEngine } from "./repl-engines.mjs";
import { isClosedPlist } from "./ktvm/schema.mjs";
import { splitWireHeaderOnly } from "./ktvm/wire.mjs";
import {
  decodeWire,
  encodeToWire
} from "./codecs/runtime/prefix-codec.mjs";
import {
  compileLibrary,
  compileObject,
  decodeObject,
  objectToFunction,
  loadLibrary
} from "./object.mjs";

const ENGINES = ["js-interpreter", "uvm-wasm", "uvm-native"];

function helpText() {
  const prog = argv[1] || "k.mjs";
  return [
    "Compile and execute a k expression or file over a binary",
    "pattern+value wire stream.",
    "",
    `Usage: ${prog} [options]`,
    "       ( source-snippet | input-file ) [ input-wire-file ]",
    "",
    "Arguments:",
    "  source-snippet   Inline k source snippet.",
    "  input-file       Source .k or executable .ko file.",
    "  input-wire-file  Optional binary wire input (default: stdin).",
    "",
    "Options:",
    "  --lib file       Load one .klib or .k library before compiling.",
    "  --use spec       Use library alias in scope (repeatable).",
    "                   spec is 'name' or 'libname:localname'.",
    `  --engine name    ${DEFAULT_REPL_ENGINE} (default), uvm-native, or js-interpreter.`,
    "  --uvm            Shortcut for --engine=uvm-wasm.",
    "  -h, --help       Show this help.",
    "",
    "Examples:",
    `  echo '"abc"' | k-parse | ${prog} '{.1 0}' | k-print`,
    `  echo '{"x":1,"y":2}' | k-json --parse | \\`,
    `    ${prog} --lib Examples/poly.k --use concat \\`,
    `      's={()xs,()ys}concat; s' | k-json --print`
  ].join("\n");
}

function usage(stream = console.error) {
  stream(helpText());
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      return false;
    }
    throw error;
  }
}

function readProgram(argument) {
  if (!isFile(argument)) return argument;
  const buffer = fs.readFileSync(argument);
  try {
    return decodeObject(buffer);
  } catch {
    return buffer.toString("utf8");
  }
}

function parseArguments(args) {
  const libraries = [];
  const useSpecs = [];
  let engine = null;
  while (args[0]?.startsWith("--")) {
    const flag = args.shift();
    if (flag === "--lib") {
      const libPath = args.shift();
      if (!libPath) throw new Error("--lib requires a file argument");
      if (libraries.length > 0) throw new Error("--lib may be specified at most once");
      const buffer = fs.readFileSync(libPath);
      const library = libPath.endsWith(".k")
        ? compileLibrary(buffer.toString("utf8"), { source: libPath })
        : decodeObject(buffer);
      libraries.push(loadLibrary(library));
    } else if (flag === "--use") {
      const spec = args.shift();
      if (!spec) throw new Error("--use requires a spec argument");
      useSpecs.push(spec);
    } else if (flag === "--uvm") {
      engine = "uvm-wasm";
    } else if (flag === "--engine" || flag.startsWith("--engine=")) {
      const name = flag === "--engine" ? args.shift() ?? "" : flag.slice("--engine=".length);
      engine = resolveEngine(name, ENGINES);
    } else {
      args.unshift(flag);
      break;
    }
  }

  const argument = args.shift();
  if (argument == null) throw new Error("Missing script argument");
  if (argument === "-k") {
    throw new Error("-k is no longer supported; pass the source/object file path directly");
  }
  const inputPath = args.shift();
  return { program: readProgram(argument), inputPath, engine, libraries, useSpecs };
}

function executeInterpreter(executable, inputWire) {
  const result = executable(decodeWire(inputWire).value);
  if (result === undefined) {
    throw new Error("k expression evaluated to undefined; cannot encode undefined output value");
  }
  return encodeToWire(result, result.pattern);
}

async function executeUVM(object, inputWire, inputPattern, target) {
  const { compileUVMTarget } = await import("./uvm/index.mjs");
  const runner = await compileUVMTarget(object, inputPattern, { target, ...UVM_FRONTEND_OPTIONS });
  try {
    const result = await runner.execute(inputWire);
    return result.wire;
  } finally {
    await runner.close();
  }
}

async function main(args) {
  if (args.includes("-h") || args.includes("--help")) {
    usage(console.log);
    return;
  }

  let engine, explicitEngine, inputPath, executable;
  try {
    const options = parseArguments(args);
    const { program, libraries, useSpecs } = options;
    ({ inputPath } = options);
    engine = options.engine ?? DEFAULT_REPL_ENGINE;
    explicitEngine = options.engine != null;
    if (engine === "js-interpreter") {
      executable = typeof program === "string"
        ? k.compile(program, { libraries, useSpecs })
        : objectToFunction(program);
    } else {
      executable = typeof program === "string"
        ? compileObject(program, { libraries, useSpecs })
        : program;
    }
  } catch (error) {
    console.error(error);
    usage();
    process.exitCode = 255;
    return;
  }

  const inputStream = inputPath == null ? stdin : fs.createReadStream(inputPath);
  const chunks = [];
  for await (const chunk of inputStream) chunks.push(chunk);
  const inputWire = Buffer.concat(chunks);
  if (engine === "js-interpreter") {
    stdout.write(executeInterpreter(executable, inputWire));
  } else {
    const { plist } = splitWireHeaderOnly(inputWire);
    if (!explicitEngine && !isClosedPlist(plist)) {
      stdout.write(executeInterpreter(objectToFunction(executable), inputWire));
    } else {
      const target = engine === "uvm-native" ? "llvm" : "wasm";
      const wire = await executeUVM(executable, inputWire, plist, target);
      if (wire !== null) {
        stdout.write(wire);
      } else if (!explicitEngine) {
        stdout.write(executeInterpreter(objectToFunction(executable), inputWire));
      } else {
        throw new Error("k expression failed in UVM (undefined result)");
      }
    }
  }
}

main(argv.slice(2)).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
