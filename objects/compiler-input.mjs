import fs from "node:fs";
import path from "node:path";
import { isFile, readAll } from "../codecs/runtime/cli-entry.mjs";
import {
  compileLibrary,
  compileObjectBuffer,
  decodeObject,
  loadLibrary,
  buildUsePreamble
} from "../object.mjs";

export { readAll };

/** Loads the `--lib` file of a command into `libraries`, which holds at most one. */
export function addLibrary(libraries, libPath, isSource = libPath?.endsWith(".k")) {
  if (!libPath) throw new Error("--lib requires a file argument");
  if (libraries.length > 0) throw new Error("--lib may be specified at most once");
  const content = fs.readFileSync(libPath);
  const library = isSource
    ? compileLibrary(content.toString("utf8"), { source: libPath })
    : decodeObject(content);
  libraries.push(loadLibrary(library));
}

/** The program argument of a command: an object for an object file, otherwise the source text. */
export function readProgram(argument) {
  if (argument == null) throw new Error("Missing script argument");
  if (argument === "-k") {
    throw new Error("-k is no longer supported; pass the source/object file path directly");
  }
  if (!isFile(argument)) return argument;
  const buffer = fs.readFileSync(argument);
  try {
    return decodeObject(buffer);
  } catch {
    return buffer.toString("utf8");
  }
}

export function loadLibraryFromPath(libPath) {
  const ext = path.extname(libPath).toLowerCase();
  if (![".klib", ".ko", ".k"].includes(ext)) throw new Error(`Unsupported library extension: ${ext}`);
  const libraries = [];
  addLibrary(libraries, libPath, ext === ".k");
  return libraries[0];
}

export function parseCompileOptions(args) {
  const libraries = [];
  const useSpecs = [];

  while (args.length > 0) {
    if (args[0] === "--") {
      args.shift();
      break;
    }
    if (args[0] === "--lib") {
      if (libraries.length > 0) {
        throw new Error("--lib may only be specified once");
      }
      args.shift();
      const libPath = args.shift();
      if (!libPath) throw new Error("--lib requires a file argument");
      libraries.push(loadLibraryFromPath(libPath));
    } else if (args[0] === "--use") {
      args.shift();
      const spec = args.shift();
      if (!spec) {
        throw new Error(
          "--use requires a spec argument (name or libname:localname)"
        );
      }
      useSpecs.push(spec);
    } else {
      break;
    }
  }

  return { libraries, useSpecs };
}

export function fileInputType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".ko") return "ko";
  if (ext === ".kvm") return "kvm";
  if (ext === ".klib") return "klib";
  return "source-file";
}

export function resolveProgramInput(args, { allowStdinSource = false } = {}) {
  const inputArg = args.shift() ?? null;
  if (inputArg == null) {
    if (!allowStdinSource) throw new Error("Missing script argument");
    return { kind: "stdin-source", sourceName: "<stdin>" };
  }

  const ext = path.extname(inputArg).toLowerCase();
  if (fs.existsSync(inputArg)) {
    const kind = fileInputType(inputArg);
    return { kind, path: inputArg, sourceName: inputArg };
  }

  if ([".k", ".ko", ".kvm", ".klib"].includes(ext)) {
    throw new Error(`Input file not found: ${inputArg}`);
  }

  return {
    kind: "inline-source",
    source: inputArg,
    sourceName: "<inline>"
  };
}

export { buildUsePreamble };

/** The source text of a program input, or null when the input is a compiled file. */
export async function readSource(input, stdin) {
  switch (input.kind) {
    case "inline-source":
      return input.source;
    case "stdin-source":
      if (!stdin) {
        throw new Error("stdin source requested without a stdin stream");
      }
      return (await readAll(stdin)).toString("utf8");
    case "source-file":
      return fs.readFileSync(input.path, "utf8");
    default:
      return null;
  }
}

export async function compileProgramInputToObject(
  input,
  { libraries = [], useSpecs = [], exportSpecs = [], stdin = null } = {}
) {
  const source = await readSource(input, stdin);
  if (source !== null) {
    return decodeObject(compileObjectBuffer(source, {
      libraries,
      useSpecs: useSpecs.length > 0 ? useSpecs : exportSpecs,
      source: input.sourceName
    }));
  }
  if (input.kind === "ko" || input.kind === "klib") {
    return decodeObject(fs.readFileSync(input.path));
  }
  if (input.kind === "kvm") {
    throw new Error(
      "Input is already lowered to .kvm bytecode; use " +
      "compileLLVMArtifactFromKVM or compileKVMToExecutable."
    );
  }
  throw new Error(`Unsupported input kind: ${input.kind}`);
}

export default {
  buildUsePreamble,
  compileProgramInputToObject,
  fileInputType,
  parseCompileOptions,
  readAll,
  resolveProgramInput
};
