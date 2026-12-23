import { annotate } from "./index.mjs";
import run, { assertConvergedRel, run_rel, run_converged } from "./run.mjs";
import codes from "./codes.mjs";
import { TypePatternGraph } from "./TypePatternGraph.mjs";
import { patterns2filters, prettyRel } from "./pretty.mjs";
import { childExps, mapChildExps, mapFields } from "./expressions.mjs";
import { addCanonicalPatterns, libraryPatterns, libraryRels } from "./libraries.mjs";
import {
  resolvePatternCanonicalInfo,
  buildUsePreamble,
  canonicalBoundaryFilterSources,
  canonicalPatternEntry,
  patternDefinition,
  relationDefinition,
  targetFromMeta
} from "./canonical-pattern.mjs";

const OBJECT_MAGIC = Buffer.from("KOBJ\n");

function serializeTypePatternGraph(typePatternGraph) {
  return {
    patterns: {
      nodes: typePatternGraph.patterns.nodes,
      parent: typePatternGraph.patterns.parent.map((parent) => parent ?? null)
    },
    edges: typePatternGraph.edges,
    codeId: typePatternGraph.codeId
  };
}

function hydrateTypePatternGraph(serialized) {
  const graph = new TypePatternGraph(codes.register, codes.find);
  graph.patterns.nodes = serialized.patterns.nodes;
  graph.patterns.parent = serialized.patterns.parent.map((parent) => parent ?? undefined);
  graph.edges = serialized.edges;
  graph.codeId = serialized.codeId;
  return graph;
}

function serializeRelation(rel, typeDerivation = rel.typeDerivation) {
  const def = stripDebugFieldsFromExp(stripRelationBoundaryFilters(rel.def, rel.typePatternGraph));
  return {
    def,
    ...(typeDerivation ? { typeDerivation } : {}),
    typePatternGraph: serializeTypePatternGraph(rel.typePatternGraph)
  };
}

function serializeRelations({ rels, compileStats }) {
  const typeDerivations = buildRelTypeDerivations(rels, compileStats);
  return Object.fromEntries(
    Object.entries(rels).map(([name, rel]) => [
      name,
      serializeRelation(rel, typeDerivations[name])
    ])
  );
}

function filterKeys(object, keep) {
  return Object.fromEntries(Object.entries(object).filter(([key]) => keep(key)));
}

const NAME_RE = /^[a-zA-Z0-9_+-][a-zA-Z0-9_?!+-]*$/;

function isSourceName(name) {
  return NAME_RE.test(name) && !name.startsWith("@") && !name.startsWith(":");
}

const META_TYPES = ["code", "pattern", "rel"];

function addOrigin(meta, hash, type, origin) {
  if (!hash) return;
  origin.type = type;
  const entry = (meta[hash] ??= { type, origins: [] });
  if (entry.type !== type) {
    if (entry.type === "code" || type === "code") {
      throw new Error(
        `Metadata type conflict for ${hash}: ` +
        `${entry.type} vs ${type}`
      );
    }
    entry.type = "rel";
  }
  if (type === "pattern" && origin.params) {
    entry.params = origin.params;
  }
  if (entry.origins.some((existing) =>
    existing.source === origin.source &&
    existing.name === origin.name &&
    existing.compiledAt === origin.compiledAt &&
    (existing.type || entry.type) === type
  )) {
    return;
  }
  entry.origins.push(origin);
}

const TYPE_DERIVATION_STATUSES = new Set(["converged", "not-converged", "unknown"]);

function validTypeDerivationStatus(status) {
  return TYPE_DERIVATION_STATUSES.has(status) ? status : "unknown";
}

function compileStatsByRelName(compileStats = {}) {
  const byName = {};
  for (const scc of compileStats.sccs || []) {
    for (const member of scc.members || []) {
      byName[member] = scc;
    }
  }
  return byName;
}

function isBoundaryFilter(exp, typePatternGraph, patternId) {
  const root = typePatternGraph.find(patternId);
  return exp?.op === "filter" &&
    exp.patterns?.length === 2 &&
    exp.patterns.every((id) => typePatternGraph.find(id) === root);
}

function sourceRange(node) {
  return {
    ...(node?.start ? { start: node.start } : {}),
    ...(node?.end ? { end: node.end } : {})
  };
}

