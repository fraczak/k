#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { argv, exit, stdin, stdout } from "node:process";

import { annotate, parse } from "./index.mjs";
import run, { constrainWithPattern, run_rel } from "./run.mjs";
import {
  compilePolymorphicKVMWasm, compileWasmArtifactFromObject, instantiateWasmArtifact, KVMWasmRelationFailure
} from "./backends/wasm/src/wasm.mjs";
import { compileObjectToKTVMWasm, instantiateKTVMWasm } from "./ktvm/wasm/index.mjs";
import { KTVMSchemaError } from "./ktvm/ast.mjs";
import { relationBoundaryPropertyList, relationPatternPropertyList, specializeObjectRelations } from "./kir.mjs";
import { compareLabels, isClosedPlist } from "./ktvm/schema.mjs";
import { decodeEnvelopedWireToValue, encodeValueToEnvelopedWire } from "./ktvm/wire.mjs";
import {
  DEFAULT_REPL_ENGINE, REPL_ENGINES, REPL_ENGINE_ALIASES, REPL_ENGINE_NAMES,
  resolveEngine
} from "./repl-engines.mjs";
import { exportPatternGraph } from "./codecs/runtime/codec.mjs";
import { encodeToWire } from "./codecs/runtime/prefix-codec.mjs";
import { UnsupportedPolymorphicRelationError } from "./codecs/runtime/polymorphic-wire.mjs";
import { patternToPropertyList } from "./codecs/runtime/pattern-json.mjs";
import codes from "./codes.mjs";
import { Value, isProduct, isVariant, withPattern } from "./Value.mjs";
import { patternFromFilter } from "./codecs/runtime/pattern-k.mjs";
if (typeof globalThis !== "undefined") {
  globalThis.Value = Value;
  globalThis.isProduct = isProduct;
  globalThis.isVariant = isVariant;
  globalThis.patternFromFilter = patternFromFilter;
}
import {
  patternGraphToCanonical,
  patterns2filters,
  prettyCode,
  prettyFilter
} from "./pretty.mjs";
import {
  canonicalBoundaryFilterSources,
  instantiateCanonicalFilter,
  resolvePatternCanonicalInfo as canonicalPatternInfo
} from "./canonical-pattern.mjs";
import {
  buildRelTypeDerivations,
  compileObject,
  compileLibrary,
  decodeLibrary,
  encodeObject,
  encodeLibrary,
  hydrateObject,
  loadLibrary,
  prettyRelation
} from "./object.mjs";
import {
  propertyListToFilter,
  valueToK,
  valueWithEnvelopeToK
} from "./codecs/runtime/show-value.mjs";
import {
  codecNames,
  codeHashToPattern,
  listCodecs,
  loadCodecModule,
  registerCodec,
  resolveCodec,
  unregisterCodec,
  closedPatternToCodeHash,
  valueForPattern,
  ensureEnveloped
} from "./repl-codecs.mjs";

const NAME_RE = /^[a-zA-Z0-9_+-][a-zA-Z0-9_?!+-]*$/;
const COMMAND_NAMES = [
  "help", "rel", "pattern", "pat", "patterns", "pats",
  "all-patterns", "all-pat",
  "codecs", "rels", "codec", "input", "reset", "klib", "ko", "load",
  "engine", "limit",
  "max-pat-length", "maxPatLength",
  "quit", "exit"
];
const CODEC_COMMAND_NAMES = ["load", "unload", "list"];
const PATH_COMMANDS = new Set(["klib", "ko", "load"]);
const INPUT_TYPE_NAME = "__input__";
const initialCodes = codes.dump();
const MAX_POLYMORPHIC_RUNNERS = 8;
const KTVM_REPL_QUOTA = {
  maxSteps: 1_000_000_000,
  maxNodes: 2_000_000,
  maxBitDequeBytes: 256 * 1024 * 1024
};

function formatDuration(ms) {
  if (ms < 1000) {
    return `${ms < 10 ? ms.toFixed(1) : Math.round(ms)}ms`;
  }
  return `${(ms / 1000).toFixed(2)}s`;
}

function cloneJSON(value) {
  return JSON.parse(JSON.stringify(value));
}

function emptyValue() {
  return Value.product({}, [["closed-product", []]]);
}

function createState(options = {}) {
  codes.load(cloneJSON(initialCodes));
  const engine = resolveEngine(options.engine || DEFAULT_REPL_ENGINE);
  return {
    engine,
    codes: codes.dump(),
    rels: {},
    relAliases: {},
    patternAliases: {},
    typeAliases: {},
    patterns: {},
    codecs: {},
    loadedFiles: new Set(),
    pendingInput: null,
    polymorphicRunners: new Map(),
    meta: {},
    value: emptyValue(),
    lastResult: null,
    lastMain: null,
    lastTiming: null,
    showTiming: true,
    printLimit: options.printLimit ?? Infinity,
    maxPatLength: options.maxPatLength ?? 45
  };
}

function stateLibrary(state) {
  return {
    format: "k-object",
    codes: state.codes,
    rels: state.rels,
    relAlias: state.relAliases,
    patternAlias: state.patternAliases || {},
    patterns: state.patterns,
    meta: state.meta,
    main: null
  };
}

function restoreCodes(state) {
  codes.load(state.codes);
}

function aliasLine(kind, name, hash) {
  if (!NAME_RE.test(name)) return null;
  const body = hash.startsWith("@") ? hash.slice(1) : hash;
  return `${name} = @${body};`;
}

function shouldOmitAlias(name, omit) {
  if (!omit) return false;
  if (omit instanceof Set) return omit.has(name);
  if (typeof omit === "string") return name === omit;
  return false;
}

function aliasPreamble(state, omit = null) {
  const lines = [];
  for (const [name, hash] of Object.entries(state.relAliases).sort()) {
    if (!shouldOmitAlias(name, omit)) {
      lines.push(aliasLine("rel", name, hash));
    }
  }
  for (const [name, hash] of Object.entries(
    state.patternAliases || {}
  ).sort()) {
    if (
      name.startsWith("@") ||
      name === hash ||
      shouldOmitAlias(name, omit)
    ) {
      continue;
    }
    const pat = state.patterns?.[name] || state.patterns?.[hash];
    const params = pat?.params || [];
    const paramStr =
      params.length > 0 ? `[${params.join(", ")}]` : "[]";
    const body = hash.startsWith("@") ? hash.slice(1) : hash;
    const info = resolvePatternCanonicalInfo(state, name, pat);
    const args = info?.aliasArgs || pat?._aliasArgs || params;
    const argStr =
      args && args.length > 0 ? `[${args.join(", ")}]` : paramStr;
    lines.push(`${name}${paramStr} = @${body}${argStr};`);
  }
  return lines.filter(Boolean).join("\n");
}

function preambleLineCount(preamble) {
  if (!preamble) return 0;
  return preamble.split("\n").length;
}

function remapLineNumber(line, offset) {
  return Math.max(1, line - offset);
}

