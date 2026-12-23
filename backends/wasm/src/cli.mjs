import fs from "node:fs";
import path from "node:path";

import {
  buildUsePreamble,
  loadLibraryFromPath,
  parseCompileOptions,
  readAll,
  readSource,
  resolveProgramInput as resolveInput
} from "../../../objects/compiler-input.mjs";
import { decodeObject } from "@fraczak/k/backend-api.mjs";
import {
  compileWasmArtifact,
  compileWasmArtifactFromKVM,
  compileWasmArtifactFromObject
} from "./wasm.mjs";

function resolveProgramInput(args, { allowStdinSource = false } = {}) {
  const [inputArg = ""] = args;
  if (path.extname(inputArg).toLowerCase() === ".wasm" && !fs.existsSync(inputArg)) {
    throw new Error(`Input file not found: ${inputArg}`);
  }
  const input = resolveInput(args, { allowStdinSource });
  if (input.kind === "klib") {
    throw new Error(
      "Cannot compile a .klib library to WebAssembly without a main " +
        "relation; load it with --lib."
    );
  }
  return input;
}

async function compileProgramInput(
  input,
  {
    libraries = [],
    useSpecs = [],
    exportSpecs = [],
    stdin = null,
    inputEnvelopePattern = null
  } = {}
) {
  const source = await readSource(input, stdin);
  if (source !== null) {
    return compileWasmArtifact(source, {
      libraries,
      use: useSpecs.length > 0 ? useSpecs : exportSpecs,
      source: input.sourceName,
      inputEnvelopePattern
    });
  }

  if (input.kind === "ko") {
    const obj = decodeObject(fs.readFileSync(input.path));
    return compileWasmArtifactFromObject(obj, {
      inputEnvelopePattern
    });
  }

  if (input.kind === "kvm") {
    const kvm = JSON.parse(fs.readFileSync(input.path, "utf8"));
    return compileWasmArtifactFromKVM(kvm);
  }

  throw new Error(`Unsupported input kind: ${input.kind}`);
}

export {
  buildUsePreamble,
  compileProgramInput,
  loadLibraryFromPath,
  parseCompileOptions,
  readAll,
  resolveProgramInput
};