function stripRelationBoundaryFilters(exp, typePatternGraph = null) {
  if (!exp || typePatternGraph == null) return exp;
  const [inputPattern, outputPattern] = exp.patterns || [];
  if (inputPattern == null || outputPattern == null) return exp;

  const identity = () => ({ op: "identity", patterns: [...exp.patterns], ...sourceRange(exp) });
  if (isBoundaryFilter(exp, typePatternGraph, inputPattern) && isBoundaryFilter(exp, typePatternGraph, outputPattern)) {
    return identity();
  }

  if (exp.op !== "comp") return exp;
  const parts = [...exp.comp];
  if (isBoundaryFilter(parts[0], typePatternGraph, inputPattern)) parts.shift();
  if (isBoundaryFilter(parts.at(-1), typePatternGraph, outputPattern)) parts.pop();
  if (parts.length === exp.comp.length) return exp;
  if (parts.length === 0) return identity();
  if (parts.length === 1) return { ...parts[0], patterns: [...exp.patterns] };
  return { ...exp, comp: parts };
}

function stripDebugFieldsFromFilter(filter) {
  const { start, end, fields, ...rest } = filter;
  return fields ? { ...rest, fields: mapFields(fields, stripDebugFieldsFromFilter) } : rest;
}

function stripDebugFieldsFromExp(exp) {
  const { start, end, ...rest } = exp;
  return rest.op === "filter"
    ? { ...rest, filter: stripDebugFieldsFromFilter(rest.filter) }
    : mapChildExps(rest, stripDebugFieldsFromExp);
}

function stripDebugFieldsFromCodes(codeTable) {
  return mapFields(codeTable, ({ start, end, ...rest }) => rest);
}

// The range of the first expression or filter, from the outside in, that has one.
function firstSourceRange(node) {
  const range = sourceRange(node);
  if (range.start || range.end) return range;
  const children = node.op === "filter" ? [node.filter] : [...childExps(node), ...Object.values(node.fields || {})];
  for (const child of children) {
    const childRange = firstSourceRange(child);
    if (childRange) return childRange;
  }
  return null;
}

function originFromSourceNode(source, name, compiledAt, node) {
  return { source, name, compiledAt, ...sourceRange(node) };
}

function buildRelTypeDerivation(rel, sccStats) {
  const existing = rel?.typeDerivation || {};
  const status = sccStats
    ? (sccStats.converged ? "converged" : "not-converged")
    : validTypeDerivationStatus(existing.status);
  return { status };
}

function buildRelTypeDerivations(rels, compileStats) {
  const statsByName = compileStatsByRelName(compileStats);
  return Object.fromEntries(
    Object.entries(rels || {}).map(([name, rel]) => [
      name,
      buildRelTypeDerivation(rel, statsByName[name])
    ])
  );
}

function mergeMetaEntries(...metas) {
  const merged = {};
  for (const meta of metas) {
    for (const [hash, entry] of Object.entries(meta || {})) {
      const type = entry?.type;
      if (!META_TYPES.includes(type)) continue;
      for (const origin of entry.origins || []) {
        if (!origin?.name) continue;
        addOrigin(merged, hash, type, { ...origin });
      }
    }
  }
  return merged;
}

function patternOrigin(source, name, compiledAt, pat, info) {
  return {
    source,
    name,
    params: pat.params || [],
    aliasArgs: info.aliasArgs || pat.params || [],
    compiledAt,
    ...sourceRange(pat.filter)
  };
}

function buildMeta(annotated, source, options = {}) {
  const meta = {};
  const representatives = annotated.representatives || {};
  const relAlias = annotated.relAlias || {};
  const now = new Date().toISOString();

  for (const [name, hash] of Object.entries(representatives)) {
    if (!isSourceName(name)) continue;
    addOrigin(meta, hash, "code", originFromSourceNode(
      source,
      name,
      now,
      annotated.sourceDefs?.codes?.[name]
    ));
  }

  for (const [name, hash] of Object.entries(relAlias)) {
    const rel = annotated.rels?.[name];
    if (!rel) continue;
    if (name === "__main__" || isSourceName(name)) {
      const node = firstSourceRange(stripRelationBoundaryFilters(rel.def, rel.typePatternGraph));
      addOrigin(meta, hash, "rel", originFromSourceNode(source, name, now, node));
    }
  }

  const patterns = annotated.sourceDefs?.patterns || {};
  const allPatterns = Object.assign(
    addCanonicalPatterns({}, options.libraries),
    options.patterns,
    patterns
  );

  for (const [name, pat] of Object.entries(patterns)) {
    if (!isSourceName(name)) continue;
    const info = resolvePatternCanonicalInfo(name, pat, {
      patterns: allPatterns,
      libraries: options.libraries || []
    });
    if (info.hash) {
      addOrigin(
        meta,
        info.hash,
        "pattern",
        patternOrigin(source, name, now, pat, info)
      );
    }
  }
  return meta;
}

