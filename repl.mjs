#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { argv, exit, stdin, stdout } from "node:process";

import { isMainEntrypoint as isMainModule } from "./codecs/runtime/cli-entry.mjs";
import { annotate, parse } from "./index.mjs";
import run, { constrainWithPattern, run_rel } from "./run.mjs";
import {
  compilePolymorphicKVMWasm, compileWasmArtifactFromObject, instantiateWasmArtifact, KVMWasmRelationFailure
} from "./backends/wasm/src/wasm.mjs";
import { compileObjectToKTVMWasm, instantiateKTVMWasm } from "./ktvm/wasm/index.mjs";
import { KTVMSchemaError } from "./ktvm/ast.mjs";
import {
  findExps, relationBoundaryPropertyList, relationPatternPropertyList, specializeObjectRelations
} from "./kir.mjs";
import { compareLabels, isClosedPlist } from "./ktvm/schema.mjs";
import { decodeEnvelopedWireToValue, encodeValueToEnvelopedWire } from "./ktvm/wire.mjs";
import {
  DEFAULT_REPL_ENGINE, REPL_ENGINES, REPL_ENGINE_ALIASES, REPL_ENGINE_NAMES,
  resolveEngine
} from "./repl-engines.mjs";
import { encodeToWire } from "./codecs/runtime/prefix-codec.mjs";
import { UnsupportedPolymorphicRelationError } from "./codecs/runtime/polymorphic-wire.mjs";
import codes from "./codes.mjs";
import { Value, isProduct, isVariant, withPattern } from "./Value.mjs";
import { patternFromFilter } from "./codecs/runtime/pattern-k.mjs";
import { libraryHash } from "./libraries.mjs";
import { prettyFilter } from "./pretty.mjs";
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

// Codec modules can use these without imports.
Object.assign(globalThis, { Value, isProduct, isVariant, patternFromFilter });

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

function hashReference(hash) {
  return hash.startsWith("@") ? hash : `@${hash}`;
}

function namedPattern(state, name) {
  return state.patterns?.[name] || state.patterns?.[state.patternAliases?.[name]];
}

function aliasPreamble(state, omit = new Set()) {
  const lines = [];
  for (const [name, hash] of Object.entries(state.relAliases).sort()) {
    if (NAME_RE.test(name) && !omit.has(name)) {
      lines.push(`${name} = ${hashReference(hash)};`);
    }
  }
  for (const [name, hash] of Object.entries(state.patternAliases || {}).sort()) {
    if (name.startsWith("@") || name === hash || omit.has(name)) continue;
    const pat = namedPattern(state, name);
    const params = pat?.params || [];
    const info = resolvePatternCanonicalInfo(state, name, pat);
    const args = info.aliasArgs || pat?._aliasArgs || [];
    lines.push(`${name}[${params.join(", ")}] = ${hashReference(hash)}[${(args.length > 0 ? args : params).join(", ")}];`);
  }
  return lines.join("\n");
}

function preambleLineCount(preamble) {
  return preamble ? preamble.split("\n").length : 0;
}