function remapDiagnosticMessage(message, lineOffset) {
  if (!lineOffset) return message;

  let rewritten = message.replace(
    /\(lines (\d+):(\d+)(?:\.\.\.(\d+):(\d+))?\)/g,
    (_, startLine, startCol, endLine, endCol) => {
      const remStart = remapLineNumber(Number(startLine), lineOffset);
      if (endLine != null && endCol != null) {
        const remEnd = remapLineNumber(Number(endLine), lineOffset);
        return `(lines ${remStart}:${startCol}...${remEnd}:${endCol})`;
      }
      return `(lines ${remStart}:${startCol})`;
    }
  );

  rewritten = rewritten.replace(
    /(?:Parse|Lexical) error on line (\d+):/g,
    (_, line) =>
      `Parse error on line ${remapLineNumber(Number(line), lineOffset)}:`
  );

  rewritten = rewritten.replace(
    /(?<!\()lines (\d+):(\d+)\.\.\.(\d+):(\d+)/g,
    (_, startLine, startCol, endLine, endCol) => {
      const remStart = remapLineNumber(Number(startLine), lineOffset);
      const remEnd = remapLineNumber(Number(endLine), lineOffset);
      return `lines ${remStart}:${startCol}...${remEnd}:${endCol}`;
    }
  );

  return rewritten;
}

function remapError(error, lineOffset) {
  if (!lineOffset || !error?.message) return error;
  const remapped = new Error(remapDiagnosticMessage(error.message, lineOffset));
  remapped.name = error.name;
  if (error.stack) {
    remapped.stack = error.stack.replace(error.message, remapped.message);
  }
  if ("cause" in error) remapped.cause = error.cause;
  return remapped;
}

function compileWithOptionalIdentity(source, options) {
  try {
    return hydrateObject(compileLibrary(source, options));
  } catch (error) {
    if (!/got 'EOF'|Expecting/.test(error.message)) throw error;
    return hydrateObject(compileLibrary(`${ensureSemicolon(source)}\n()`, options));
  }
}

function annotateWithOptionalIdentity(source, options) {
  try {
    return annotate(source, options);
  } catch (error) {
    if (!/got 'EOF'|Expecting/.test(error.message)) throw error;
    return annotate(`${ensureSemicolon(source)}\n()`, options);
  }
}

function mergeMeta(state, meta = {}) {
  for (const [hash, entry] of Object.entries(meta)) {
    const origins = entry?.origins || [];
    const entryType = entry?.type;
    if (!state.meta[hash]) state.meta[hash] = { type: entryType, origins: [] };
    if (state.meta[hash].type == null && entryType != null) state.meta[hash].type = entryType;
    state.meta[hash].origins.push(...origins.map((origin) => ({ ...origin })));
  }
}

function rememberOrigin(state, hash, name, type, source = "<repl>") {
  if (!state.meta[hash]) state.meta[hash] = { type, origins: [] };
  if (state.meta[hash].type == null) state.meta[hash].type = type;
  const existing = state.meta[hash].origins.find((origin) =>
    origin.name === name
  );
  if (!existing) {
    state.meta[hash].origins.push({
      source,
      name,
      compiledAt: new Date().toISOString()
    });
  }
}

function recoverAliasesFromMeta(state, lib) {
  for (const [hash, entry] of Object.entries(lib.meta || {})) {
    for (const origin of entry?.origins || []) {
      if (!origin?.name || !NAME_RE.test(origin.name)) continue;
      const type = entry?.type;
      if (
        type === "code" ||
        (!type && hash in state.codes && !(hash in state.rels))
      ) {
        state.typeAliases[origin.name] = hash;
      } else if (type === "pattern") {
        state.patternAliases[origin.name] = hash;
        if (!state.patterns[origin.name] && state.patterns[hash]) {
          const canonPat = state.patterns[hash];
          state.patterns[origin.name] = {
            params: origin.params || [],
            filter: canonPat.filter,
            _canonical: hash,
            _canonicalDef: canonPat._canonicalDef,
            _canonicalParams: origin.params || [],
            _graphParams: entry.params || canonPat._graphParams || [],
            _aliasArgs: origin.aliasArgs || origin.params || [],
            _canonicalFilterAst:
              canonPat._canonicalFilterAst || canonPat.filter
          };
        }
      } else if (type === "rel" || hash in state.rels) {
        state.relAliases[origin.name] = hash;
      }
    }
  }
}

function mergeLibrary(state, lib, source = "<load>", options = {}) {
  const loadAliases = options.loadAliases ?? true;
  state.codes = { ...state.codes, ...(lib.codes || {}) };
  state.rels = { ...state.rels, ...(lib.rels || {}) };
  state.patterns = {
    ...state.patterns,
    ...(lib.patterns || lib.sourceDefs?.patterns ||
      lib.defs?.patterns || {})
  };
  mergeMeta(state, lib.meta);

  if (loadAliases) {
    state.relAliases = { ...state.relAliases, ...(lib.relAlias || {}) };
    for (const [name, hash] of Object.entries(lib.relAlias || {})) {
      if (
        name !== "__main__" &&
        NAME_RE.test(name) &&
        hash in state.rels
      ) {
        state.relAliases[name] = hash;
        rememberOrigin(state, hash, name, "rel", source);
      }
    }
    for (const [name, hash] of Object.entries(lib.patternAlias || {})) {
      if (NAME_RE.test(name)) {
        state.patternAliases[name] = hash;
        rememberOrigin(state, hash, name, "pattern", source);
      }
    }
    recoverAliasesFromMeta(state, lib);
    if (state.typeAliases.string && !state.typeAliases.utf8) {
      state.typeAliases.utf8 = state.typeAliases.string;
    } else if (state.typeAliases.utf8 && !state.typeAliases.string) {
      state.typeAliases.string = state.typeAliases.utf8;
    }
    if (state.typeAliases.float64 && !state.typeAliases.ieee) {
      state.typeAliases.ieee = state.typeAliases.float64;
    } else if (state.typeAliases.ieee && !state.typeAliases.float64) {
      state.typeAliases.float64 = state.typeAliases.ieee;
    }
  }
  restoreCodes(state);
}

function reachableRelations(rels, roots) {
  const reachable = new Set();
  const queue = [...roots];

  function walkExp(exp) {
    if (!exp) return;
    switch (exp.op) {
      case "ref":
        if (exp.ref in rels && !reachable.has(exp.ref)) queue.push(exp.ref);
        break;
      case "comp":
        exp.comp.forEach(walkExp);
        break;
      case "union":
        exp.union.forEach(walkExp);
        break;
      case "product":
        exp.product.forEach(({ exp: child }) => walkExp(child));
        break;
    }
  }

  while (queue.length > 0) {
    const hash = queue.shift();
    if (reachable.has(hash) || !(hash in rels)) continue;
    reachable.add(hash);
    walkExp(rels[hash].def);
  }

  return Object.fromEntries(
    Object.entries(rels).filter(([hash]) => reachable.has(hash))
  );
}

function savedLibrary(state) {
  const meta = cloneJSON(state.meta);
  const now = new Date().toISOString();
  for (const [name, hash] of Object.entries(state.typeAliases)) {
    if (!meta[hash]) meta[hash] = { type: "code", origins: [] };
    if (meta[hash].type == null) meta[hash].type = "code";
    if (!meta[hash].origins.some((o) => o.name === name)) {
      meta[hash].origins.push({
        source: "<repl>",
        name,
        compiledAt: now
      });
    }
  }
  for (const [name, hash] of Object.entries(state.relAliases)) {
    if (!meta[hash]) meta[hash] = { type: "rel", origins: [] };
    if (meta[hash].type == null) meta[hash].type = "rel";
    if (!meta[hash].origins.some((o) => o.name === name)) {
      meta[hash].origins.push({
        source: "<repl>",
        name,
        compiledAt: now
      });
    }
  }
  for (const [name, hash] of Object.entries(
    state.patternAliases || {}
  )) {
    const pat = state.patterns?.[name] || state.patterns?.[hash];
    const info = resolvePatternCanonicalInfo(state, name, pat);
    if (!meta[hash]) {
      meta[hash] = {
        type: "pattern",
        params: info.canonicalParams || pat?.params || [],
        origins: []
      };
    }
    if (meta[hash].type == null) meta[hash].type = "pattern";
    if (!meta[hash].params && info.canonicalParams) {
      meta[hash].params = info.canonicalParams;
    }
    const existing = meta[hash].origins.find((o) => o.name === name);
    if (!existing) {
      meta[hash].origins.push({
        source: "<repl>",
        name,
        params: pat?.params || [],
        aliasArgs: info.aliasArgs || pat?.params || [],
        compiledAt: now
      });
    } else {
      if (!existing.params && pat?.params) {
        existing.params = pat.params;
      }
      if (!existing.aliasArgs && info.aliasArgs) {
        existing.aliasArgs = info.aliasArgs;
      }
    }
  }
  const rels = reachableRelations(state.rels, Object.values(state.relAliases));
  const storedHashes = new Set([
    ...Object.keys(state.codes),
    ...Object.keys(rels),
    ...Object.values(state.patternAliases || {})
  ]);
  return {
    format: "k-object",
    codes: state.codes,
    rels,
    relAlias: state.relAliases,
    patternAlias: state.patternAliases || {},
    compileStats: { sccs: [], sccCount: 0 },
    patterns: state.patterns || {},
    meta: Object.fromEntries(
      Object.entries(meta).filter(([hash]) => storedHashes.has(hash))
    ),
    main: null
  };
}

function executableObject(state, mainExpression) {
  const main = (mainExpression || state.lastMain || "").trim();
  if (!main) {
    throw new Error(
      ":ko file expr requires a main expression unless one has " +
      "already been evaluated or defined"
    );
  }

  restoreCodes(state);
  const preamble = aliasPreamble(state);
  try {
    return compileObject([preamble, main].filter(Boolean).join("\n"), {
      source: "<repl>",
      libraries: [stateLibrary(state)],
      patterns: state.patterns
    });
  } catch (error) {
    throw remapError(error, preambleLineCount(preamble));
  } finally {
    restoreCodes(state);
  }
}

function resolveRel(state, name) {
  const hash = state.relAliases[name] || (name.startsWith("@") ? name : null);
  return hash ? { hash, rel: state.rels[hash] } : { hash: null, rel: null };
}

function listAliases(aliases) {
  const entries = Object.entries(aliases).sort(([a], [b]) =>
    a.localeCompare(b)
  );
  if (entries.length === 0) return "(none)";
  return entries.map(([name, hash]) => `${name} = ${hash}`).join("\n");
}

function resolvePatternCanonicalInfo(state, name, pat) {
  if (!state || !pat) return { hash: null, def: null, params: null };
  const res = canonicalPatternInfo(name, pat, {
    libraries: [stateLibrary(state)],
    patterns: state.patterns
  });
  state.codes = codes.dump();
  return res;
}

function resolvePatternCanonicalName(state, name, pat) {
  return resolvePatternCanonicalInfo(state, name, pat).hash;
}

function prettyPattern(name, pat, state = null) {
  const info = resolvePatternCanonicalInfo(state, name, pat);
  const isHash = typeof name === "string" && name.startsWith("@");

  const paramList =
    isHash && (info.canonicalParams || pat?.params)
      ? (info.canonicalParams || pat.params)
      : (pat?.params || info.params || []);
  const params = paramList.join(", ");

  const aliasArgs = info.aliasArgs || pat?.params || [];
  const canonicalAst =
    info.canonicalFilterAst ||
    (info.hash ? state?.patterns?.[info.hash]?._canonicalFilterAst : null);
  const canonicalParams =
    info.canonicalParams ||
    (info.hash ? state?.patterns?.[info.hash]?._graphParams : null) ||
    [];

  let filterStr;
  if (isHash) {
    filterStr =
      info.def || (pat?.filter ? prettyFilter(pat.filter) : "()");
  } else if (canonicalAst) {
    filterStr = prettyFilter(
      instantiateCanonicalFilter(canonicalAst, canonicalParams, aliasArgs)
    );
  } else {
    filterStr =
      info.def || (pat?.filter ? prettyFilter(pat.filter) : "()");
  }

  const argStr = aliasArgs.join(", ");
  const suffix =
    info.hash && !isHash ? `  -- ${info.hash}[${argStr}]` : "";
  return `${name}[${params}] = ${filterStr};${suffix}`;
}

function listPatternAliases(state) {
  const aliases = [];
  const names = [
    ...new Set([
      ...Object.keys(state?.patternAliases || {}),
      ...Object.keys(state?.patterns || {})
    ])
  ].filter((name) => !name.startsWith("@")).sort();

  for (const name of names) {
    const pat =
      state?.patterns?.[name] ||
      (state?.patternAliases?.[name]
        ? state?.patterns?.[state.patternAliases[name]]
        : null);
    const info = resolvePatternCanonicalInfo(state, name, pat);
    const hash =
      info?.hash || state?.patternAliases?.[name] || null;
    if (!hash) continue;
    const formalParams = pat?.params || [];
    const paramStr =
      formalParams.length > 0
        ? `[${formalParams.join(",")}]`
        : "[]";
    const args = info?.aliasArgs || formalParams;
    const argStr =
      args.length > 0
        ? `[${args.join(",")}]`
        : "[]";
    aliases.push(`${name}${paramStr} = ${hash}${argStr}`);
  }
  if (aliases.length === 0) return "(none)";
  return aliases.join("\n");
}

function collectRelFilterPairs(exp, pairs = []) {
  if (!exp) return pairs;
  switch (exp.op) {
    case "filter":
      if (exp.patterns?.length >= 2) {
        pairs.push([exp.patterns[0], exp.patterns[1]]);
      }
      break;
    case "comp":
      exp.comp.forEach((child) => collectRelFilterPairs(child, pairs));
      break;
    case "union":
      exp.union.forEach((child) => collectRelFilterPairs(child, pairs));
      break;
    case "product":
      exp.product.forEach(({ exp: child }) =>
        collectRelFilterPairs(child, pairs)
      );
      break;
  }
  return pairs;
}

function registerRelationPatterns(state) {
  if (!state?.rels) return;
  if (!state.patterns) state.patterns = {};
  const rels = reachableRelations(
    state.rels,
    Object.values(state.relAliases || {})
  );
  let registeredAny = false;
  for (const rel of Object.values(rels)) {
    if (rel._patternsRegistered) continue;
    if (rel.typePatternGraph && rel.def?.patterns?.length >= 2) {
      const pairs = [
        [rel.def.patterns[0], rel.def.patterns[1]],
        ...collectRelFilterPairs(rel.def)
      ];
      for (const pair of pairs) {
        canonicalBoundaryFilterSources(rel.typePatternGraph, pair, {
          libraries: [stateLibrary(state)],
          patterns: state.patterns,
          registerPatterns: state.patterns,
          maxPatLength: state.maxPatLength
        });
      }
      registeredAny = true;
    }
    Object.defineProperty(rel, "_patternsRegistered", {
      value: true,
      configurable: true
    });
  }
  if (registeredAny) {
    state.codes = codes.dump();
  }
}

function listAllPatterns(state) {
  registerRelationPatterns(state);
  const byHash = new Map();
  const names = [
    ...new Set([
      ...Object.keys(state?.patternAliases || {}),
      ...Object.keys(state?.patterns || {})
    ])
  ].filter((name) => !name.startsWith("@")).sort();

  for (const name of names) {
    const pat =
      state?.patterns?.[name] ||
      (state?.patternAliases?.[name]
        ? state?.patterns?.[state.patternAliases[name]]
        : null);
    const info = resolvePatternCanonicalInfo(state, name, pat);
    const hash =
      info?.hash || state?.patternAliases?.[name] || null;
    if (!hash) continue;
    const canonicalPat = state?.patterns?.[hash];
    if (!byHash.has(hash)) {
      const canonicalParams =
        info?.canonicalParams ||
        canonicalPat?._graphParams ||
        canonicalPat?.params ||
        state?.meta?.[hash]?.params ||
        [];
      const def =
        info?.def ||
        canonicalPat?._canonicalDef ||
        (canonicalPat?.filter ? prettyFilter(canonicalPat.filter) : "()");
      byHash.set(hash, { canonicalParams, def, aliases: [] });
    }
    const formalParams = pat?.params || [];
    const paramStr =
      formalParams.length > 0
        ? `[${formalParams.join(",")}]`
        : "[]";
    const args = info?.aliasArgs || formalParams;
    const argStr =
      args.length > 0
        ? `[${args.join(",")}]`
        : "[]";
    byHash.get(hash).aliases.push(`${name}${paramStr} = @${argStr}`);
  }

  for (const [key, pat] of Object.entries(state?.patterns || {})) {
    if (!key.startsWith("@") || byHash.has(key)) continue;
    const info = resolvePatternCanonicalInfo(state, key, pat);
    const canonicalParams =
      info?.canonicalParams ||
      pat?._graphParams ||
      pat?.params ||
      state?.meta?.[key]?.params ||
      [];
    const def =
      info?.def ||
      pat?._canonicalDef ||
      (pat?.filter ? prettyFilter(pat.filter) : "()");
    byHash.set(key, { canonicalParams, def, aliases: [] });
  }

  if (byHash.size === 0) return "(none)";
  const lines = [];
  for (const hash of [...byHash.keys()].sort()) {
    const { canonicalParams, def, aliases } = byHash.get(hash);
    const paramStr =
      canonicalParams.length > 0
        ? `[${canonicalParams.join(",")}]`
        : "[]";
    const suffix =
      aliases.length > 0 ? `  -- ${aliases.join(", ")}` : "";
    lines.push(`${hash}${paramStr} = ${def};${suffix}`);
  }
  return lines.join("\n");
}

function listPatterns(stateOrPatterns) {
  if (
    stateOrPatterns &&
    (stateOrPatterns.patterns || stateOrPatterns.patternAliases)
  ) {
    return listPatternAliases(stateOrPatterns);
  }
  return listPatternAliases({ patterns: stateOrPatterns || {} });
}

function formatCodecOutput(output) {
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(output)) return output.toString("utf8");
  if (typeof Uint8Array !== "undefined" && output instanceof Uint8Array) return new TextDecoder().decode(output);
  return String(output);
}