function importedLibraryMeta(libraries = []) {
  return mergeMetaEntries(...libraries.map((library) => library.meta || {}));
}

function isEofParseError(error) {
  return error?.hash?.token === "EOF" || /got 'EOF'|Expecting/.test(error?.message || "");
}

function annotateLibrary(script, options = {}) {
  try {
    return annotate(script, options);
  } catch (error) {
    if (!isEofParseError(error)) throw error;
    return annotate(`${script}\n()`, options);
  }
}

function collectReachable(mainName, rels, allCodes) {
  const reachableRels = new Set();
  const reachableCodes = new Set();

  function walkExp(exp) {
    switch (exp.op) {
      case "ref":
        if (exp.ref in rels && !reachableRels.has(exp.ref)) {
          reachableRels.add(exp.ref);
          walkExp(rels[exp.ref].def);
        }
        break;
      case "code":
        walkCode(exp.code);
        break;
      case "filter":
        walkFilter(exp.filter);
        break;
      default:
        childExps(exp).forEach(walkExp);
    }
  }

  function walkFilter(filter) {
    if (filter.type === "code") walkCode(filter.code);
    Object.values(filter.fields || {}).forEach(walkFilter);
  }

  function walkCode(hash) {
    if (!hash || reachableCodes.has(hash)) return;
    if (!(hash in allCodes)) return;
    reachableCodes.add(hash);
    const code = allCodes[hash];
    Object.values(code[code.code] || {}).forEach(walkCode);
  }

  // Walk from main
  reachableRels.add(mainName);
  walkExp(rels[mainName].def);

  // Also collect codes referenced in typePatternGraphs of reachable rels
  for (const relName of reachableRels) {
    Object.keys(rels[relName].typePatternGraph?.codeId || {}).forEach(walkCode);
  }

  return { reachableRels, reachableCodes };
}

function describeAnnotated(annotated, options) {
  return {
    allCodes: stripDebugFieldsFromCodes(codes.dump()),
    rels: serializeRelations(annotated),
    meta: mergeMetaEntries(
      importedLibraryMeta(options.libraries),
      buildMeta(annotated, options.source || null, options)
    )
  };
}

function compileObject(script, options = {}) {
  const annotated = annotate(script, options);
  const { allCodes, rels, meta } = describeAnnotated(annotated, options);

  // Prune to reachable from main
  const { reachableRels, reachableCodes } = collectReachable("__main__", rels, allCodes);
  const reachableRelHashes = new Set(
    [...reachableRels].map((name) => annotated.relAlias[name] || name)
  );

  return {
    format: "k-object",
    codes: filterKeys(allCodes, (hash) => reachableCodes.has(hash)),
    rels: filterKeys(rels, (name) => reachableRels.has(name)),
    relAlias: annotated.relAlias,
    compileStats: annotated.compileStats,
    meta: filterKeys(meta, (hash) =>
      reachableRels.has(hash) || reachableRelHashes.has(hash) || reachableCodes.has(hash)
    ),
    main: "__main__"
  };
}

