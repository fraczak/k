import { annotate } from "./index.mjs";
import run, { run_rel, run_converged } from "./run.mjs";
import codes from "./codes.mjs";
import {
  resolvePatternCanonicalInfo,
  buildUsePreamble,
  canonicalBoundaryFilterSources
} from "./canonical-pattern.mjs";
import {
  isSourceName,
  stripRelationBoundaryFilters,
  stripDebugFieldsFromExp,
  stripDebugFieldsFromCodes,
  hydrateObject,
  isHydratedObject,
  loadLibrary,
  encodeObject,
  encodeLibrary,
  decodeObject,
  decodeLibrary,
  prettyRelationWithBoundary,
  decompileObject,
  decompileObjectBuffer,
  extractAliasesFromObject,
  extractAliasesFromObjectBuffer
} from "./objects/format.mjs";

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

function serializeRelation(rel, typeDerivation = rel.typeDerivation) {
  const def = stripDebugFieldsFromExp(stripRelationBoundaryFilters(rel.def, rel.typePatternGraph));
  return {
    def,
    ...(typeDerivation ? { typeDerivation } : {}),
    typePatternGraph: serializeTypePatternGraph(rel.typePatternGraph)
  };
}

function serializeAnnotated(annotated) {
  const typeDerivations = buildRelTypeDerivations(annotated.rels, annotated.compileStats);
  return {
    rels: Object.fromEntries(
      Object.entries(annotated.rels).map(([name, rel]) => [
        name,
        serializeRelation(rel, typeDerivations[name])
      ])
    ),
    representatives: annotated.representatives,
    relAlias: annotated.relAlias,
    compileStats: annotated.compileStats
  };
}

function addOrigin(meta, hash, type, origin) {
  if (!hash) return;
  origin.type = type;
  if (!meta[hash]) {
    meta[hash] = { type, origins: [] };
  } else if (meta[hash].type == null) {
    meta[hash].type = type;
  } else if (meta[hash].type !== type) {
    if (
      (meta[hash].type === "rel" && type === "pattern") ||
      (meta[hash].type === "pattern" && type === "rel")
    ) {
      if (type === "rel") meta[hash].type = "rel";
    } else {
      throw new Error(
        `Metadata type conflict for ${hash}: ` +
        `${meta[hash].type} vs ${type}`
      );
    }
  }
  if (type === "pattern" && origin.params) {
    meta[hash].params = origin.params;
  }
  if (meta[hash].origins.some((existing) =>
    existing.source === origin.source &&
    existing.name === origin.name &&
    existing.compiledAt === origin.compiledAt &&
    (existing.type || meta[hash].type) === type
  )) {
    return;
  }
  meta[hash].origins.push(origin);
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

function firstFilterSourceRange(filter) {
  if (!filter) return null;
  if (filter.start || filter.end) {
    return {
      ...(filter.start ? { start: filter.start } : {}),
      ...(filter.end ? { end: filter.end } : {})
    };
  }
  for (const child of Object.values(filter.fields || {})) {
    const range = firstFilterSourceRange(child);
    if (range) return range;
  }
  return null;
}

function firstExpSourceRange(exp) {
  if (!exp) return null;
  if (exp.start || exp.end) {
    return {
      ...(exp.start ? { start: exp.start } : {}),
      ...(exp.end ? { end: exp.end } : {})
    };
  }
  switch (exp.op) {
    case "filter":
      return firstFilterSourceRange(exp.filter);
    case "comp":
      for (const child of exp.comp) {
        const range = firstExpSourceRange(child);
        if (range) return range;
      }
      return null;
    case "union":
      for (const child of exp.union) {
        const range = firstExpSourceRange(child);
        if (range) return range;
      }
      return null;
    case "product":
      for (const { exp: child } of exp.product) {
        const range = firstExpSourceRange(child);
        if (range) return range;
      }
      return null;
    default:
      return null;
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

function relationOrigin(source, name, compiledAt, rel) {
  const printableDef = stripRelationBoundaryFilters(rel.def, rel.typePatternGraph);
  const range = firstExpSourceRange(printableDef);
  return {
    source,
    name,
    compiledAt,
    ...(range?.start ? { start: range.start } : {}),
    ...(range?.end ? { end: range.end } : {})
  };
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
      if (
        type !== "code" &&
        type !== "rel" &&
        type !== "pattern"
      ) {
        continue;
      }
      for (const origin of entry.origins || []) {
        if (!origin?.name) continue;
        addOrigin(merged, hash, type, { ...origin });
      }
    }
  }
  return merged;
}

function patternOrigin(source, name, compiledAt, pat, info) {
  const node = pat?.filter;
  return {
    source,
    name,
    params: pat?.params || [],
    aliasArgs: info?.aliasArgs || pat?.params || [],
    compiledAt,
    ...(node?.start ? { start: node.start } : {}),
    ...(node?.end ? { end: node.end } : {})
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
      addOrigin(meta, hash, "rel", relationOrigin(source, name, now, rel));
    }
  }

  const patterns = annotated.sourceDefs?.patterns || {};
  const allPatterns = {};
  if (options.libraries) {
    for (const lib of options.libraries) {
      const lp =
        lib.patterns ||
        lib.defs?.patterns ||
        lib.sourceDefs?.patterns ||
        {};
      for (const [patName, patDef] of Object.entries(lp)) {
        if (patName.startsWith("@") && !(patName in allPatterns)) {
          allPatterns[patName] = patDef;
        }
      }
    }
  }
  if (options.patterns) {
    Object.assign(allPatterns, options.patterns);
  }
  Object.assign(allPatterns, patterns);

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
    if (!exp) return;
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
      case "comp":
        exp.comp.forEach(walkExp);
        break;
      case "union":
        exp.union.forEach(walkExp);
        break;
      case "product":
        exp.product.forEach(({ exp: e }) => walkExp(e));
        break;
    }
  }

  function walkFilter(filter) {
    if (!filter) return;
    if (filter.type === "code") walkCode(filter.code);
    if (filter.fields) Object.values(filter.fields).forEach(walkFilter);
  }

  function walkCode(hash) {
    if (!hash || reachableCodes.has(hash)) return;
    if (!(hash in allCodes)) return;
    reachableCodes.add(hash);
    const code = allCodes[hash];
    const fields = code[code.code];
    if (fields) Object.values(fields).forEach(walkCode);
  }

  // Walk from main
  reachableRels.add(mainName);
  walkExp(rels[mainName].def);

  // Also collect codes referenced in typePatternGraphs of reachable rels
  for (const relName of reachableRels) {
    const rel = rels[relName];
    if (rel.typePatternGraph) {
      const codeId = rel.typePatternGraph.codeId || (rel.typePatternGraph.codeId);
      if (codeId) Object.keys(codeId).forEach(walkCode);
    }
  }

  return { reachableRels, reachableCodes };
}

