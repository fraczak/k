import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { emitSimpleC } from "./simple-c.mjs";

function findHeaders() {
  const candidates = [
    join(dirname(process.execPath), "..", "include", "node"),
    "/usr/include/node", "/usr/local/include/node"
  ];
  const cache = join(homedir(), ".cache", "node-gyp");
  if (existsSync(cache)) {
    const major = process.versions.node.split(".")[0];
    for (const version of readdirSync(cache)) {
      if (version.startsWith(major + ".")) candidates.push(join(cache, version, "include", "node"));
    }
  }
  const dir = candidates.find(d => existsSync(join(d, "node_api.h")));
  if (!dir) throw new Error("Set NODE_INCLUDE_DIR to the directory containing node_api.h");
  return dir;
}

function load(cSource, {
  compiler = process.env.CC || "clang",
  nodeInclude = process.env.NODE_INCLUDE_DIR || findHeaders()
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "k-simple-"));
  try {
    const source = join(dir, "grammar.c");
    const library = join(dir, "grammar.node");
    const bridge = readFileSync(new URL("./simple-node.c", import.meta.url), "utf8");
    writeFileSync(source, cSource + "\n" + bridge);
    const shared = process.platform === "darwin" ? ["-bundle", "-undefined", "dynamic_lookup"] : ["-shared"];
    execFileSync(compiler, ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", "-fPIC",
      ...shared, "-I", nodeInclude, source, "-o", library]);
    return createRequire(import.meta.url)(library);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Explicit specialization for trusted compiler data. Each call builds one
// native module. All runs use fresh stacks, cursors and output batches.
export function compileNativeGrammars(grammars, options) {
  const { cSource, actions, errors } = emitSimpleC(grammars);
  const execute = load(cSource, options);
  const entries = new Map(grammars.map((grammar, i) => [grammar, i]));
  return function run(grammar, bytes, start, emit) {
    if (!entries.has(grammar)) throw new TypeError("Unknown native grammar");
    if (!(bytes instanceof Uint8Array)) throw new TypeError("Expected packed bytes");
    if (!Number.isSafeInteger(start) || start < 0 || start > bytes.length * 8) {
      throw new RangeError("Invalid bit offset");
    }
    const end = execute(entries.get(grammar), bytes, start, batch => {
      for (const id of batch) emit(actions[id]);
    });
    if (end < 0) throw new TypeError(errors[-end - 1]);
    return end;
  };
}