function printValue(value, state = null) {
  const limit = state?.printLimit ?? Infinity;
  const lines = [valueWithEnvelopeToK(value, limit)];
  if (!state || value === undefined) return lines[0];

  const store = state.codecs || {};
  for (const codec of Object.values(store)) {
    if (typeof codec.print !== "function") continue;
    try {
      const output = codec.print(value, { state });
      if (output != null) {
        let text = formatCodecOutput(output);
        if (Number.isFinite(limit) && text.length > limit) {
          text = text.slice(0, limit) + "...";
        }
        lines.push(`${codec.name}: ${text}`);
      }
    } catch {
      // Codec cannot format this value; silently skip
    }
  }
  return lines.join("\n");
}

function commitResult(state, result, lastMain) {
  if (result !== undefined) {
    state.value = result;
    state.lastMain = lastMain;
    state.lastResult = result;
  }
  return [printValue(result, state)];
}

function userDefinedNames(source) {
  let parsed;
  try {
    parsed = parse(source);
  } catch (error) {
    if (!/got 'EOF'|Expecting/.test(error.message)) throw error;
    parsed = parse(`${source}\n()`);
  }

  return {
    typeNames: Object.keys(parsed.defs.codes).filter((name) =>
      NAME_RE.test(name) && !name.startsWith("@") && !name.startsWith(":")
    ),
    relNames: Object.keys(parsed.defs.rels).filter((name) =>
      NAME_RE.test(name) && !name.startsWith("@") && name !== "__main__"
    ),
    patternNames: Object.keys(parsed.defs.patterns || {}).filter(
      (name) =>
        (NAME_RE.test(name) && !name.startsWith("@")) ||
        (name.startsWith("@") && NAME_RE.test(name.slice(1)))
    )
  };
}

function definedNamesInSource(source) {
  try {
    const { relNames, patternNames } = userDefinedNames(source);
    return new Set([...(relNames || []), ...(patternNames || [])]);
  } catch {
    return new Set();
  }
}

function originFromSourceNode(source, name, compiledAt, node) {
  return {
    source,
    name,
    compiledAt,
    ...(node?.start ? { start: node.start } : {}),
    ...(node?.end ? { end: node.end } : {})
  };
}

function libraryOriginsFromSource(source, fullSource, lib, options) {
  const { typeNames, relNames, patternNames } = userDefinedNames(source);
  const annotated = annotateWithOptionalIdentity(fullSource, options);
  const meta = {};
  const now = new Date().toISOString();

  for (const name of typeNames) {
    const hash = annotated.representatives?.[name];
    if (!hash) continue;
    if (!meta[hash]) meta[hash] = { type: "code", origins: [] };
    meta[hash].origins.push(originFromSourceNode(
      options.source || null,
      name,
      now,
      annotated.sourceDefs?.codes?.[name]
    ));
  }

  const relAlias = Object.fromEntries(
    relNames
      .map((name) => [name, lib.relAlias?.[name]])
      .filter(([, hash]) => hash != null)
  );

  for (const [name, hash] of Object.entries(relAlias)) {
    if (!meta[hash]) meta[hash] = { type: "rel", origins: [] };
    meta[hash].origins.push(originFromSourceNode(
      options.source || null,
      name,
      now,
      annotated.rels?.[name]?.def
    ));
  }

  const parsed = parse(`${source}\n()`);
  const patternAlias = {};
  for (const name of patternNames) {
    const pat = parsed.defs?.patterns?.[name];
    if (!pat) continue;
    const info = canonicalPatternInfo(name, pat, {
      libraries: [
        ...(options.libraries || []),
        ...(lib ? [lib] : [])
      ],
      patterns: {
        ...(options.patterns || {}),
        ...(lib?.patterns || {}),
        ...(parsed.defs?.patterns || {})
      }
    });
    if (info.hash) {
      patternAlias[name] = info.hash;
      if (!meta[info.hash]) {
        meta[info.hash] = {
          type: "pattern",
          params: info.canonicalParams || pat.params || [],
          origins: []
        };
      }
      meta[info.hash].origins.push({
        source: options.source || null,
        name,
        params: pat.params || [],
        aliasArgs: info.aliasArgs || pat.params || [],
        compiledAt: now,
        ...(pat.filter?.start ? { start: pat.filter.start } : {}),
        ...(pat.filter?.end ? { end: pat.filter.end } : {})
      });
    }
  }

  return { relAlias, patternAlias, meta };
}

function canonicalNames(state) {
  return [...new Set([
    ...Object.keys(state.codes),
    ...Object.keys(state.rels),
    ...Object.keys(state.patterns || {}),
    ...Object.values(state.typeAliases),
    ...Object.values(state.relAliases),
    ...Object.values(state.patternAliases || {})
  ])].filter((name) => name.startsWith("@")).sort();
}