function compileObject(script, options = {}) {
  const annotated = annotate(script, options);
  const allCodes = stripDebugFieldsFromCodes(codes.dump());
  const serialized = serializeAnnotated(annotated);
  const meta = mergeMetaEntries(
    importedLibraryMeta(options.libraries),
    buildMeta(annotated, options.source || null, options)
  );

  // Prune to reachable from main
  const { reachableRels, reachableCodes } = collectReachable("__main__", serialized.rels, allCodes);
  const prunedCodes = Object.fromEntries(
    Object.entries(allCodes).filter(([h]) => reachableCodes.has(h))
  );
  const prunedRels = Object.fromEntries(
    Object.entries(serialized.rels).filter(([name]) => reachableRels.has(name))
  );
  const reachableRelHashes = new Set(
    [...reachableRels].map((name) => serialized.relAlias?.[name] || name)
  );
  const prunedMeta = Object.fromEntries(
    Object.entries(meta).filter(([h]) => reachableRels.has(h) || reachableRelHashes.has(h) || reachableCodes.has(h))
  );

  return {
    format: "k-object",
    codes: prunedCodes,
    rels: prunedRels,
    relAlias: serialized.relAlias,
    compileStats: serialized.compileStats,
    meta: prunedMeta,
    main: "__main__"
  };
}

function rewriteRefsToCanonical(exp, relAlias) {
  if (!exp) return exp;
  const rewritten = { ...exp };
  switch (exp.op) {
    case "ref":
      if (relAlias[exp.ref]) rewritten.ref = relAlias[exp.ref];
      break;
    case "comp":
      rewritten.comp = exp.comp.map(e => rewriteRefsToCanonical(e, relAlias));
      break;
    case "union":
      rewritten.union = exp.union.map(e => rewriteRefsToCanonical(e, relAlias));
      break;
    case "product":
      rewritten.product = exp.product.map(({ label, exp: e }) => ({
        label, exp: rewriteRefsToCanonical(e, relAlias)
      }));
      break;
  }
  return rewritten;
}