function compileLibrary(script, options = {}) {
  const annotated = annotateLibrary(script, options);
  const { allCodes, rels, meta } = describeAnnotated(annotated, options);
  const libraries = options.libraries || [];
  const isNotMain = (name) => name !== "__main__";

  // Key rels by canonical hash, rewrite internal refs to canonical hashes
  const libRelAlias = Object.assign({}, ...libraries.map((lib) => lib.relAlias), annotated.relAlias);
  const libRels = Object.assign({}, ...libraries.map((lib) => filterKeys(libraryRels(lib), isNotMain)));
  for (const [name, rel] of Object.entries(filterKeys(rels, isNotMain))) {
    libRels[libRelAlias[name] || name] = {
      ...rel,
      def: rewriteRefsInExp(rel.def, {}, libRelAlias)
    };
  }

  const inheritedPatterns = Object.assign({}, ...libraries.map((lib) =>
    filterKeys(libraryPatterns(lib), (name) => !name.startsWith("@"))
  ));
  const patternAlias = Object.assign({}, ...libraries.map((lib) => lib.patternAlias));
  const libPatterns = Object.assign(
    addCanonicalPatterns({}, libraries),
    options.patterns,
    annotated.sourceDefs.patterns
  );
  for (const [name, pat] of Object.entries(libPatterns)) {
    if (name.startsWith("@")) continue;
    const info = resolvePatternCanonicalInfo(name, pat, { patterns: libPatterns, libraries });
    if (info.hash) {
      patternAlias[name] = info.hash;
      libPatterns[info.hash] ||= canonicalPatternEntry(info, pat);
    }
  }

  const exportedPatterns = { ...inheritedPatterns, ...libPatterns };

  const libraryMetaHashes = new Set([
    ...Object.keys(allCodes),
    ...Object.keys(libRels),
    ...Object.values(patternAlias),
    ...Object.keys(exportedPatterns).filter((k) => k.startsWith("@"))
  ]);

  return {
    format: "k-object",
    codes: allCodes,
    rels: libRels,
    relAlias: libRelAlias,
    patternAlias,
    compileStats: annotated.compileStats,
    meta: filterKeys(meta, (hash) => libraryMetaHashes.has(hash)),
    patterns: exportedPatterns,
    source: options.source || null,
    main: null
  };
}

function hydrateObject(object) {
  if (object?.format !== "k-object") {
    throw new Error("Unsupported k object file");
  }
  codes.load(object.codes);
  return {
    ...object,
    rels: mapFields(object.rels, (rel) => ({
      ...rel,
      typePatternGraph: hydrateTypePatternGraph(rel.typePatternGraph)
    })),
    patterns: object.patterns || {},
    patternAlias: object.patternAlias || {}
  };
}

function ensureHydrated(object) {
  return isHydratedObject(object) ? object : hydrateObject(object);
}

function loadLibrary(object) {
  const hydrated = ensureHydrated(object);
  if (hydrated.main != null) {
    throw new Error("Expected a library (main: null), got an executable");
  }
  return hydrated;
}

function isHydratedObject(object) {
  if (object?.rels) {
    const firstRel = Object.values(object.rels)[0];
    return firstRel?.typePatternGraph instanceof TypePatternGraph;
  }
  return false;
}

function encodeObject(object) {
  if (object.main == null) return encodeLibrary(object);
  const payload = Buffer.from(JSON.stringify(object), "utf8");
  if (payload.length > 0xffffffff) {
    throw new Error("k object payload is too large");
  }

  const header = Buffer.alloc(OBJECT_MAGIC.length + 4);
  OBJECT_MAGIC.copy(header, 0);
  header.writeUInt32BE(payload.length, OBJECT_MAGIC.length);
  return Buffer.concat([header, payload]);
}

function decodeObject(buffer) {
  if (!Buffer.isBuffer(buffer)) {
    throw new Error("k object input must be a Buffer");
  }
  const trimmed = buffer.toString("utf8").trimStart();
  if (trimmed.startsWith("{")) {
    return hydrateObject(JSON.parse(trimmed));
  }
  if (buffer.length < OBJECT_MAGIC.length || !buffer.subarray(0, OBJECT_MAGIC.length).equals(OBJECT_MAGIC)) {
    throw new Error("Invalid k object file header");
  }

  const length = buffer.readUInt32BE(OBJECT_MAGIC.length);
  const payloadStart = OBJECT_MAGIC.length + 4;
  const payloadEnd = payloadStart + length;
  if (payloadEnd !== buffer.length) {
    throw new Error("Invalid k object file length");
  }

  return hydrateObject(JSON.parse(buffer.subarray(payloadStart, payloadEnd).toString("utf8")));
}

function encodeLibrary(object) {
  return Buffer.from(JSON.stringify(object), "utf8");
}

function decodeLibrary(buffer) {
  return loadLibrary(decodeObject(buffer));
}

function compileObjectBuffer(script, options = {}) {
  return encodeObject(compileObject(script, options));
}

function compileLibraryBuffer(script, options = {}) {
  return encodeLibrary(compileLibrary(script, options));
}

function runObject(object, value) {
  const { rels, main } = ensureHydrated(object);
  run.defs = { rels };
  return run_rel(codes.find, rels[main], value, main);
}

function objectToFunction(object) {
  const hydrated = ensureHydrated(object);
  return (value) => runObject(hydrated, value);
}