function aliasNames(state) {
  return [...new Set([
    ...Object.keys(state.typeAliases),
    ...Object.keys(state.relAliases),
    ...Object.keys(state.patternAliases || {})
  ])].sort();
}

function displayAliases(state) {
  const aliases = {};
  for (const [name, hash] of [
    ...Object.entries(state.typeAliases),
    ...Object.entries(state.relAliases),
    ...Object.entries(state.patternAliases || {})
  ].sort(([a], [b]) => a.localeCompare(b))) {
    if (!aliases[hash]) aliases[hash] = name;
  }
  return aliases;
}

function expandHome(input) {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/")) return path.join(os.homedir(), input.slice(2));
  return input;
}

function completionTokenStart(text) {
  for (let i = text.length - 1; i >= 0; i--) {
    if (/\s/.test(text[i])) return i + 1;
  }
  return 0;
}

function completeCommandName(line) {
  const partial = line.slice(1);
  const commands = [...COMMAND_NAMES, ...REPL_ENGINE_NAMES, ...REPL_ENGINE_ALIASES.keys()];
  const matches = commands
    .filter((command) => command.startsWith(partial))
    .map((command) => `:${command}`);
  return [matches, line];
}

function completeCanonical(line, state) {
  const match = line.match(/^(.*?)(@[A-Za-z0-9_?!+-]*)$/);
  if (!match) return [[], line];
  const [, prefix, partial] = match;
  const matches = canonicalNames(state)
    .filter((name) => name.startsWith(partial))
    .map((name) => `${prefix}${name}`);
  return [matches, line];
}

function completeIdentifier(line, state) {
  const match = line.match(/^(.*?)([A-Za-z0-9_+-][A-Za-z0-9_?!+-]*)$/);
  if (!match) return [[], line];
  const [, prefix, partial] = match;
  const matches = aliasNames(state)
    .filter((name) => name.startsWith(partial))
    .map((name) => `${prefix}${name}`);
  return [matches, line];
}

function completePath(line, tokenStart) {
  const token = line.slice(tokenStart);
  const quote = token[0] === "\"" || token[0] === "'" ? token[0] : "";
  const rawToken = quote ? token.slice(1) : token;
  const expanded = expandHome(rawToken);
  const hasTrailingSlash = rawToken.endsWith("/") || rawToken.endsWith(path.sep);
  const partial = rawToken === "" || hasTrailingSlash ? "" : path.basename(rawToken);
  const rawPrefix = rawToken.slice(0, rawToken.length - partial.length);
  const searchDir = rawToken === ""
    ? "."
    : hasTrailingSlash
      ? expanded
      : (path.dirname(expanded) || ".");

  let entries;
  try {
    entries = fs.readdirSync(searchDir, { withFileTypes: true });
  } catch {
    return [[], line];
  }

  const matches = entries
    .filter((entry) => entry.name.startsWith(partial))
    .map((entry) => {
      const suffix = entry.isDirectory() ? "/" : "";
      return `${line.slice(0, tokenStart)}${quote}${rawPrefix}${entry.name}${suffix}`;
    })
    .sort();

  return [matches, line];
}

function commandArgIndex(arg) {
  const trimmed = arg.trimStart();
  if (trimmed === "") return 0;
  return trimmed.split(/\s+/).length - 1;
}

function loadPathCompletionStart(argStart, arg) {
  const leadingWhitespace = arg.length - arg.trimStart().length;
  const trimmed = arg.trimStart();
  if (trimmed === "" || !trimmed.startsWith("--no-alias")) {
    if (commandArgIndex(arg) !== 0) return null;
    return argStart + completionTokenStart(arg);
  }
  if (!"--no-alias".startsWith(trimmed) && !trimmed.startsWith("--no-alias ")) {
    return null;
  }
  if (trimmed !== "--no-alias" && !trimmed.startsWith("--no-alias ")) {
    return null;
  }
  if (trimmed === "--no-alias") return null;
  const restStart = leadingWhitespace + "--no-alias".length;
  const rest = arg.slice(restStart);
  const restLeadingWhitespace = rest.length - rest.trimStart().length;
  return argStart + restStart + restLeadingWhitespace + completionTokenStart(rest.trimStart());
}

function completeCommandWord(line, argStart, arg, words) {
  const leadingWhitespace = arg.length - arg.trimStart().length;
  const trimmed = arg.trimStart();
  if (/\s/.test(trimmed)) return [[], line];
  const prefix = line.slice(0, argStart + leadingWhitespace);
  const matches = words
    .filter((word) => word.startsWith(trimmed))
    .map((word) => `${prefix}${word}`);
  return [matches, line];
}

function codecLoadPathCompletionStart(argStart, arg) {
  const match = arg.match(/^(\s*)load(?:\s+(.*))?$/);
  if (!match) return null;
  if (match[2] == null) return null;
  const [, leading, rest] = match;
  const restLeadingWhitespace = rest.length - rest.trimStart().length;
  return argStart + leading.length + "load".length + 1 + restLeadingWhitespace + completionTokenStart(rest.trimStart());
}

function completeCodecCommand(line, argStart, arg, state) {
  const trimmed = arg.trimStart();
  if (trimmed === "" || !/\s/.test(trimmed)) {
    return completeCommandWord(line, argStart, arg, CODEC_COMMAND_NAMES);
  }

  const unloadMatch = arg.match(/^(\s*)unload(?:\s+(.*))?$/);
  if (unloadMatch) {
    const [, leading, partial = ""] = unloadMatch;
    const prefix = line.slice(0, argStart + leading.length + "unload".length + 1);
    const names = state ? codecNames(state) : [];
    const matches = names
      .filter((name) => name.startsWith(partial.trim()))
      .map((name) => `${prefix}${name}`);
    return [matches, line];
  }

  const tokenStart = codecLoadPathCompletionStart(argStart, arg);
  if (tokenStart == null) return [[], line];
  const [pathMatches] = completePath(line, tokenStart);
  return [pathMatches, line];
}

function resolveTypeHash(state, rawName) {
  const token = rawName.trim();
  const bareName = token.startsWith("$") ? token.slice(1).trim() : token;
  const hash = state.typeAliases[bareName] || (token.startsWith("@") ? token : null);
  if (!hash || !(hash in state.codes)) throw new Error(`Unknown type '${rawName}'`);
  return hash;
}

function isSimpleTypeReference(rawType) {
  return /^\$?\s*[a-zA-Z0-9_+-][a-zA-Z0-9_?!+-]*$/.test(rawType.trim());
}

function resolveTypeExpressionHash(state, rawType) {
  restoreCodes(state);
  const preamble = aliasPreamble(state, INPUT_TYPE_NAME);
  const source = [
    preamble,
    ensureSemicolon(`$ ${INPUT_TYPE_NAME} = ${rawType.trim()}`),
    "()"
  ].filter(Boolean).join("\n");

  try {
    const annotated = annotate(source, {
      libraries: [stateLibrary(state)],
      patterns: state.patterns
    });
    const hash = annotated.representatives[INPUT_TYPE_NAME];
    if (!hash) {
      throw new Error(
        ":input type expression did not produce a code hash"
      );
    }
    state.codes = codes.dump();
    return hash;
  } catch (error) {
    restoreCodes(state);
    throw remapError(error, preambleLineCount(preamble));
  }
}

function resolveInputTypeHash(state, rawType) {
  try {
    return resolveTypeHash(state, rawType);
  } catch (error) {
    if (isSimpleTypeReference(rawType)) throw error;
  }
  return resolveTypeExpressionHash(state, rawType);
}

function resolvePatternExpression(state, patternExpr) {
  restoreCodes(state);
  const preamble = aliasPreamble(state);
  const source = [
    preamble,
    patternExpr
  ].filter(Boolean).join("\n");
  try {
    const annotated = annotate(source, {
      libraries: [stateLibrary(state)],
      patterns: state.patterns
    });
    const mainRel = annotated.rels.__main__;
    if (!mainRel || !mainRel.typePatternGraph) {
      throw new Error(`Invalid pattern expression '${patternExpr}'`);
    }
    if (mainRel.def.op !== "filter" && mainRel.def.op !== "code") {
      throw new Error(`Expected a pattern expression, got ${mainRel.def.op}`);
    }
    const rootPatternId = mainRel.typePatternGraph.find(mainRel.def.patterns[0]);
    const pattern = patternToPropertyList(exportPatternGraph(mainRel.typePatternGraph, rootPatternId));
    const codeHash = closedPatternToCodeHash(pattern);
    state.codes = codes.dump();
    return { pattern, codeHash, display: codeHash || patternExpr };
  } catch (error) {
    restoreCodes(state);
    throw remapError(error, preambleLineCount(preamble));
  }
}

function resolveInputPattern(state, rawExpr) {
  const token = (rawExpr || "").trim();
  if (!token || token === "*" || token === "(...)") {
    return { pattern: [["any", []]], codeHash: null, display: "(...)" };
  }

  // 1. Explicit filter / pattern expression
  if (token.startsWith("?")) {
    const res = resolvePatternExpression(state, token);
    return { ...res, display: token };
  }

  // 2. Pattern as type prefixed by dollar: $ name, $ {typeExpr}, $ <typeExpr>
  if (token.startsWith("$")) {
    const bare = token.slice(1).trim();
    if (bare in (state.typeAliases || {})) {
      const hash = state.typeAliases[bare];
      const pattern = codeHashToPattern(hash, (h) => state.codes?.[h] || codes.find(h));
      return { pattern, codeHash: hash, display: `$ ${bare}` };
    }
    try {
      const res = resolvePatternExpression(state, `? ${token}`);
      return { ...res, display: token };
    } catch {}
  }

  // 3. Known type alias or canonical code hash
  try {
    const hash = resolveTypeHash(state, token);
    const pattern = codeHashToPattern(hash, (h) => state.codes?.[h] || codes.find(h));
    return { pattern, codeHash: hash, display: hash };
  } catch (aliasErr) {
    if (isSimpleTypeReference(token)) {
      try {
        const res = resolvePatternExpression(state, `? ${token}`);
        return { ...res, display: token };
      } catch {}
      throw aliasErr;
    }
  }

  // 4. Composite expression ({...}, <...>): try type expression first
  try {
    const hash = resolveTypeExpressionHash(state, token);
    const pattern = codeHashToPattern(hash, (h) => state.codes?.[h] || codes.find(h));
    return { pattern, codeHash: hash, display: hash };
  } catch (typeErr) {
    // 5. Fall back to pattern expression: ? <expr>
    try {
      const res = resolvePatternExpression(state, `? ${token}`);
      return { ...res, display: token };
    } catch {
      throw typeErr;
    }
  }
}