function compileLibrary(script, options = {}) {
  const annotated = annotateLibrary(script, options);
  const allCodes = stripDebugFieldsFromCodes(codes.dump());
  const serialized = serializeAnnotated(annotated);
  const meta = mergeMetaEntries(
    importedLibraryMeta(options.libraries),
    buildMeta(annotated, options.source || null, options)
  );

  const libRelAlias = {};
  if (options.libraries) {
    for (const lib of options.libraries) {
      Object.assign(libRelAlias, lib.relAlias || {});
    }
  }
  Object.assign(libRelAlias, serialized.relAlias || {});

  // Key rels by canonical hash, rewrite internal refs to canonical hashes
  const libRels = {};
  if (options.libraries) {
    for (const lib of options.libraries) {
      const lr = lib.rels || lib.defs?.rels || {};
      for (const [name, rel] of Object.entries(lr)) {
        if (name !== "__main__") {
          libRels[name] = rel;
        }
      }
    }
  }
  for (const [name, rel] of Object.entries(serialized.rels)) {
    if (name === "__main__") continue;
    if (rel._library) continue;
    const canonicalName = libRelAlias[name] || name;
    const { varRefs, ...relWithoutVarRefs } = rel;
    libRels[canonicalName] = {
      ...relWithoutVarRefs,
      def: rewriteRefsToCanonical(rel.def, libRelAlias)
    };
  }
  const libPatterns = {};
  const inheritedPatterns = {};
  const patternAlias = {};
  if (options.libraries) {
    for (const lib of options.libraries) {
      const lp =
        lib.patterns ||
        lib.defs?.patterns ||
        lib.sourceDefs?.patterns ||
        {};
      for (const [k, v] of Object.entries(lp)) {
        if (k.startsWith("@")) {
          if (!(k in libPatterns)) libPatterns[k] = v;
        } else {
          inheritedPatterns[k] = v;
        }
      }
      Object.assign(patternAlias, lib.patternAlias || {});
    }
  }
  if (options.patterns) {
    Object.assign(libPatterns, options.patterns);
  }
  if (annotated.sourceDefs?.patterns) {
    Object.assign(libPatterns, annotated.sourceDefs.patterns);
  }

  for (const [name, pat] of Object.entries(libPatterns)) {
    if (name.startsWith("@")) continue;
    const info = resolvePatternCanonicalInfo(name, pat, {
      patterns: libPatterns,
      libraries: options.libraries || []
    });
    if (info.hash) {
      patternAlias[name] = info.hash;
      if (!libPatterns[info.hash]) {
        libPatterns[info.hash] = {
          params:
            info.canonicalParams ||
            info.params ||
            pat.params ||
            [],
          filter: info.canonicalFilterAst || pat.filter,
          _canonical: info.hash,
          _canonicalDef: info.def,
          _canonicalParams: info.canonicalParams,
          _graphParams: info.canonicalParams,
          _aliasArgs: info.canonicalParams || [],
          _canonicalFilterAst: info.canonicalFilterAst
        };
      }
    }
  }

  const exportedPatterns = { ...inheritedPatterns, ...libPatterns };

  const libraryMetaHashes = new Set([
    ...Object.keys(allCodes),
    ...Object.keys(libRels),
    ...Object.values(patternAlias),
    ...Object.keys(exportedPatterns).filter((k) => k.startsWith("@"))
  ]);
  const libMeta = Object.fromEntries(
    Object.entries(meta).filter(([hash]) => libraryMetaHashes.has(hash))
  );

  return {
    format: "k-object",
    codes: allCodes,
    rels: libRels,
    relAlias: libRelAlias,
    patternAlias,
    compileStats: serialized.compileStats,
    meta: libMeta,
    patterns: exportedPatterns,
    source: options.source || null,
    main: null
  };
}

function compileObjectBuffer(script, options = {}) {
  return encodeObject(compileObject(script, options));
}

function compileLibraryBuffer(script, options = {}) {
  return encodeLibrary(compileLibrary(script, options));
}

function getRels(hydrated) {
  return hydrated.rels;
}

function runObject(object, value) {
  const hydrated = isHydratedObject(object) ? object : hydrateObject(object);
  const rels = getRels(hydrated);
  run.defs = { rels };
  const mainRel = rels[hydrated.main];
  return run_rel(codes.find, mainRel, value, hydrated.main);
}

function objectToFunction(object) {
  const hydrated = isHydratedObject(object) ? object : hydrateObject(object);
  return (value) => runObject(hydrated, value);
}

function assertRelConverged(rel, name) {
  const status = rel?.typeDerivation?.status || "unknown";
  if (status !== "converged") {
    throw new Error(`Cannot run '${name}' without envelopes: type derivation is ${status}`);
  }
}

function runConvergedObject(object, value) {
  const hydrated = isHydratedObject(object) ? object : hydrateObject(object);
  const rels = getRels(hydrated);
  const mainRel = rels[hydrated.main];
  assertRelConverged(mainRel, hydrated.main);
  run_converged.defs = { rels };
  return run_converged(codes.find, mainRel.def, value, mainRel.typePatternGraph, {
    requireConverged: true
  });
}

function objectToConvergedFunction(object) {
  const hydrated = isHydratedObject(object) ? object : hydrateObject(object);
  return (value) => runConvergedObject(hydrated, value);
}

function prettyRelation(rel, aliases = {}, relAliases = {}, options = {}) {
  const useCanonical = options.canonicalPatterns ?? true;
  const boundaryFn = useCanonical
    ? (graph, patternIds) => canonicalBoundaryFilterSources(graph, patternIds, options)
    : null;
  return prettyRelationWithBoundary(rel, aliases, relAliases, boundaryFn);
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