function runConvergedObject(object, value) {
  const { rels, main } = ensureHydrated(object);
  const mainRel = rels[main];
  assertConvergedRel(mainRel, main);
  run_converged.defs = { rels };
  return run_converged(codes.find, mainRel.def, value, mainRel.typePatternGraph, {
    requireConverged: true
  });
}

function objectToConvergedFunction(object) {
  const hydrated = ensureHydrated(object);
  return (value) => runConvergedObject(hydrated, value);
}

function hashBody(hash) {
  return hash.startsWith("@") ? hash.slice(1) : hash;
}

function shortestUniqueAliases(hashes, minimumLength = 4) {
  const sorted = [...new Set(hashes)].sort();
  const aliases = {};

  for (const hash of sorted) {
    const base = hashBody(hash);
    let length = Math.min(minimumLength, base.length);
    while (
      sorted.some((other) =>
        other !== hash && hashBody(other).startsWith(base.slice(0, length))
      )
    ) {
      length += 1;
      if (length > base.length) {
        throw new Error(`Cannot derive unique prefix alias for ${hash}`);
      }
    }
    aliases[hash] = base.slice(0, length);
  }

  return aliases;
}

function rewriteCodesInFilter(filter, aliases) {
  const rewritten = { ...filter };
  if (rewritten.type === "code" && aliases[rewritten.code]) {
    rewritten.code = aliases[rewritten.code];
  }
  if (rewritten.fields) {
    rewritten.fields = mapFields(rewritten.fields, (child) => rewriteCodesInFilter(child, aliases));
  }
  return rewritten;
}

function rewriteRefsInExp(exp, aliases, relAliases) {
  const rewritten = mapChildExps(exp, (child) => rewriteRefsInExp(child, aliases, relAliases));
  switch (rewritten.op) {
    case "filter":
      rewritten.filter = rewriteCodesInFilter(rewritten.filter, aliases);
      break;
    case "code":
      if (aliases[rewritten.code]) rewritten.code = aliases[rewritten.code];
      break;
    case "ref": {
      const ref = relAliases[rewritten.ref] || rewritten.ref;
      rewritten.ref = aliases[ref] || ref;
      break;
    }
  }
  return rewritten;
}

function boundaryFilterSources(typePatternGraph, patternIds, aliases) {
  return patterns2filters(typePatternGraph, ...patternIds)
    .map((filter) => prettyRel({
      op: "filter",
      filter: rewriteCodesInFilter(filter, aliases)
    }));
}

function prettyRelation(rel, aliases = {}, relAliases = {}, options = {}) {
  const boundary = [rel.def.patterns[0], rel.def.patterns[1]];
  const [inputFilter, outputFilter] = options.canonicalPatterns ?? true
    ? canonicalBoundaryFilterSources(rel.typePatternGraph, boundary, options)
    : boundaryFilterSources(rel.typePatternGraph, boundary, aliases);
  const body = rewriteRefsInExp(
    stripRelationBoundaryFilters(stripDebugFieldsFromExp(rel.def), rel.typePatternGraph),
    aliases,
    relAliases
  );
  return [
    inputFilter,
    prettyRel(body),
    outputFilter
  ].join(" ");
}

function decompileObject(object) {
  const hydrated = ensureHydrated(object);
  const rels = hydrated.rels;
  const relAliases = hydrated.relAlias || {};
  const aliases = shortestUniqueAliases([
    ...Object.keys(hydrated.codes),
    ...Object.values(relAliases),
    ...Object.keys(rels).map((name) => relAliases[name] || name)
  ]);

  const emittedRelAliases = new Set();
  const relDefForName = (name) => {
    const rel = rels[name];
    if (!rel) return null;
    const relName = relAliases[name] || name;
    if (emittedRelAliases.has(relName)) return null;
    emittedRelAliases.add(relName);
    return `${aliases[relName] || relName} = ${prettyRelation(rel, aliases, relAliases, { canonicalPatterns: false })};`;
  };
  const compileStats = hydrated.compileStats;
  const sccs = compileStats?.sccs || [];
  const relGroups = sccs.map(({ members }) =>
    members.map(relDefForName).filter((line) => line != null)
  ).filter((group) => group.length > 0);
  const missingRelGroup = Object.keys(rels)
    .filter((name) => !sccs.some(({ members }) => members.includes(name)))
    .map(relDefForName)
    .filter((line) => line != null);
  if (missingRelGroup.length > 0) relGroups.push(missingRelGroup);
  const relDefs = relGroups.flatMap((group, index) =>
    index === 0 ? group : ["", ...group]
  );

  if (hydrated.main == null) {
    // Library: no main section
    return [
      "----- rels -----",
      ...relDefs,
      ""
    ].join("\n");
  }

  const mainRel = relAliases[hydrated.main] || hydrated.main;
  const mainRelDef = rels[hydrated.main];
  const [mainInputFilter, mainOutputFilter] = boundaryFilterSources(
    mainRelDef.typePatternGraph,
    [mainRelDef.def.patterns[0], mainRelDef.def.patterns[1]],
    aliases
  );
  const main = [
    mainInputFilter,
    aliases[mainRel] || mainRel,
    mainOutputFilter
  ].join(" ");

  return [
    "----- rels -----",
    ...relDefs,
    "----- main -----",
    main,
    ""
  ].join("\n");
}