function completeInputCommand(line, state, argStart, arg) {
  const match = arg.match(/^(\s*)(\S*)$/);
  if (match) {
    const [, leading, partial] = match;
    const prefix = line.slice(0, argStart + leading.length);
    const names = codecNames(state);
    const matches = names
      .filter((name) => name.startsWith(partial))
      .map((name) => `${prefix}${name}`);
    return [matches, line];
  }
  return [[], line];
}

function completeCommandArgument(line, state) {
  const body = line.slice(1);
  const firstSpace = body.search(/\s/);
  if (firstSpace === -1) return completeCommandName(line);

  const command = body.slice(0, firstSpace);
  const argStart = 1 + firstSpace + 1;
  const arg = line.slice(argStart);

  if (command === "pattern" || command === "pat") {
    const trimmed = arg.trimStart();
    const qMatch = trimmed.match(/^(\?\s*)(.*)$/);
    const qPrefix = qMatch ? qMatch[1] : "";
    const target = qMatch ? qMatch[2] : trimmed;
    const leadingWhitespace = arg.length - trimmed.length;
    const prefix = line.slice(0, argStart + leadingWhitespace) + qPrefix;
    const names = Object.keys(state.patterns || {}).sort();
    const matches = names
      .filter((name) => name.startsWith(target))
      .map((name) => `${prefix}${name}`);
    if (target.startsWith("@")) {
      for (const [name, p] of Object.entries(state.patterns || {})) {
        const hash = resolvePatternCanonicalName(state, name, p);
        if (
          hash &&
          hash.startsWith(target) &&
          !matches.includes(`${prefix}${hash}`)
        ) {
          matches.push(`${prefix}${hash}`);
        }
      }
    }
    return [matches, line];
  }

  if (command === "codec" || command === "codecs") {
    return completeCodecCommand(line, argStart, arg, state);
  }

  if (command === "engine") {
    return completeCommandWord(line, argStart, arg, REPL_ENGINE_NAMES);
  }

  if (command === "input") {
    return completeInputCommand(line, state, argStart, arg);
  }

  if (PATH_COMMANDS.has(command)) {
    const tokenStart = command === "load"
      ? loadPathCompletionStart(argStart, arg)
      : commandArgIndex(arg) === 0
        ? argStart + completionTokenStart(arg)
        : null;
    if (tokenStart == null) return [[], line];
    return completePath(line, tokenStart);
  }

  if (/@[A-Za-z0-9_?!+-]*$/.test(line)) {
    return completeCanonical(line, state);
  }

  if (/[A-Za-z0-9_+-][A-Za-z0-9_?!+-]*$/.test(line)) {
    return completeIdentifier(line, state);
  }

  return [[], line];
}

function completeInput(line, state) {
  if (line.startsWith(":")) {
    return completeCommandArgument(line, state);
  }
  if (/@[A-Za-z0-9_?!+-]*$/.test(line)) {
    return completeCanonical(line, state);
  }
  if (/[A-Za-z0-9_+-][A-Za-z0-9_?!+-]*$/.test(line)) {
    return completeIdentifier(line, state);
  }
  return [[], line];
}

function createCompleter(state) {
  return (line) => completeInput(line, state);
}

function isMainEntrypoint(entryArg = argv[1]) {
  if (!entryArg) return false;
  try {
    return fs.realpathSync(entryArg) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

function ensureSemicolon(source) {
  return source.trim().endsWith(";") ? source : `${source};`;
}

function isEofParseError(error) {
  return /got 'EOF'|Unexpected end of input/.test(error.message || "");
}

function parseLoadArgs(arg, usagePrefix = ":") {
  const trimmed = arg.trim();
  if (!trimmed) throw new Error(`${usagePrefix}load requires a file path`);
  if (trimmed === "--no-alias") {
    throw new Error(`${usagePrefix}load --no-alias requires a file path`);
  }
  if (trimmed.startsWith("--no-alias ")) {
    const path = trimmed.slice("--no-alias".length).trim();
    if (!path) throw new Error(`${usagePrefix}load --no-alias requires a file path`);
    return { path, loadAliases: false };
  }
  return { path: arg.trim(), loadAliases: true };
}

function normalizeFilePath(p) {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function resolveKFilePath(filePath) {
  try {
    if (fs.existsSync(filePath)) return filePath;
  } catch {}
  try {
    const fromRepo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), filePath);
    if (fs.existsSync(fromRepo)) return fromRepo;
  } catch {}
  if (!filePath.startsWith("lib/") && !filePath.startsWith("Examples/")) {
    const withLib = `lib/${filePath}`;
    try {
      if (fs.existsSync(withLib)) return withLib;
    } catch {}
    try {
      const fromRepoLib = path.resolve(path.dirname(fileURLToPath(import.meta.url)), withLib);
      if (fs.existsSync(fromRepoLib)) return fromRepoLib;
    } catch {}
  }
  const withEx = filePath.startsWith("Examples/") ? filePath : `Examples/${filePath}`;
  try {
    if (fs.existsSync(withEx)) return withEx;
  } catch {}
  try {
    const fromRepoEx = path.resolve(path.dirname(fileURLToPath(import.meta.url)), withEx);
    if (fs.existsSync(fromRepoEx)) return fromRepoEx;
  } catch {}
  const stripped = filePath.startsWith("lib/")
    ? filePath.slice("lib/".length)
    : filePath.startsWith("Examples/")
      ? filePath.slice("Examples/".length)
      : filePath;
  try {
    if (fs.existsSync(stripped)) return stripped;
  } catch {}
  try {
    const fromRepoStripped = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      stripped
    );
    if (fs.existsSync(fromRepoStripped)) return fromRepoStripped;
  } catch {}
  return filePath;
}

function loadSourceOrKlib(state, targetPath, options = {}) {
  const loadAliases = options.loadAliases ?? true;
  const normKey = normalizeFilePath(targetPath);
  if (!state.loadedFiles) state.loadedFiles = new Set();

  const loadPath = resolveKFilePath(targetPath);
  if (loadPath.endsWith(".klib")) {
    const lib = loadLibrary(decodeLibrary(fs.readFileSync(loadPath)));
    mergeLibrary(state, lib, targetPath, { loadAliases });
  } else {
    restoreCodes(state);
    const source = fs.readFileSync(loadPath, "utf8");
    const usedNames = new Set(definedNamesInSource(source));
    const preamble = aliasPreamble(state, usedNames);
    const fullSource = [preamble, source].filter(Boolean).join("\n");
    const compileOptions = {
      source: targetPath,
      libraries: [stateLibrary(state)],
      patterns: state.patterns
    };
    try {
      const lib = compileWithOptionalIdentity(fullSource, compileOptions);
      const { relAlias, patternAlias, meta } = libraryOriginsFromSource(
        source,
        fullSource,
        lib,
        compileOptions
      );
      const { patternNames } = userDefinedNames(source);
      const definedSet = new Set(patternNames);
      const patterns = { ...(state.patterns || {}) };
      for (const [k, v] of Object.entries(lib.patterns || {})) {
        if (k.startsWith("@") || definedSet.has(k) || !(k in patterns)) {
          patterns[k] = v;
        }
      }
      mergeLibrary(
        state,
        {
          ...lib,
          relAlias,
          patternAlias,
          meta,
          patterns
        },
        targetPath,
        { loadAliases }
      );
    } catch (error) {
      throw remapError(error, preambleLineCount(preamble));
    }
  }
  state.loadedFiles.add(normKey);
  return targetPath;
}

function lineForContinuation(line) {
  return line.replace(/\\\s*$/, "");
}

function lineHasExplicitContinuation(line) {
  return /\\\s*$/.test(line);
}

function lineTerminatesSnippet(line) {
  return /;\s*$/.test(line);
}

function explicitSnippetTerminated(source) {
  const lines = source.split("\n");
  const lastLine = lines[lines.length - 1] || "";
  return lineTerminatesSnippet(lastLine);
}

function analyzeRawSnippet(source) {
  try {
    const parsed = parse(source);
    return { kind: "withMain", parsed };
  } catch (error) {
    if (!isEofParseError(error)) throw error;
  }

  return { kind: "incomplete", parsed: null };
}

function analyzeAcceptedSnippet(source, explicitTerminated = explicitSnippetTerminated(source)) {
  try {
    const parsed = parse(source);
    return { kind: "withMain", parsed };
  } catch (error) {
    if (!explicitTerminated) {
      if (isEofParseError(error)) return { kind: "incomplete", parsed: null };
      throw error;
    }
  }

  const parsed = parse(`${source}\n()`);
  return { kind: "definitionsOnly", parsed };
}