function remapDiagnosticMessage(message, lineOffset) {
  const remap = (line) => Math.max(1, Number(line) - lineOffset);
  return message
    .replace(
      /\(lines \d+:\d+(?:\.\.\.\d+:\d+)?\)|(?<!\()lines \d+:\d+\.\.\.\d+:\d+/g,
      (range) => range.replace(/\d+(?=:)/g, remap)
    )
    .replace(/(?:Parse|Lexical) error on line (\d+):/g, (_, line) => `Parse error on line ${remap(line)}:`);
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

// Calls `read` with `source`, and with "()" as the main expression when it only has definitions.
function withOptionalIdentity(source, read) {
  try {
    return read(source);
  } catch (error) {
    if (!/got 'EOF'|Expecting/.test(error.message)) throw error;
    return read(`${ensureSemicolon(source)}\n()`);
  }
}

function metaEntry(meta, hash, type, details = {}) {
  meta[hash] ||= { type, ...details, origins: [] };
  if (type != null) meta[hash].type ??= type;
  return meta[hash];
}

function mergeMeta(state, meta = {}) {
  for (const [hash, entry] of Object.entries(meta)) {
    const { origins } = metaEntry(state.meta, hash, entry?.type);
    origins.push(...(entry?.origins || []).map((origin) => ({ ...origin })));
  }
}

function rememberOrigin(meta, hash, type, origin) {
  const { origins } = metaEntry(meta, hash, type);
  if (!origins.some(({ name }) => name === origin.name)) origins.push(origin);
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
    const compiledAt = new Date().toISOString();
    state.relAliases = { ...state.relAliases, ...(lib.relAlias || {}) };
    for (const [name, hash] of Object.entries(lib.relAlias || {})) {
      if (
        name !== "__main__" &&
        NAME_RE.test(name) &&
        hash in state.rels
      ) {
        rememberOrigin(state.meta, hash, "rel", { source, name, compiledAt });
      }
    }
    for (const [name, hash] of Object.entries(lib.patternAlias || {})) {
      if (NAME_RE.test(name)) {
        state.patternAliases[name] = hash;
        rememberOrigin(state.meta, hash, "pattern", { source, name, compiledAt });
      }
    }
    recoverAliasesFromMeta(state, lib);
    for (const [name, synonym] of [["string", "utf8"], ["float64", "ieee"]]) {
      const hash = state.typeAliases[name] || state.typeAliases[synonym];
      if (hash) {
        state.typeAliases[name] ||= hash;
        state.typeAliases[synonym] ||= hash;
      }
    }
  }
  restoreCodes(state);
}

function reachableRelations(rels, roots) {
  const reachable = new Set(roots);
  for (const hash of reachable) {
    if (!(hash in rels)) continue;
    for (const { ref } of findExps(rels[hash].def, "ref")) reachable.add(ref);
  }
  return Object.fromEntries(
    Object.entries(rels).filter(([hash]) => reachable.has(hash))
  );
}

function savedLibrary(state) {
  const meta = cloneJSON(state.meta);
  const source = "<repl>";
  const compiledAt = new Date().toISOString();
  for (const [type, aliases] of [["code", state.typeAliases], ["rel", state.relAliases]]) {
    for (const [name, hash] of Object.entries(aliases)) {
      rememberOrigin(meta, hash, type, { source, name, compiledAt });
    }
  }
  for (const [name, hash] of Object.entries(state.patternAliases || {})) {
    const pat = namedPattern(state, name);
    const info = resolvePatternCanonicalInfo(state, name, pat);
    const params = pat?.params || [];
    const entry = metaEntry(meta, hash, "pattern", { params: info.canonicalParams || params });
    if (info.canonicalParams) entry.params ||= info.canonicalParams;
    const existing = entry.origins.find((o) => o.name === name);
    if (!existing) {
      entry.origins.push({ source, name, params, aliasArgs: info.aliasArgs || params, compiledAt });
    } else {
      if (pat?.params) existing.params ||= pat.params;
      if (info.aliasArgs) existing.aliasArgs ||= info.aliasArgs;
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
  restoreCodes(state);
  const preamble = aliasPreamble(state);
  try {
    return compileObject([preamble, mainExpression].filter(Boolean).join("\n"), {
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
  const hash = libraryHash(state.relAliases, name);
  return { hash, rel: state.rels[hash] };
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

function patternBody(pat) {
  return pat?.filter ? prettyFilter(pat.filter) : "()";
}

function prettyPattern(name, pat, state = null) {
  const info = resolvePatternCanonicalInfo(state, name, pat);
  const isHash = typeof name === "string" && name.startsWith("@");
  const canonicalPat = info.hash ? state?.patterns?.[info.hash] : null;

  const params = (isHash && info.canonicalParams) || pat?.params || info.params || [];
  const aliasArgs = info.aliasArgs || pat?.params || [];
  const canonicalAst = info.canonicalFilterAst || canonicalPat?._canonicalFilterAst;
  const canonicalParams = info.canonicalParams || canonicalPat?._graphParams || [];

  const body = isHash || !canonicalAst
    ? info.def || patternBody(pat)
    : prettyFilter(instantiateCanonicalFilter(canonicalAst, canonicalParams, aliasArgs));
  const suffix =
    info.hash && !isHash ? `  -- ${info.hash}[${aliasArgs.join(", ")}]` : "";
  return `${name}[${params.join(", ")}] = ${body};${suffix}`;
}

function paramList(params) {
  return `[${params.join(",")}]`;
}

// The named patterns that have a canonical hash, in order of their names.
function canonicalAliases(state) {
  const names = new Set([
    ...Object.keys(state?.patternAliases || {}),
    ...Object.keys(state?.patterns || {})
  ]);
  return [...names].filter((name) => !name.startsWith("@")).sort().flatMap((name) => {
    const pat = namedPattern(state, name);
    const info = resolvePatternCanonicalInfo(state, name, pat);
    const hash = info.hash || state?.patternAliases?.[name];
    if (!hash) return [];
    const params = pat?.params || [];
    return [{ hash, info, alias: `${name}${paramList(params)}`, args: paramList(info.aliasArgs || params) }];
  });
}

function listPatternAliases(state) {
  return canonicalAliases(state).map(({ hash, alias, args }) => `${alias} = ${hash}${args}`).join("\n") || "(none)";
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
        ...findExps(rel.def, "filter")
          .filter(({ patterns }) => patterns?.length >= 2)
          .map(({ patterns }) => [patterns[0], patterns[1]])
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
  const addCanonical = (hash, info) => {
    const pat = state?.patterns?.[hash];
    const params =
      info.canonicalParams || pat?._graphParams || pat?.params || state?.meta?.[hash]?.params || [];
    const body = info.def || pat?._canonicalDef || patternBody(pat);
    byHash.set(hash, { definition: `${hash}${paramList(params)} = ${body};`, aliases: [] });
  };

  for (const { hash, info, alias, args } of canonicalAliases(state)) {
    if (!byHash.has(hash)) addCanonical(hash, info);
    byHash.get(hash).aliases.push(`${alias} = @${args}`);
  }
  for (const [key, pat] of Object.entries(state?.patterns || {})) {
    if (key.startsWith("@") && !byHash.has(key)) {
      addCanonical(key, resolvePatternCanonicalInfo(state, key, pat));
    }
  }

  return [...byHash.keys()].sort().map((hash) => {
    const { definition, aliases } = byHash.get(hash);
    return aliases.length > 0 ? `${definition}  -- ${aliases.join(", ")}` : definition;
  }).join("\n") || "(none)";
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
    return new Set([...relNames, ...patternNames]);
  } catch {
    return new Set();
  }
}

function sourceRange(node) {
  return {
    ...(node?.start ? { start: node.start } : {}),
    ...(node?.end ? { end: node.end } : {})
  };
}

// Limits the names and origins of `lib` to those that `source` itself defines.
function withSourceNames(lib, source, annotated, options) {
  const { typeNames, relNames, patternNames } = userDefinedNames(source);
  const meta = {};
  const origin = { source: options.source || null };
  const compiledAt = new Date().toISOString();

  for (const name of typeNames) {
    const hash = annotated.representatives?.[name];
    if (!hash) continue;
    metaEntry(meta, hash, "code").origins.push({
      ...origin, name, compiledAt, ...sourceRange(annotated.sourceDefs?.codes?.[name])
    });
  }

  const relAlias = {};
  for (const name of relNames) {
    const hash = lib.relAlias?.[name];
    if (hash == null) continue;
    relAlias[name] = hash;
    metaEntry(meta, hash, "rel").origins.push({
      ...origin, name, compiledAt, ...sourceRange(annotated.rels?.[name]?.def)
    });
  }

  const sourcePatterns = parse(`${source}\n()`).defs.patterns || {};
  const patternAlias = {};
  for (const name of patternNames) {
    const pat = sourcePatterns[name];
    if (!pat) continue;
    const info = canonicalPatternInfo(name, pat, {
      libraries: [...options.libraries, lib],
      patterns: { ...options.patterns, ...lib.patterns, ...sourcePatterns }
    });
    if (!info.hash) continue;
    patternAlias[name] = info.hash;
    const params = pat.params || [];
    metaEntry(meta, info.hash, "pattern", { params: info.canonicalParams || params }).origins.push({
      ...origin, name, params, aliasArgs: info.aliasArgs || params, compiledAt, ...sourceRange(pat.filter)
    });
  }

  const patterns = { ...options.patterns };
  for (const [name, pat] of Object.entries(lib.patterns || {})) {
    if (name.startsWith("@") || patternNames.includes(name) || !(name in patterns)) {
      patterns[name] = pat;
    }
  }
  return { ...lib, relAlias, patternAlias, meta, patterns };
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

// The result of a readline completer: `words` that continue `partial`, as whole lines.
function completions(line, prefix, partial, words) {
  return [words.filter((word) => word.startsWith(partial)).map((word) => `${prefix}${word}`), line];
}

function completionTokenStart(text) {
  return text.search(/\S*$/);
}

function completeCommandName(line) {
  return completions(line, ":", line.slice(1), [
    ...COMMAND_NAMES, ...REPL_ENGINE_NAMES, ...REPL_ENGINE_ALIASES.keys()
  ]);
}

function completeName(line, state) {
  const [, prefix, partial] =
    line.match(/^(.*?)(@[A-Za-z0-9_?!+-]*)$/) ??
    line.match(/^(.*?)([A-Za-z0-9_+-][A-Za-z0-9_?!+-]*)$/) ?? [];
  if (partial === undefined) return [[], line];
  return completions(line, prefix, partial, partial.startsWith("@") ? canonicalNames(state) : aliasNames(state));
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

// Where the path at the end of `arg` starts in the line, or null when no path can be there.
function pathArgumentStart(command, argStart, arg) {
  const words = arg.trimStart();
  const isPath = command === "load" && words.startsWith("--no-alias")
    ? words.startsWith("--no-alias ")
    : !/\s/.test(words);
  return isPath ? argStart + completionTokenStart(arg) : null;
}

function completeCommandWord(line, argStart, arg, words) {
  const partial = arg.trimStart();
  if (/\s/.test(partial)) return [[], line];
  return completions(line, line.slice(0, line.length - partial.length), partial, words);
}

function completeCodecCommand(line, argStart, arg, state) {
  if (!/\s/.test(arg.trimStart())) {
    return completeCommandWord(line, argStart, arg, CODEC_COMMAND_NAMES);
  }

  const [, leading, command, rest = ""] = arg.match(/^(\s*)(load|unload)\s+(.*)$/) ?? [];
  if (!command) return [[], line];
  const restStart = argStart + leading.length + command.length + 1;
  return command === "unload"
    ? completions(line, line.slice(0, restStart), rest.trim(), codecNames(state))
    : completePath(line, restStart + completionTokenStart(rest));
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

// Annotates `source` with the names of the session in scope and returns what `read` finds in the result.
function annotateInState(state, source, omit, read) {
  restoreCodes(state);
  const preamble = aliasPreamble(state, omit);
  try {
    const annotated = annotate([preamble, source].filter(Boolean).join("\n"), {
      libraries: [stateLibrary(state)],
      patterns: state.patterns
    });
    const result = read(annotated);
    state.codes = codes.dump();
    return result;
  } catch (error) {
    restoreCodes(state);
    throw remapError(error, preambleLineCount(preamble));
  }
}

function resolveTypeExpressionHash(state, rawType) {
  const source = `${ensureSemicolon(`$ ${INPUT_TYPE_NAME} = ${rawType.trim()}`)}\n()`;
  return annotateInState(state, source, new Set([INPUT_TYPE_NAME]), ({ representatives }) => {
    const hash = representatives[INPUT_TYPE_NAME];
    if (!hash) {
      throw new Error(
        ":input type expression did not produce a code hash"
      );
    }
    return hash;
  });
}

function resolveInputTypeHash(state, rawType) {
  try {
    return resolveTypeHash(state, rawType);
  } catch (error) {
    if (isSimpleTypeReference(rawType)) throw error;
  }
  return resolveTypeExpressionHash(state, rawType);
}

function resolvePatternExpression(state, patternExpr, display) {
  return annotateInState(state, patternExpr, undefined, (annotated) => {
    const mainRel = annotated.rels.__main__;
    if (!mainRel || !mainRel.typePatternGraph) {
      throw new Error(`Invalid pattern expression '${patternExpr}'`);
    }
    if (mainRel.def.op !== "filter" && mainRel.def.op !== "code") {
      throw new Error(`Expected a pattern expression, got ${mainRel.def.op}`);
    }
    const pattern = relationPatternPropertyList(mainRel, 0);
    return { pattern, codeHash: closedPatternToCodeHash(pattern), display };
  });
}

function typePattern(state, hash, display = hash) {
  const pattern = codeHashToPattern(hash, (h) => state.codes?.[h] || codes.find(h));
  return { pattern, codeHash: hash, display };
}

function resolveInputPattern(state, rawExpr) {
  const token = (rawExpr || "").trim();
  if (!token || token === "*" || token === "(...)") {
    return { pattern: [["any", []]], codeHash: null, display: "(...)" };
  }

  // 1. Explicit filter / pattern expression
  if (token.startsWith("?")) {
    return resolvePatternExpression(state, token, token);
  }

  // 2. Pattern as type prefixed by dollar: $ name, $ {typeExpr}, $ <typeExpr>
  if (token.startsWith("$")) {
    const bare = token.slice(1).trim();
    if (bare in (state.typeAliases || {})) {
      return typePattern(state, state.typeAliases[bare], `$ ${bare}`);
    }
    try {
      return resolvePatternExpression(state, `? ${token}`, token);
    } catch {}
  }

  // 3. Known type alias or canonical code hash
  // 4. Composite expression ({...}, <...>): try type expression first
  try {
    return typePattern(state, resolveInputTypeHash(state, token));
  } catch (typeErr) {
    // 5. Fall back to pattern expression: ? <expr>
    try {
      return resolvePatternExpression(state, `? ${token}`, token);
    } catch {
      throw typeErr;
    }
  }
}

function completeCommandArgument(line, state) {
  const body = line.slice(1);
  const firstSpace = body.search(/\s/);
  if (firstSpace === -1) return completeCommandName(line);

  const command = body.slice(0, firstSpace);
  const argStart = 1 + firstSpace + 1;
  const arg = line.slice(argStart);

  if (command === "pattern" || command === "pat") {
    const target = arg.replace(/^\s*(?:\?\s*)?/, "");
    const prefix = line.slice(0, line.length - target.length);
    const names = Object.keys(state.patterns || {}).sort();
    if (target.startsWith("@")) {
      for (const [name, p] of Object.entries(state.patterns || {})) {
        const hash = resolvePatternCanonicalName(state, name, p);
        if (hash && !names.includes(hash)) names.push(hash);
      }
    }
    return completions(line, prefix, target, names);
  }

  if (command === "codec" || command === "codecs") {
    return completeCodecCommand(line, argStart, arg, state);
  }

  if (command === "engine") {
    return completeCommandWord(line, argStart, arg, REPL_ENGINE_NAMES);
  }

  if (command === "input") {
    return completeCommandWord(line, argStart, arg, codecNames(state));
  }

  if (PATH_COMMANDS.has(command)) {
    const tokenStart = pathArgumentStart(command, argStart, arg);
    return tokenStart == null ? [[], line] : completePath(line, tokenStart);
  }

  return completeName(line, state);
}

function completeInput(line, state) {
  return line.startsWith(":") ? completeCommandArgument(line, state) : completeName(line, state);
}

function createCompleter(state) {
  return (line) => completeInput(line, state);
}

function isMainEntrypoint(entryArg = argv[1]) {
  return isMainModule(import.meta.url, entryArg);
}

function ensureSemicolon(source) {
  return source.trim().endsWith(";") ? source : `${source};`;
}

function isEofParseError(error) {
  return /got 'EOF'|Unexpected end of input/.test(error.message || "");
}

function parseLoadArgs(arg) {
  const [, option, rest] = arg.trim().match(/^(--no-alias(?= |$))?([^]*)$/);
  const loadPath = rest.trim();
  if (!loadPath) throw new Error(`:load ${option ? "--no-alias " : ""}requires a file path`);
  return { loadPath, loadAliases: !option };
}

function normalizeFilePath(p) {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

// Looks for a file as given, then in lib/ and Examples/, each in the current folder and in the package.
function resolveKFilePath(filePath) {
  const packageFolder = path.dirname(fileURLToPath(import.meta.url));
  const bareName = filePath.replace(/^(?:lib|Examples)\//, "");
  const candidates = [
    filePath,
    ...(bareName === filePath ? [`lib/${filePath}`] : []),
    filePath.startsWith("Examples/") ? filePath : `Examples/${filePath}`,
    bareName
  ];
  return candidates
    .flatMap((candidate) => [candidate, path.resolve(packageFolder, candidate)])
    .find((candidate) => fs.existsSync(candidate)) ?? filePath;
}

function loadSourceOrKlib(state, targetPath, options = {}) {
  const loadAliases = options.loadAliases ?? true;
  const loadPath = resolveKFilePath(targetPath);
  const content = fs.readFileSync(loadPath);
  const lib = loadPath.endsWith(".klib")
    ? loadLibrary(decodeLibrary(content))
    : compileInState(state, content.toString("utf8"), targetPath).lib;
  mergeLibrary(state, lib, targetPath, { loadAliases });
  state.loadedFiles ??= new Set();
  state.loadedFiles.add(normalizeFilePath(targetPath));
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
  return lineTerminatesSnippet(source.split("\n").at(-1));
}

function analyzeRawSnippet(source) {
  try {
    return { kind: "withMain", parsed: parse(source) };
  } catch (error) {
    if (!isEofParseError(error)) throw error;
  }

  return { kind: "incomplete", parsed: null };
}

function analyzeAcceptedSnippet(source, explicitTerminated = explicitSnippetTerminated(source)) {
  if (!explicitTerminated) return analyzeRawSnippet(source);
  try {
    return { kind: "withMain", parsed: parse(source) };
  } catch {
    return { kind: "definitionsOnly", parsed: parse(`${source}\n()`) };
  }
}

function compileInState(state, source, sourceName) {
  restoreCodes(state);
  const preamble = aliasPreamble(state, definedNamesInSource(source));
  const fullSource = [preamble, source].filter(Boolean).join("\n");
  const lineOffset = preambleLineCount(preamble);
  const options = {
    source: sourceName,
    libraries: [stateLibrary(state)],
    patterns: state.patterns
  };
  try {
    const lib = withOptionalIdentity(fullSource, (text) => hydrateObject(compileLibrary(text, options)));
    const annotateSource = () => withOptionalIdentity(fullSource, (text) => annotate(text, options));
    return { lib: withSourceNames(lib, source, annotateSource(), options), annotateSource, lineOffset };
  } catch (error) {
    throw remapError(error, lineOffset);
  }
}

function expressionInput(mainRel, state) {
  return constrainWithPattern(state.value ?? emptyValue(), relationPatternPropertyList(mainRel, 0), mainRel.def);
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
  const relationId = annotated.relAlias.__main__;
  const input = state.value ?? emptyValue();
  if (!relationId) return null;
  const contract = relationBoundaryPropertyList(annotated.rels.__main__);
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
  const input = expressionInput(annotated.rels.__main__, state);
  const object = expressionObject(annotated, state);
  const compileStart = performance.now();
  const artifact = await compileWasmArtifactFromObject(object, { inputEnvelopePattern: input.pattern });
  const runner = await instantiateWasmArtifact(artifact);
  const executeStart = performance.now();
  const result = runner.executeValue(input);
  return {
    result,
    backendCompileMs: executeStart - compileStart,
    executeMs: performance.now() - executeStart
  };
}

function deriveClosedPlistFromValue(value) {
  const nodes = [];
  function visit(v) {
    const edges = [];
    const id = nodes.push([isVariant(v) ? "closed-union" : "closed-product", edges]) - 1;
    const children = isVariant(v)
      ? [[v.tag, v.value]]
      : Object.entries(v.product).sort(([a], [b]) => compareLabels(a, b));
    for (const [label, child] of children) edges.push([label, visit(child)]);
    return id;
  }
  visit(value);
  return nodes;
}

function closedInputPlist(inputValue) {
  return isClosedPlist(inputValue.pattern)
    ? inputValue.pattern
    : deriveClosedPlistFromValue(inputValue);
}

async function executeExpressionWithKTVM(annotated, state) {
  const input = expressionInput(annotated.rels.__main__, state);
  const object = expressionObject(annotated, state);
  const inputPlist = closedInputPlist(input);
  const compileStart = performance.now();
  const artifact = await compileObjectToKTVMWasm(object, "__main__", inputPlist, {
    optimize: true,
    validate: true,
    verifyTables: true
  });
  const runner = await instantiateKTVMWasm(artifact, { quota: KTVM_REPL_QUOTA });
  const backendCompileMs = performance.now() - compileStart;

  const inputWire = encodeValueToEnvelopedWire(input, inputPlist);
  const executeStart = performance.now();
  const { status, value } = runner.executeWire(inputWire, { decodeValue: true });
  const executeMs = performance.now() - executeStart;
  return { result: status === "OK" ? value : undefined, backendCompileMs, executeMs };
}

async function executeExpressionWithUVM(annotated, state) {
  const mainRel = annotated.rels.__main__;
  const input = expressionInput(mainRel, state);
  const object = expressionObject(annotated, state);
  const inputPlist = closedInputPlist(input);
  const inputWire = encodeValueToEnvelopedWire(input, inputPlist);

  const compileStart = performance.now();
  const { compileUVMTarget } = await import("./uvm/index.mjs");
  let runner;
  try {
    runner = await compileUVMTarget(object, inputPlist, { target: "wasm" });
  } catch (error) {
    if (!(error instanceof KTVMSchemaError) || isClosedPlist(input.pattern)) throw error;
    const backendCompileMs = performance.now() - compileStart;
    return { ...executeExpressionWithJs(annotated, state), backendCompileMs, engine: "js-interpreter" };
  }
  const backendCompileMs = performance.now() - compileStart;

  try {
    const executeStart = performance.now();
    const { status, wire } = await runner.execute(inputWire);
    if (status === "FAILED") {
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
    if (status === "OK") {
      result = decodeEnvelopedWireToValue(wire).value;
      if (!isClosedPlist(relationPatternPropertyList(mainRel, 1))) {
        // The packed output can be narrower than the envelope carried by the session.
        const specialized = specializeObjectRelations(object, "__main__", input.pattern);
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
  const input = expressionInput(mainRel, state);
  const executeStart = performance.now();
  run.defs = { rels: annotated.rels };
  const result = run_rel(codes.find, mainRel, input, "__main__");
  return { result, backendCompileMs: 0, executeMs: performance.now() - executeStart };
}

async function executeExpression(annotated, state) {
  if (state.engine === "js-interpreter") return executeExpressionWithJs(annotated, state);
  const outcome = await executeExpressionWithPolymorphicWasm(annotated, state);
  if (outcome) return outcome;
  switch (state.engine) {
    case "ktvm-wasm":
      return executeExpressionWithKTVM(annotated, state);
    case "uvm-wasm":
      return executeExpressionWithUVM(annotated, state);
    default:
      return executeExpressionWithKVMWasm(annotated, state);
  }
}

async function runSnippet(input, state, options = {}) {
  const snippet = input.trim();
  if (!snippet) return [];

  const explicitTerminated = options.explicitTerminated ?? explicitSnippetTerminated(input);
  const { kind } = analyzeAcceptedSnippet(snippet, explicitTerminated);
  const compileStart = performance.now();
  const { lib, annotateSource, lineOffset } = compileInState(state, snippet, "<repl>");
  const annotated = annotateSource();
  const snippetCompileMs = performance.now() - compileStart;
  mergeLibrary(state, lib, "<repl>");
  const recordTiming = (backendCompileMs, executeMs, engine) => {
    const compileMs = snippetCompileMs + backendCompileMs;
    state.lastTiming = {
      compileMs,
      executeMs,
      totalMs: compileMs + executeMs,
      snippetCompileMs,
      backendCompileMs,
      wasmCompileMs: state.engine.endsWith("-wasm") ? backendCompileMs : 0,
      engine
    };
    return `comp: ${formatDuration(compileMs)}`;
  };

  if (kind === "definitionsOnly") {
    const timing = recordTiming(0, 0, state.engine);
    return state.showTiming ? [`/* ${timing} */`] : [];
  }

  let outcome;
  try {
    outcome = await executeExpression(annotated, state);
  } catch (error) {
    throw remapError(error, lineOffset);
  }
  state.codes = codes.dump();
  restoreCodes(state);

  const { result, backendCompileMs, executeMs, engine = state.engine } = outcome;
  const timing = recordTiming(backendCompileMs, executeMs, engine);
  const committed = commitResult(state, result, snippet);
  if (state.showTiming) {
    committed.push(`/* ${timing}, exec: ${formatDuration(executeMs)} (${engine}) */`);
  }
  return committed;
}

async function loadCodec(input, state) {
  const trimmed = input.trim();
  if (!trimmed) return [listCodecs(state)];

  const [subcommand, ...rest] = trimmed.split(/\s+/);
  const argument = rest.join(" ").trim();
  switch (subcommand) {
    case "unload": {
      if (!argument) throw new Error(":codec unload requires a codec name");
      const removed = unregisterCodec(state, argument);
      if (removed === 0) throw new Error(`Codec '${argument}' is not loaded`);
      return [`unloaded codec ${argument}`];
    }
    case "define":
      throw new Error(":codec define has been removed; all codecs are loaded from files via :codec load <file.mjs>");
    case "list":
      if (argument) throw new Error(":codec list does not accept arguments");
      return [listCodecs(state)];
    default: {
      const filePath = subcommand === "load" ? argument : trimmed;
      if (!filePath) throw new Error(":codec load requires a file path");
      const registered = await loadCodecModule(state, expandHome(filePath));
      return registered.map(({ name }) => `loaded codec ${name}`);
    }
  }
}

async function acceptCodecInput(state, codec, text) {
  const parsed = await codec.parse(text, { state, codecName: codec.name });
  const value = ensureEnveloped(parsed, codec);
  state.value = value;
  state.lastResult = value;
  return [printValue(value, state)];
}

async function requestCodecInput(input, state) {
  const trimmed = input.trim();
  if (!trimmed) {
    const loaded = Object.keys(state.codecs || {});
    const loadedStr = loaded.length > 0 ? `Loaded: ${loaded.join(", ")}` : "None loaded";
    return [
      "Usage: :input <codec.mjs> [text]",
      `Loaded codecs: ${loadedStr}`
    ];
  }

  const match = trimmed.replace(/^\$\s*/, "").match(/^([a-zA-Z0-9_?!+.-]+)(?:\s+([\s\S]*))?$/);
  if (!match) {
    throw new Error("Invalid :input syntax. Usage: :input <codec.mjs> [text]");
  }

  const [, codecName, inlineText] = match;
  const codec = resolveCodec(state, codecName, "parse");
  if (inlineText !== undefined) return acceptCodecInput(state, codec, inlineText);

  state.pendingInput = {
    codecName: codec.name,
    promptName: codec.name
  };
  return [];
}

async function consumeCodecInput(input, state) {
  const { codecName } = state.pendingInput;
  state.pendingInput = null;
  restoreCodes(state);
  return acceptCodecInput(state, resolveCodec(state, codecName, "parse"), input);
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

function parseCount(text) {
  const count = parseInt(text, 10);
  return count >= 0 ? count : null;
}

function parseLimit(text) {
  return ["none", "infinity", "off"].includes(text) ? Infinity : parseCount(text);
}

function updateLimit(state, field, label, arg, invalidMessage) {
  if (!arg) {
    return [`Current ${label}: ${Number.isFinite(state[field]) ? state[field] : "none"}`];
  }
  const limit = parseLimit(arg.toLowerCase());
  if (limit === null) throw new Error(invalidMessage);
  state[field] = limit;
  return [`${label} ${limit === Infinity ? "disabled" : `set to ${limit}`}`];
}

function findPattern(state, patternName) {
  const patterns = state.patterns || {};
  if (!patternName.startsWith("@")) return namedPattern(state, patternName);
  if (patterns[patternName]) return patterns[patternName];

  const alias = Object.entries(state.patternAliases || {}).find(([, hash]) => hash === patternName);
  if (alias && patterns[alias[0]]) return patterns[alias[0]];
  const equal = Object.entries(patterns).find(([name, pat]) =>
    !name.startsWith("@") && resolvePatternCanonicalName(state, name, pat) === patternName);
  if (equal) return patterns[patternName] || equal[1];
  registerRelationPatterns(state);
  return state.patterns?.[patternName];
}

async function evaluateCommand(line, state) {
  const { command, arg } = parseCommand(line);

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
      if (!arg) throw new Error(":rel requires a relation name");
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
      restoreCodes(state);
      const patternName = arg
        .replace(/^\?\s*/, "")
        .replace(/\[.*\]$/, "")
        .trim();
      if (!patternName) throw new Error(":pattern requires a pattern name");
      const pat = findPattern(state, patternName);
      if (!pat) throw new Error(`Unknown pattern '${arg}'`);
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
    case "engine":
      if (!arg) return [`Current engine: ${state.engine}`];
      state.engine = resolveEngine(arg);
      return [`engine set to ${state.engine}`];
    case "limit":
      return updateLimit(state, "printLimit", "output limit", arg,
        `Invalid limit '${arg}'. Usage: :limit [num|none]`);
    case "maxPatLength":
    case "max-pat-length":
      return updateLimit(state, "maxPatLength", "max pattern length", arg,
        `Invalid max pattern length '${arg}'. Usage: :${command} [num|none]`);
    case "reset":
      Object.assign(state, createState(state));
      return ["reset"];
    case "klib":
      if (!arg) throw new Error(":klib requires a file path");
      fs.writeFileSync(arg, encodeLibrary(savedLibrary(state)));
      return [`saved ${arg}`];
    case "ko": {
      if (!arg) throw new Error(":ko requires a file path and main expression");
      const [outputPath, ...mainParts] = arg.split(/\s+/);
      if (mainParts.length === 0) {
        throw new Error(":ko file expr requires a main expression");
      }
      const main = mainParts.join(" ");
      fs.writeFileSync(outputPath, encodeObject(executableObject(state, main)));
      return [`saved ${outputPath} (${main})`];
    }
    case "load": {
      const { loadPath, loadAliases } = parseLoadArgs(arg);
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
  console.log([
    "Start the interactive k interpreter.",
    "Type :help inside the REPL for commands.",
    "",
    "Usage: k-repl [options]",
    "",
    "Options:",
    `  --engine=<name>          Select an engine (default: ${DEFAULT_REPL_ENGINE}).`,
    ...REPL_ENGINE_NAMES.map((engine) => `    ${engine.padEnd(19)} ${REPL_ENGINES[engine]}`),
    "  --uvm                    Shortcut for --engine=uvm-wasm.",
    "  --limit=<num>            Set maximum characters for output.",
    "  --max-pat-length=<num>   Set max inline pattern length in :rel",
    "                           (default: 45).",
    "  -h, --help               Show this help."
  ].join("\n"));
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
  function showPrompt(prompt = "> ") {
    rl.setPrompt(prompt);
    if (!closed) rl.prompt();
  }

  async function printResults(evaluate) {
    rl.setPrompt("> ");
    try {
      for (const output of await evaluate()) {
        console.log(output);
      }
    } catch (error) {
      console.error(error.message || String(error));
    }
  }

  async function handleLine(line) {
    if (buffer.length === 0 && state.pendingInput) {
      await printResults(() => consumeCodecInput(line, state));
      return showPrompt();
    }

    if (lineHasExplicitContinuation(line)) {
      buffer.push(lineForContinuation(line));
      return showPrompt("  ");
    }

    if (buffer.length === 0 && line.trim().startsWith(":")) {
      await printResults(() => evaluateInput(line, state));
      return showPrompt(promptForState(state));
    }

    buffer.push(line);
    const input = buffer.join("\n");
    const explicitTerminated = lineTerminatesSnippet(line);
    let incomplete = false;
    await printResults(async () => {
      incomplete = !explicitTerminated && analyzeRawSnippet(input).kind === "incomplete";
      return incomplete ? [] : runSnippet(input, state, { explicitTerminated });
    });
    if (!incomplete) buffer.length = 0;
    showPrompt(incomplete ? "  " : "> ");
  }

  rl.on("line", (line) => {
    pending = pending.then(() => handleLine(line));
  }).on("close", () => {
    closed = true;
    pending.finally(() => exit(0));
  });
}

function parseArguments(args) {
  const options = { engine: DEFAULT_REPL_ENGINE, printLimit: Infinity, maxPatLength: 30 };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const [, name, inlineValue] = arg.match(/^(--[^=]+)=([^]*)$/) ?? [null, arg];
    const readValue = () => inlineValue ?? args[++i];
    if (arg === "-h" || arg === "--help") {
      cliUsage();
      exit(0);
    } else if (arg.startsWith("--") && REPL_ENGINE_ALIASES.has(arg.slice(2))) {
      options.engine = resolveEngine(arg.slice(2));
    } else if (name === "--engine") {
      options.engine = resolveEngine(readValue() || "");
    } else if (name === "--limit") {
      const value = readValue();
      options.printLimit = parseCount(value);
      if (options.printLimit === null) throw new Error(`Invalid limit '${value}'.`);
    } else if (name === "--max-pat-length" || name === "--maxPatLength") {
      const value = readValue();
      const limit = (value || "").trim().toLowerCase();
      options.maxPatLength = parseLimit(limit);
      if (options.maxPatLength === null) {
        throw new Error(`Invalid max pattern length '${inlineValue === undefined ? value : limit}'.`);
      }
    } else {
      console.error(`Unknown option '${arg}'.`);
      cliUsage();
      exit(1);
    }
  }
  return options;
}

if (isMainEntrypoint()) {
  let options;
  try {
    options = parseArguments(argv.slice(2));
  } catch (error) {
    console.error(error.message);
    exit(1);
  }
  startRepl(options);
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