function decompileObjectBuffer(buffer) {
  return decompileObject(decodeObject(buffer));
}

function compareAliasEntries(left, right) {
  return (
    META_TYPES.indexOf(left.type) - META_TYPES.indexOf(right.type) ||
    left.name.localeCompare(right.name) ||
    compareMaybeTimestamp(left.compiledAt, right.compiledAt) ||
    left.hash.localeCompare(right.hash) ||
    left.source.localeCompare(right.source)
  );
}

function compareMaybeTimestamp(left, right) {
  if (left == null && right == null) return 0;
  if (left == null) return 1;
  if (right == null) return -1;
  return left.localeCompare(right);
}

function originComment(origin) {
  return JSON.stringify({
    ...(origin.source == null ? {} : { source: origin.source }),
    ...(origin.compiledAt == null ? {} : { compiledAt: origin.compiledAt })
  });
}

function extractAliasesFromObject(object) {
  const hydrated = ensureHydrated(object);
  const entries = [];

  for (const [hash, entry] of Object.entries(hydrated.meta || {})) {
    for (const origin of entry.origins || []) {
      const type = origin.type || entry?.type;
      if (!META_TYPES.includes(type)) continue;
      if (!origin?.name || origin.name === "__main__" || !isSourceName(origin.name)) continue;
      entries.push({
        ...targetFromMeta(hash, entry, origin),
        type,
        name: origin.name,
        source: origin.source || "",
        compiledAt: origin.compiledAt,
        comment: originComment(origin)
      });
    }
  }

  entries.sort(compareAliasEntries);

  const activeEntries = new Set();
  for (let i = 0; i < entries.length; i++) {
    const next = entries[i + 1];
    if (
      !next ||
      next.type !== entries[i].type ||
      next.name !== entries[i].name
    ) {
      activeEntries.add(entries[i]);
    }
  }

  const lines = [];
  let lastType = null;
  for (const entry of entries) {
    if (lastType != null && lastType !== entry.type) lines.push("");
    lastType = entry.type;
    let definition;
    if (entry.type === "pattern") definition = patternDefinition(entry.name, entry);
    else definition = (entry.type === "code" ? "$ " : "") + relationDefinition(entry.name, entry);
    const line = `${definition} # ${entry.comment}`;
    lines.push(activeEntries.has(entry) ? line : `# ${line}`);
  }

  return `${lines.join("\n")}${lines.length === 0 ? "" : "\n"}`;
}

function extractAliasesFromObjectBuffer(buffer) {
  return extractAliasesFromObject(decodeObject(buffer));
}

export {
  buildRelTypeDerivations,
  compileObject,
  compileObjectBuffer,
  compileLibrary,
  compileLibraryBuffer,
  encodeObject,
  encodeLibrary,
  decodeObject,
  decodeLibrary,
  hydrateObject,
  isHydratedObject,
  loadLibrary,
  runObject,
  runConvergedObject,
  objectToFunction,
  objectToConvergedFunction,
  prettyRelation,
  decompileObject,
  decompileObjectBuffer,
  extractAliasesFromObject,
  extractAliasesFromObjectBuffer,
  buildUsePreamble
};

export default {
  compileObject,
  compileObjectBuffer,
  compileLibrary,
  compileLibraryBuffer,
  encodeObject,
  encodeLibrary,
  decodeObject,
  decodeLibrary,
  hydrateObject,
  loadLibrary,
  runObject,
  runConvergedObject,
  objectToFunction,
  objectToConvergedFunction,
  prettyRelation,
  decompileObject,
  decompileObjectBuffer,
  extractAliasesFromObject,
  extractAliasesFromObjectBuffer,
  buildUsePreamble
};