function compileSnippetArtifacts(source, state, sourceName = "<repl>") {
  restoreCodes(state);
  const preamble = aliasPreamble(state, definedNamesInSource(source));
  const fullSource = [preamble, source].filter(Boolean).join("\n");
  const options = {
    source: sourceName,
    libraries: [stateLibrary(state)],
    patterns: state.patterns
  };
  try {
    const lib = compileWithOptionalIdentity(fullSource, options);
    const { relAlias, patternAlias, meta } = libraryOriginsFromSource(
      source,
      fullSource,
      lib,
      options
    );
    const annotated = annotateWithOptionalIdentity(fullSource, options);
    const { patternNames } = userDefinedNames(source);
    const definedSet = new Set(patternNames);
    const patterns = { ...(state.patterns || {}) };
    for (const [k, v] of Object.entries(lib.patterns || {})) {
      if (k.startsWith("@") || definedSet.has(k) || !(k in patterns)) {
        patterns[k] = v;
      }
    }
    return {
      annotated,
      lib: {
        ...lib,
        relAlias,
        patternAlias,
        meta,
        patterns
      },
      lineOffset: preambleLineCount(preamble)
    };
  } catch (error) {
    throw remapError(error, preambleLineCount(preamble));
  }
}

function expressionInput(mainRel, state) {
  let inputValue = state.value ?? emptyValue();
  if (mainRel.typePatternGraph && mainRel.def.patterns) {
    const graph = mainRel.typePatternGraph;
    const nodeId = graph.find(mainRel.def.patterns[0]);
    const inputPattern = patternToPropertyList(exportPatternGraph(graph, nodeId));
    inputValue = constrainWithPattern(inputValue, inputPattern, mainRel.def);
  }

  return inputValue;
}

function expressionObject(annotated, state) {
  return {
    format: "k-object",
    codes: { ...state.codes, ...codes.dump() },
    rels: annotated.rels,
    relAlias: annotated.relAlias,
    compileStats: annotated.compileStats,
    main: "__main__"
  };
}

async function compilePolymorphicReplRunner(annotated, state) {
  const object = expressionObject(annotated, state);
  // The reusable carrier requires convergence of the original relation.
  // Concrete specialization computes its own derivation for the current schema.
  const derivations = buildRelTypeDerivations(object.rels, object.compileStats);
  object.rels = Object.fromEntries(Object.entries(object.rels).map(([name, relation]) => [
    name, { ...relation, typeDerivation: derivations[name] }
  ]));
  switch (state.engine) {
    case "uvm-wasm": {
      const { compileUVMTarget } = await import("./uvm/index.mjs");
      const runner = await compileUVMTarget(object, null, { target: "wasm" });
      return async (wire) => (await runner.execute(wire)).wire;
    }
    case "ktvm-wasm": {
      const artifact = await compileObjectToKTVMWasm(object, object.main, null);
      const runner = await instantiateKTVMWasm(artifact, { quota: KTVM_REPL_QUOTA });
      return (wire) => runner.executeWire(wire).wire;
    }
    case "kvm-wasm": {
      const artifact = await compilePolymorphicKVMWasm(object);
      const runner = await instantiateWasmArtifact(artifact);
      return (wire) => {
        try {
          return runner.execute(wire);
        } catch (error) {
          if (error instanceof KVMWasmRelationFailure) return null;
          throw error;
        }
      };
    }
  }
}

async function executeExpressionWithPolymorphicWasm(annotated, state) {
  const main = annotated.rels.__main__;
  const relationId = annotated.relAlias.__main__;
  const input = state.value ?? emptyValue();
  if (!main || !relationId) return null;
  const contract = relationBoundaryPropertyList(main);
  if (isClosedPlist(input.pattern) && isClosedPlist(contract)) return null;
  // The original input envelope is part of the request. Binding it in
  // expressionInput would add fields before the wire adapter sees the value.
  const inputWire = encodeToWire(input, input.pattern, { preserveOpenProducts: true });
  const key = JSON.stringify([state.engine, relationId, contract]);
  const cache = state.polymorphicRunners;
  const cached = cache.get(key);
  const compileStart = performance.now();
  const pending = cached ?? compilePolymorphicReplRunner(annotated, state);
  cache.delete(key);
  cache.set(key, pending);
  if (cache.size > MAX_POLYMORPHIC_RUNNERS) cache.delete(cache.keys().next().value);

  let execute;
  try {
    execute = await pending;
  } catch (error) {
    if (cache.get(key) === pending) cache.delete(key);
    if (error instanceof UnsupportedPolymorphicRelationError || error instanceof KTVMSchemaError) return null;
    throw error;
  }
  const executeStart = performance.now();
  const backendCompileMs = cached ? 0 : executeStart - compileStart;
  let outputWire;
  try {
    outputWire = await execute(inputWire);
  } catch (error) {
    if (error instanceof UnsupportedPolymorphicRelationError) return null;
    throw error;
  }
  return {
    result: outputWire == null ? undefined : decodeEnvelopedWireToValue(outputWire).value,
    backendCompileMs,
    executeMs: performance.now() - executeStart
  };
}

async function executeExpressionWithKVMWasm(annotated, state) {
  const mainRel = annotated.rels.__main__;
  if (!mainRel) return { result: undefined, backendCompileMs: 0, executeMs: 0 };

  const inputValue = expressionInput(mainRel, state);
  const obj = expressionObject(annotated, state);
  const backendCompileStart = performance.now();
  const wasmBytes = await compileWasmArtifactFromObject(obj, {
    inputEnvelopePattern: inputValue?.pattern
  });
  const runner = await instantiateWasmArtifact(wasmBytes);
  const backendCompileMs = performance.now() - backendCompileStart;

  const executeStart = performance.now();
  const result = runner.executeValue(inputValue);
  const executeMs = performance.now() - executeStart;

  return { result, backendCompileMs, executeMs };
}

function deriveClosedPlistFromValue(val) {
  const nodes = [];
  function visit(v) {
    const id = nodes.length;
    if (isVariant(v)) {
      const slot = ["closed-union", []];
      nodes.push(slot);
      const childId = visit(v.value);
      slot[1].push([v.tag, childId]);
      return id;
    }
    const slot = ["closed-product", []];
    nodes.push(slot);
    const prod = isProduct(v) ? v.product : {};
    const keys = Object.keys(prod).sort(compareLabels);
    for (const k of keys) {
      const childId = visit(prod[k]);
      slot[1].push([k, childId]);
    }
    return id;
  }
  visit(val);
  return nodes;
}

function closedInputPlist(inputValue) {
  return isClosedPlist(inputValue.pattern)
    ? inputValue.pattern
    : deriveClosedPlistFromValue(inputValue);
}

async function executeExpressionWithKTVM(annotated, state) {
  const mainRel = annotated.rels.__main__;
  if (!mainRel) return { result: undefined, backendCompileMs: 0, executeMs: 0 };

  const inputValue = expressionInput(mainRel, state);
  const obj = expressionObject(annotated, state);
  const inputPlist = closedInputPlist(inputValue);
  const backendCompileStart = performance.now();
  const artifact = await compileObjectToKTVMWasm(obj, "__main__", inputPlist, {
    optimize: true,
    validate: true,
    verifyTables: true
  });
  const runner = await instantiateKTVMWasm(artifact, { quota: KTVM_REPL_QUOTA });
  const backendCompileMs = performance.now() - backendCompileStart;

  const inputWire = encodeValueToEnvelopedWire(inputValue, inputPlist);
  const executeStart = performance.now();
  const exec = runner.executeWire(inputWire, { decodeValue: true });
  const executeMs = performance.now() - executeStart;

  const result = exec.status === "OK" ? exec.value : undefined;
  return { result, backendCompileMs, executeMs };
}

async function executeExpressionWithUVM(annotated, state) {
  const mainRel = annotated.rels.__main__;
  if (!mainRel) return { result: undefined, backendCompileMs: 0, executeMs: 0 };

  const inputValue = expressionInput(mainRel, state);
  const obj = expressionObject(annotated, state);
  const inputPlist = closedInputPlist(inputValue);
  const inputWire = encodeValueToEnvelopedWire(inputValue, inputPlist);

  const backendCompileStart = performance.now();
  const { compileUVMTarget } = await import("./uvm/index.mjs");
  let runner;
  try {
    runner = await compileUVMTarget(obj, inputPlist, { target: "wasm" });
  } catch (error) {
    if (!(error instanceof KTVMSchemaError) || isClosedPlist(inputValue.pattern)) throw error;
    const backendCompileMs = performance.now() - backendCompileStart;
    return { ...executeExpressionWithJs(annotated, state), backendCompileMs, engine: "js-interpreter" };
  }
  const backendCompileMs = performance.now() - backendCompileStart;

  try {
    const executeStart = performance.now();
    const exec = await runner.execute(inputWire);
    if (exec.status === "FAILED") {
      const uvmExecuteMs = performance.now() - executeStart;
      const fallback = await executeExpressionWithKVMWasm(annotated, state);
      return {
        result: fallback.result,
        backendCompileMs: backendCompileMs + fallback.backendCompileMs,
        executeMs: uvmExecuteMs + fallback.executeMs,
        engine: "kvm-wasm"
      };
    }
    let result;
    if (exec.status === "OK") {
      result = decodeEnvelopedWireToValue(exec.wire).value;
      if (!isClosedPlist(relationPatternPropertyList(mainRel, 1))) {
        // The packed output can be narrower than the envelope carried by the session.
        const specialized = specializeObjectRelations(obj, "__main__", inputValue.pattern);
        result = withPattern(result, relationPatternPropertyList(specialized.rels.__main__, 1));
      }
    }
    return { result, backendCompileMs, executeMs: performance.now() - executeStart };
  } finally {
    await runner.close();
  }
}

function executeExpressionWithJs(annotated, state) {
  const mainRel = annotated.rels.__main__;
  if (!mainRel) return { result: undefined, backendCompileMs: 0, executeMs: 0 };

  const inputValue = expressionInput(mainRel, state);
  const executeStart = performance.now();
  run.defs = { rels: annotated.rels };
  const result = run_rel(codes.find, mainRel, inputValue, "__main__");
  const executeMs = performance.now() - executeStart;

  return { result, backendCompileMs: 0, executeMs };
}

async function runSnippet(input, state, options = {}) {
  const snippet = input.trim();
  if (!snippet) return [];

  const explicitTerminated = options.explicitTerminated ?? explicitSnippetTerminated(input);
  const analysis = analyzeAcceptedSnippet(snippet, explicitTerminated);
  const compileStart = performance.now();
  const { annotated, lib, lineOffset } = compileSnippetArtifacts(snippet, state);
  const snippetCompileMs = performance.now() - compileStart;
  mergeLibrary(state, lib, "<repl>");

  if (analysis.kind === "definitionsOnly") {
    restoreCodes(state);
    state.lastTiming = {
      compileMs: snippetCompileMs,
      executeMs: 0,
      totalMs: snippetCompileMs,
      snippetCompileMs,
      backendCompileMs: 0,
      wasmCompileMs: 0,
      engine: state.engine
    };
    if (state.showTiming) {
      return [`/* comp: ${formatDuration(snippetCompileMs)} */`];
    }
    return [];
  }

  let execRes;
  try {
    if (state.engine === "js-interpreter") {
      execRes = executeExpressionWithJs(annotated, state);
    } else {
      execRes = await executeExpressionWithPolymorphicWasm(annotated, state);
      if (!execRes) {
        if (state.engine === "ktvm-wasm") {
          execRes = await executeExpressionWithKTVM(annotated, state);
        } else if (state.engine === "uvm-wasm") {
          execRes = await executeExpressionWithUVM(annotated, state);
        } else {
          execRes = await executeExpressionWithKVMWasm(annotated, state);
        }
      }
    }
  } catch (error) {
    throw remapError(error, lineOffset);
  }
  state.codes = codes.dump();
  restoreCodes(state);

  const backendCompileMs = execRes.backendCompileMs || 0;
  const compileMs = snippetCompileMs + backendCompileMs;
  const executeMs = execRes.executeMs;
  const executionEngine = execRes.engine ?? state.engine;
  state.lastTiming = {
    compileMs,
    executeMs,
    totalMs: compileMs + executeMs,
    snippetCompileMs,
    backendCompileMs,
    wasmCompileMs: state.engine.endsWith("-wasm") ? backendCompileMs : 0,
    engine: executionEngine
  };

  const committed = commitResult(state, execRes.result, snippet);
  if (state.showTiming) {
    committed.push(`/* comp: ${formatDuration(compileMs)}, exec: ${formatDuration(executeMs)} (${executionEngine}) */`);
  }
  return committed;
}

async function loadCodec(input, state) {
  const trimmed = input.trim();
  if (!trimmed || trimmed === "list") {
    return [listCodecs(state)];
  }

  const [subcommand, ...rest] = trimmed.split(/\s+/);
  switch (subcommand) {
    case "load": {
      const filePath = rest.join(" ").trim();
      if (!filePath) throw new Error(":codec load requires a file path");
      const registered = await loadCodecModule(state, expandHome(filePath));
      return registered.map(({ name }) => `loaded codec ${name}`);
    }
    case "unload": {
      const codecName = rest.join(" ").trim();
      if (!codecName) throw new Error(":codec unload requires a codec name");
      const removed = unregisterCodec(state, codecName);
      if (removed === 0) throw new Error(`Codec '${codecName}' is not loaded`);
      return [`unloaded codec ${codecName}`];
    }
    case "define":
      throw new Error(":codec define has been removed; all codecs are loaded from files via :codec load <file.mjs>");
    case "list":
      if (rest.length > 0) throw new Error(":codec list does not accept arguments");
      return [listCodecs(state)];
    default: {
      const registered = await loadCodecModule(state, expandHome(trimmed));
      return registered.map(({ name }) => `loaded codec ${name}`);
    }
  }
}

async function requestCodecInput(input, state) {
  let trimmed = input.trim();
  if (!trimmed) {
    const loaded = Object.keys(state.codecs || {});
    const loadedStr = loaded.length > 0 ? `Loaded: ${loaded.join(", ")}` : "None loaded";
    return [
      "Usage: :input <codec.mjs> [text]",
      `Loaded codecs: ${loadedStr}`
    ];
  }

  if (trimmed.startsWith("$")) {
    trimmed = trimmed.slice(1).trim();
  }

  const match = trimmed.match(/^([a-zA-Z0-9_?!+.-]+)(?:\s+([\s\S]*))?$/);
  if (!match) {
    throw new Error("Invalid :input syntax. Usage: :input <codec.mjs> [text]");
  }

  const codecName = match[1];
  const inlineText = match[2];

  const codec = resolveCodec(state, codecName, "parse");

  if (inlineText !== undefined) {
    const parsed = await codec.parse(inlineText, { state, codecName: codec.name });
    const value = ensureEnveloped(parsed, codec);
    state.value = value;
    state.lastResult = value;
    return [printValue(value, state)];
  }

  state.pendingInput = {
    codecName: codec.name,
    promptName: codec.name
  };
  return [];
}

async function consumeCodecInput(input, state) {
  const pending = state.pendingInput;
  if (!pending) return null;
  state.pendingInput = null;

  restoreCodes(state);
  const codec = resolveCodec(state, pending.codecName, "parse");
  const parsed = await codec.parse(input, {
    state,
    codecName: codec.name
  });
  const value = ensureEnveloped(parsed, codec);
  state.value = value;
  state.lastResult = value;
  return [printValue(value, state)];
}

async function evaluateInput(input, state) {
  state.lastTiming = null;
  state.lastResult = null;
  if (state.pendingInput) {
    return consumeCodecInput(input, state);
  }

  const line = input.trim();
  if (line === "" || line.startsWith("#") || line.startsWith("//") || line.startsWith("--")) return [];

  if (line.startsWith(":")) {
    return evaluateCommand(line, state);
  }

  return runSnippet(input, state);
}

function parseCommand(line) {
  const body = line.slice(1).trim();
  const [command, ...rest] = body.split(/\s+/);
  return { command, arg: rest.join(" ") };
}

async function evaluateCommand(line, state) {
  const { command, arg } = parseCommand(line);
  const usagePrefix = ":";

  switch (command) {
    case "quit":
    case "exit":
      exit(0);
    case "help":
      return [helpText()];
    case "timing":
      throw new Error(":timing has been removed; timing is now always enabled");
    case "def":
      throw new Error("Relation definitions use syntax: name = relExpr;");
    case "rel": {
      if (!arg) throw new Error(`${usagePrefix}rel requires a relation name`);
      if (arg.includes("=")) {
        throw new Error(
          "Relation definitions use syntax: name = relExpr; " +
          "Use :rel <name> to show a relation definition"
        );
      }
      restoreCodes(state);
      const { hash, rel } = resolveRel(state, arg);
      if (!rel) throw new Error(`Unknown relation '${arg}'`);
      const prettyRelStr = prettyRelation(
        rel,
        displayAliases(state),
        state.relAliases,
        {
          libraries: [stateLibrary(state)],
          patterns: state.patterns,
          registerPatterns: state.patterns,
          maxPatLength: state.maxPatLength
        }
      );
      state.codes = codes.dump();
      return [`${arg} = ${prettyRelStr};  -- ${hash}`];
    }
    case "rels":
      return [listAliases(state.relAliases)];
    case "pattern":
    case "pat": {
      if (!arg) {
        throw new Error(`${usagePrefix}pattern requires a pattern name`);
      }
      restoreCodes(state);
      const rawName = arg.trim();
      let patternName = rawName
        .replace(/^\?\s*/, "")
        .replace(/\[.*\]$/, "")
        .trim();
      if (!patternName) {
        throw new Error(`${usagePrefix}pattern requires a pattern name`);
      }
      let pat = null;
      if (patternName.startsWith("@")) {
        pat = state.patterns?.[patternName];
        if (!pat) {
          for (const [name, hash] of Object.entries(
            state.patternAliases || {}
          )) {
            if (hash === patternName) {
              pat = state.patterns?.[hash] || state.patterns?.[name];
              break;
            }
          }
        }
        if (!pat) {
          for (const [name, p] of Object.entries(
            state.patterns || {}
          )) {
            if (
              !name.startsWith("@") &&
              resolvePatternCanonicalName(state, name, p) === patternName
            ) {
              pat = state.patterns?.[patternName] || p;
              break;
            }
          }
        }
        if (!pat) {
          registerRelationPatterns(state);
          pat = state.patterns?.[patternName];
        }
      } else {
        pat = state.patterns?.[patternName];
        if (!pat && state.patternAliases?.[patternName]) {
          pat = state.patterns?.[state.patternAliases[patternName]];
        }
      }
      if (!pat) {
        throw new Error(`Unknown pattern '${rawName}'`);
      }
      return [prettyPattern(patternName, pat, state)];
    }
    case "patterns":
    case "pats":
      restoreCodes(state);
      return [listPatternAliases(state)];
    case "all-patterns":
    case "all-pats":
    case "all-pat":
      restoreCodes(state);
      return [listAllPatterns(state)];
    case "codec":
    case "codecs":
      return loadCodec(arg, state);
    case "input":
      return requestCodecInput(arg, state);
    case "engine": {
      const mode = arg.trim();
      if (!mode) return [`Current engine: ${state.engine}`];
      state.engine = resolveEngine(mode);
      return [`engine set to ${state.engine}`];
    }
    case "limit": {
      const mode = (arg || "").trim().toLowerCase();
      if (!mode) {
        const current = Number.isFinite(state.printLimit)
          ? state.printLimit
          : "none";
        return [`Current output limit: ${current}`];
      }
      if (mode === "none" || mode === "infinity" || mode === "off") {
        state.printLimit = Infinity;
        return ["output limit disabled"];
      }
      const n = parseInt(mode, 10);
      if (Number.isNaN(n) || n < 0) {
        throw new Error(
          `Invalid limit '${arg.trim()}'. Usage: :limit [num|none]`
        );
      }
      state.printLimit = n;
      return [`output limit set to ${n}`];
    }
    case "maxPatLength":
    case "max-pat-length": {
      const mode = (arg || "").trim().toLowerCase();
      if (!mode) {
        const current = Number.isFinite(state.maxPatLength)
          ? state.maxPatLength
          : "none";
        return [`Current max pattern length: ${current}`];
      }
      if (mode === "none" || mode === "infinity" || mode === "off") {
        state.maxPatLength = Infinity;
        return ["max pattern length disabled"];
      }
      const n = parseInt(mode, 10);
      if (Number.isNaN(n) || n < 0) {
        throw new Error(
          `Invalid max pattern length '${arg.trim()}'. ` +
          `Usage: :${command} [num|none]`
        );
      }
      state.maxPatLength = n;
      return [`max pattern length set to ${n}`];
    }
    case "reset": {
      const currentEngine = state.engine;
      const currentLimit = state.printLimit;
      const currentMaxPatLength = state.maxPatLength;
      const fresh = createState({
        engine: currentEngine,
        printLimit: currentLimit,
        maxPatLength: currentMaxPatLength
      });
      Object.assign(state, fresh);
      return ["reset"];
    }
    case "klib": {
      if (!arg) throw new Error(`${usagePrefix}klib requires a file path`);
      fs.writeFileSync(arg, encodeLibrary(savedLibrary(state)));
      return [`saved ${arg}`];
    }
    case "ko": {
      if (!arg) throw new Error(`${usagePrefix}ko requires a file path and main expression`);
      const [path, ...mainParts] = arg.split(/\s+/);
      if (mainParts.length === 0) {
        throw new Error(":ko file expr requires a main expression");
      }
      const object = executableObject(state, mainParts.join(" "));
      fs.writeFileSync(path, encodeObject(object));
      const main = mainParts.join(" ").trim();
      return [`saved ${path} (${main})`];
    }
    case "load": {
      const { path: loadPath, loadAliases } = parseLoadArgs(arg, usagePrefix);
      loadSourceOrKlib(state, loadPath, { loadAliases });
      return [`loaded ${loadPath}`];
    }
    default:
      if (REPL_ENGINE_ALIASES.has(command) || REPL_ENGINE_NAMES.includes(command)) {
        state.engine = resolveEngine(command);
        return [`engine set to ${state.engine}`];
      }
      throw new Error(`Unknown command ':${command}'. Try :help`);
  }
}

function helpText() {
  return [
    ":engine [name]       display or switch evaluation engine",
    ...REPL_ENGINE_NAMES.map((name) => `  ${name.padEnd(17)} ${REPL_ENGINES[name]}`),
    ":rel name            show relation definition",
    ":rels                list relation aliases",
    ":pattern name        show named pattern definition (alias :pat)",
    ":patterns            list pattern aliases (alias :pats)",
    ":all-patterns        list canonical patterns and aliases (alias :all-pat)",
    ":limit [num|none]    set maximum characters for value output",
    ":max-pat-length [n|none] max inline pattern length in :rel (default 45)",
    ":codec load file     load a codec module from file",
    ":codec unload name   unload a registered codec",
    ":codec list          list loaded codecs (or simply :codecs)",
    ":input <codec> [txt] parse input using specified codec",
    ":load [--no-alias] f load .k source or .klib",
    ":klib file           export state as a library",
    ":ko file expr        export executable .ko using expr as main",
    ":reset               clear state",
    ":help                show this help",
    "",
    "Raw k input:",
    "  name = expr;             define relation alias",
    "  name[P1, ...] = filter;  define named pattern template",
    "  ? name[...]              evaluate named pattern filter",
    "A line ending with ';' plus only spaces closes the snippet.",
    "Use '\\' to force continuation."
  ].join("\n");
}

function promptForState(state) {
  const promptName = state.pendingInput?.promptName;
  return promptName ? `${promptName}> ` : "> ";
}

function cliUsage() {
  console.log("Start the interactive k interpreter.");
  console.log("Type :help inside the REPL for commands.");
  console.log("");
  console.log("Usage: k-repl [options]");
  console.log("");
  console.log("Options:");
  console.log(`  --engine=<name>          Select an engine (default: ${DEFAULT_REPL_ENGINE}).`);
  for (const engine of REPL_ENGINE_NAMES) {
    console.log(`    ${engine.padEnd(19)} ${REPL_ENGINES[engine]}`);
  }
  console.log("  --uvm                    Shortcut for --engine=uvm-wasm.");
  console.log("  --limit=<num>            Set maximum characters for output.");
  console.log("  --max-pat-length=<num>   Set max inline pattern length in :rel");
  console.log("                           (default: 45).");
  console.log("  -h, --help               Show this help.");
}

function startRepl(options = {}) {
  const state = createState(options);
  const rl = readline.createInterface({
    input: stdin,
    output: stdout,
    prompt: "> ",
    completer: createCompleter(state)
  });
  const buffer = [];
  let pending = Promise.resolve();
  let closed = false;

  console.log(`k interpreter (.klib-backed, ${state.engine}). Type :help for commands.`);
  rl.prompt();
  async function handleLine(line) {
    if (state.pendingInput && buffer.length === 0) {
      rl.setPrompt("> ");
      try {
        for (const output of await consumeCodecInput(line, state)) {
          console.log(output);
        }
      } catch (error) {
        console.error(error.message || String(error));
      }
      if (!closed) rl.prompt();
      return;
    }

    if (lineHasExplicitContinuation(line)) {
      buffer.push(lineForContinuation(line));
      rl.setPrompt("  ");
      if (!closed) rl.prompt();
      return;
    }

    if (buffer.length === 0 && line.trim().startsWith(":")) {
      rl.setPrompt("> ");
      try {
        for (const output of await evaluateInput(line, state)) {
          console.log(output);
        }
      } catch (error) {
        console.error(error.message || String(error));
      }
      rl.setPrompt(promptForState(state));
      if (!closed) rl.prompt();
      return;
    }

    buffer.push(line);
    const input = buffer.join("\n");
    const explicitTerminated = lineTerminatesSnippet(line);
    if (!explicitTerminated) {
      try {
        const analysis = analyzeRawSnippet(input);
        if (analysis.kind !== "withMain") {
          rl.setPrompt("  ");
          if (!closed) rl.prompt();
          return;
        }
      } catch (error) {
        buffer.length = 0;
        rl.setPrompt("> ");
        console.error(error.message || String(error));
        if (!closed) rl.prompt();
        return;
      }
    }

    buffer.length = 0;
    rl.setPrompt("> ");
    try {
      for (const output of await runSnippet(input, state, { explicitTerminated })) {
        console.log(output);
      }
    } catch (error) {
      console.error(error.message || String(error));
    }
    if (!closed) rl.prompt();
  }

  rl.on("line", (line) => {
    pending = pending.then(() => handleLine(line));
  }).on("close", () => {
    closed = true;
    pending.finally(() => exit(0));
  });
}

if (isMainEntrypoint()) {
  const args = argv.slice(2);
  let engine = DEFAULT_REPL_ENGINE;
  let printLimit = Infinity;
  let maxPatLength = 30;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help") {
      cliUsage();
      exit(0);
    } else if (arg === "--engine" || arg.startsWith("--engine=") ||
               (arg.startsWith("--") && REPL_ENGINE_ALIASES.has(arg.slice(2)))) {
      const name = arg === "--engine"
        ? args[++i] || ""
        : arg.startsWith("--engine=") ? arg.slice("--engine=".length) : arg.slice(2);
      try {
        engine = resolveEngine(name);
      } catch (error) {
        console.error(error.message);
        exit(1);
      }
    } else if (arg.startsWith("--limit=")) {
      const val = parseInt(arg.slice("--limit=".length), 10);
      if (Number.isNaN(val) || val < 0) {
        console.error(
          `Invalid limit '${arg.slice("--limit=".length)}'.`
        );
        exit(1);
      }
      printLimit = val;
    } else if (arg === "--limit") {
      i++;
      const val = parseInt(args[i] || "", 10);
      if (Number.isNaN(val) || val < 0) {
        console.error(`Invalid limit '${args[i]}'.`);
        exit(1);
      }
      printLimit = val;
    } else if (
      arg.startsWith("--max-pat-length=") ||
      arg.startsWith("--maxPatLength=")
    ) {
      const raw = arg.slice(arg.indexOf("=") + 1).trim().toLowerCase();
      if (raw === "none" || raw === "infinity" || raw === "off") {
        maxPatLength = Infinity;
      } else {
        const val = parseInt(raw, 10);
        if (Number.isNaN(val) || val < 0) {
          console.error(`Invalid max pattern length '${raw}'.`);
          exit(1);
        }
        maxPatLength = val;
      }
    } else if (arg === "--max-pat-length" || arg === "--maxPatLength") {
      i++;
      const raw = (args[i] || "").trim().toLowerCase();
      if (raw === "none" || raw === "infinity" || raw === "off") {
        maxPatLength = Infinity;
      } else {
        const val = parseInt(raw, 10);
        if (Number.isNaN(val) || val < 0) {
          console.error(`Invalid max pattern length '${args[i]}'.`);
          exit(1);
        }
        maxPatLength = val;
      }
    } else {
      console.error(`Unknown option '${arg}'.`);
      cliUsage();
      exit(1);
    }
  }
  startRepl({ engine, printLimit, maxPatLength });
}

export {
  aliasNames,
  analyzeAcceptedSnippet,
  analyzeRawSnippet,
  canonicalNames,
  completeInput,
  createCompleter,
  createState,
  evaluateInput,
  explicitSnippetTerminated,
  helpText,
  isMainEntrypoint,
  lineHasExplicitContinuation,
  lineTerminatesSnippet,
  listCodecs,
  loadCodecModule,
  registerCodec,
  unregisterCodec,
  resolveCodec,
  resolveInputTypeHash,
  resolveInputPattern,
  valueForPattern,
  codeHashToPattern,
  printValue,
  promptForState,
  propertyListToFilter,
  savedLibrary,
  loadSourceOrKlib,
  valueToK,
  formatDuration,
  codecNames,
  ensureEnveloped,
  patternFromFilter,
  prettyPattern,
  resolvePatternCanonicalName,
  listPatterns,
  listAllPatterns
};
