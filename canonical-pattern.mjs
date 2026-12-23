// canonical-pattern.mjs
// Canonical representation, hash resolution, and export helpers.

import { annotate } from "./index.mjs";
import {
  isolatePatterns,
  patternFilter,
  patternGraphToCanonical,
  patterns2filters,
  prettyFilter
} from "./pretty.mjs";
import { patternToPropertyList } from "./codecs/runtime/pattern-json.mjs";
import { exportPatternGraph } from "./codecs/runtime/codec.mjs";
import { mapFields } from "./expressions.mjs";
import { addCanonicalPatterns, parseUseSpecs } from "./libraries.mjs";
import { closedPatternToCodeHash } from "./repl-codecs.mjs";
import { expandFilter, isWildcard } from "./named-patterns.mjs";

// Names given to nodes ("{...}=X"), as opposed to references to them.
function collectFilterKnots(filter) {
  const knots = new Set();
  function walk(node) {
    if (node.name && node.type !== "name") knots.add(node.name);
    Object.values(node.fields || {}).forEach(walk);
  }
  walk(filter);
  return knots;
}

function skeletonizeFilter(filter, knots) {
  let leafIdx = 0;
  function walk(node) {
    const isKnot = node.name && (node.type !== "name" || knots.has(node.name));
    if (!isKnot && (node.type === "name" || node.type === null)) {
      return {
        type: "name",
        name: `__LEAF_${leafIdx++}__`,
        open: true
      };
    }
    return node.fields ? { ...node, fields: mapFields(node.fields, walk) } : { ...node };
  }
  return walk(filter);
}

// Maps each name in the filter to the label paths it is found at.
function collectNamePaths(filter) {
  const paths = new Map();
  function walk(node, path) {
    if (node.name) {
      if (!paths.has(node.name)) paths.set(node.name, []);
      paths.get(node.name).push(path);
    }
    for (const label of Object.keys(node.fields || {}).sort()) {
      walk(node.fields[label], [...path, label]);
    }
  }
  walk(filter, []);
  return paths;
}

function findVarAtPath(filter, path) {
  return path.reduce((node, label) => node?.fields?.[label], filter)?.name || null;
}

function toAstFilter(node, canonicalParams) {
  if (node.type === null || node.type === "name") {
    return {
      type: "name",
      name: node.name,
      ...(canonicalParams.includes(node.name)
        ? { open: true }
        : {})
    };
  }
  if (!node.fields) return { ...node };
  return { ...node, fields: mapFields(node.fields, (child) => toAstFilter(child, canonicalParams)) };
}

export function instantiateCanonicalFilter(
  canonicalFilterAst,
  canonicalParams = [],
  aliasArgs = []
) {
  if (!canonicalFilterAst) return canonicalFilterAst;
  const paramMap = new Map(
    canonicalParams.map((param, i) => [param, aliasArgs[i] ?? param])
  );
  const usedArgNames = new Set(
    aliasArgs.filter((a) => a && a !== "(...)")
  );
  const knotNames = collectFilterKnots(canonicalFilterAst);
  for (const param of paramMap.keys()) knotNames.delete(param);

  const knotRename = new Map();
  let nextIdx = 0;
  for (const k of knotNames) {
    if (usedArgNames.has(k)) {
      while (
        usedArgNames.has(`X${nextIdx}`) ||
        knotNames.has(`X${nextIdx}`)
      ) {
        nextIdx++;
      }
      knotRename.set(k, `X${nextIdx++}`);
    }
  }

  function walk(node) {
    if (
      (node.type === "name" || node.type === null) &&
      paramMap.has(node.name)
    ) {
      const arg = paramMap.get(node.name);
      if (arg === "(...)") {
        return { type: null, open: true, fields: {} };
      }
      return { type: "name", name: arg, open: true };
    }
    const res = { ...node };
    if (knotRename.has(res.name)) {
      res.name = knotRename.get(res.name);
    }
    if (res.fields) {
      res.fields = mapFields(res.fields, walk);
    }
    return res;
  }

  return walk(canonicalFilterAst);
}

function resolvedInfo(pat) {
  return {
    hash: pat._canonical,
    def: pat._canonicalDef,
    params: pat._canonicalParams,
    aliasArgs: pat._aliasArgs,
    canonicalParams: pat._graphParams || [],
    canonicalFilterAst: pat._canonicalFilterAst || null
  };
}

// The definition registered under the canonical hash of a resolved pattern.
export function canonicalPatternEntry(info, { params = [], filter }) {
  return {
    params: info.canonicalParams || info.params || params,
    filter: info.canonicalFilterAst || filter,
    _canonical: info.hash,
    _canonicalDef: info.def,
    _canonicalParams: info.canonicalParams,
    _graphParams: info.canonicalParams,
    _aliasArgs: info.canonicalParams || [],
    _canonicalFilterAst: info.canonicalFilterAst
  };
}

// For each parameter, the label paths at which its argument ends up.
function collectParamPaths(name, formalParams, allPatterns) {
  if (formalParams.length === 0 || !name) return [];
  const markers = formalParams.map((_, i) => `__PARAM_${i}__`);
  try {
    const paths = collectNamePaths(expandFilter(
      {
        type: "pattern_apply",
        pattern: name,
        args: markers.map((marker) => ({ type: "name", name: marker }))
      },
      allPatterns
    ));
    return markers.map((marker) => paths.get(marker) || []);
  } catch {
    return [];
  }
}

export function resolvePatternCanonicalInfo(name, pat, options = {}) {
  if (!pat) return { hash: null, def: null, params: null };
  if (
    pat._canonical &&
    pat._canonicalDef &&
    pat._canonicalParams &&
    pat._aliasArgs
  ) {
    return resolvedInfo(pat);
  }
  const isDirectCanonical =
    typeof name === "string" && name.startsWith("@");
  if (isDirectCanonical) {
    pat._canonical = name;
  }
  const formalParams = pat.params || [];
  const allPatterns = Object.assign(
    addCanonicalPatterns({}, options.libraries),
    options.patterns
  );
  if (name) allPatterns[name] = pat;

  const paramPaths = collectParamPaths(name, formalParams, allPatterns);

  if (!pat.filter) {
    return {
      hash: pat._canonical || null,
      def: null,
      params: formalParams
    };
  }

  const expandedFilter = expandFilter(pat.filter, allPatterns);
  const skeletonFilter = isDirectCanonical
    ? expandedFilter
    : skeletonizeFilter(expandedFilter, collectFilterKnots(expandedFilter));
  const source = `? ${prettyFilter(skeletonFilter)}`;
  try {
    const annotated = annotate(source, {
      libraries: options.libraries || [],
      patterns: allPatterns
    });
    const { typePatternGraph, def } = annotated.rels.__main__;
    const rootId = typePatternGraph.find(def.patterns[0]);
    const { filter: canonicalFilter, canonicalParams: graphParams } =
      patternGraphToCanonical(typePatternGraph, rootId);
    const codeHash = closedPatternToCodeHash(patternToPropertyList(
      exportPatternGraph(typePatternGraph, rootId)
    ));
    pat._canonicalDef = prettyFilter(canonicalFilter);

    const varPaths = collectNamePaths(canonicalFilter);
    const tokens = graphParams.map((cVar) => findVarAtPath(expandedFilter, varPaths.get(cVar)[0]));
    const isRepeated = (token) => tokens.indexOf(token) !== tokens.lastIndexOf(token);
    const aliasArgs = tokens.map((token) =>
      token && (formalParams.includes(token) || isRepeated(token)) ? token : "(...)"
    );

    const selectedParams = formalParams.map((_, i) => {
      for (const path of paramPaths[i] || []) {
        const v = findVarAtPath(canonicalFilter, path);
        if (v) return v;
      }
      return graphParams[i] || `X${i}`;
    });

    pat._canonical = codeHash || annotated.relAlias.__main__ || pat._canonical || null;
    pat._canonicalParams = selectedParams;
    pat._graphParams = graphParams;
    pat._aliasArgs = aliasArgs;
    pat._canonicalFilterAst = toAstFilter(canonicalFilter, graphParams);

    return resolvedInfo(pat);
  } catch (err) {
    if (isDirectCanonical) {
      return {
        hash: pat._canonical || null,
        def: pat._canonicalDef || null,
        params: pat._canonicalParams || null
      };
    }
    throw err;
  }
}

export function canonicalPatternHash(name, pat, options = {}) {
  return resolvePatternCanonicalInfo(name, pat, options).hash;
}

export function targetFromMeta(hash, entry, origin) {
  return {
    hash,
    params: origin.params || entry.params || [],
    aliasArgs:
      origin.aliasArgs ||
      entry.aliasArgs ||
      origin.params ||
      entry.params ||
      []
  };
}

function buildMapsForLibrary(lib) {
  const maps = { rel: {}, pattern: {} };
  for (const [name, hash] of Object.entries(lib.relAlias || {})) {
    if (name !== "__main__") maps.rel[name] = { hash };
  }
  for (const [name, hash] of Object.entries(lib.patternAlias || {})) {
    const pattern = lib.patterns?.[name];
    maps.pattern[name] = {
      hash,
      params:
        pattern?.params ||
        pattern?._canonicalParams ||
        lib.patterns?.[hash]?.params ||
        [],
      aliasArgs:
        pattern?._aliasArgs ||
        lib.meta?.[hash]?.origins?.find((o) => o.name === name)
          ?.aliasArgs ||
        pattern?.params ||
        []
    };
  }
  for (const [name, pat] of Object.entries(lib.patterns || {})) {
    if (!maps.pattern[name]) {
      maps.pattern[name] = {
        hash: pat._canonical || lib.patternAlias?.[name] || name,
        params: pat.params || [],
        aliasArgs: pat._aliasArgs || pat.params || []
      };
    }
  }
  for (const [hash, entry] of Object.entries(lib.meta || {})) {
    for (const origin of entry?.origins || []) {
      const type = origin?.type || entry?.type;
      if (!origin?.name) continue;
      if (type === "rel" && origin.name !== "__main__") {
        maps.rel[origin.name] = { hash };
      } else if (type === "pattern") {
        maps.pattern[origin.name] = targetFromMeta(hash, entry, origin);
      }
    }
  }
  return maps;
}

function matchesSource(actualSource, requestedSource) {
  if (!actualSource || !requestedSource) return false;
  return actualSource.split("/").pop() === requestedSource.split("/").pop();
}

function findMatchingLibrary(libPath, libraries) {
  return libraries.find((lib) =>
    matchesSource(lib.source, libPath) ||
    Object.values(lib.meta || {}).some((entry) =>
      (entry?.origins || []).some((origin) => matchesSource(origin.source, libPath))
    )
  );
}

function findFromMeta(libPath, name, type, libraries) {
  for (const lib of libraries) {
    for (const [hash, entry] of Object.entries(lib.meta || {})) {
      if (entry?.type !== type && entry?.type !== "any") continue;
      for (const origin of entry?.origins || []) {
        if (
          origin?.name === name &&
          (origin.type == null || origin.type === type) &&
          matchesSource(origin.source, libPath)
        ) {
          return targetFromMeta(hash, entry, origin);
        }
      }
    }
  }
  return null;
}

function canonicalRef(hash) {
  return hash.startsWith("@") ? hash : `@${hash}`;
}

export function relationDefinition(name, { hash }) {
  return `${name} = ${canonicalRef(hash)};`;
}

export function patternDefinition(name, { hash, params, aliasArgs }) {
  const list = (items) => `[${items.join(", ")}]`;
  const args = aliasArgs?.length > 0 ? aliasArgs : params;
  return `${name}${list(params)} = ${canonicalRef(hash)}${list(args)};`;
}

export function buildUsePreamble(exports = [], libraries = []) {
  if (exports.length === 0) return "";
  const libMaps = new Map(libraries.map((lib) => [lib, buildMapsForLibrary(lib)]));
  const globalMaps = { rel: {}, pattern: {} };
  for (const maps of libMaps.values()) {
    Object.assign(globalMaps.rel, maps.rel);
    Object.assign(globalMaps.pattern, maps.pattern);
  }

  const findTarget = (libPath, name, type) =>
    (libPath && findFromMeta(libPath, name, type, libraries)) ||
    (libPath && libMaps.get(findMatchingLibrary(libPath, libraries))?.[type][name]) ||
    globalMaps[type][name];

  const items = exports.filter(Boolean).flatMap((entry) => {
    const { lib = null, use } = typeof entry === "string" ? { use: entry } : entry;
    return parseUseSpecs(use ? [use] : []).map((spec) => ({ lib, ...spec }));
  });

  const lines = [];
  const seenRel = new Set();
  const seenPat = new Set();
  for (const { lib, library, local, libraryName, localName } of items) {
    const isExplicitPattern = library.includes("[") || local.includes("[");
    const relTarget = isExplicitPattern ? null : findTarget(lib, libraryName, "rel");
    const patTarget = findTarget(lib, libraryName, "pattern");

    if (relTarget && !seenRel.has(localName)) {
      lines.push(relationDefinition(localName, relTarget));
      seenRel.add(localName);
    }
    if (patTarget && !seenPat.has(localName)) {
      lines.push(patternDefinition(localName, patTarget));
      seenPat.add(localName);
    }
    if (!relTarget && !patTarget) {
      throw new Error(
        `--use: '${library}' not found in loaded libraries`
      );
    }
  }
  return lines.length > 0 ? lines.join("\n") + "\n" : "";
}

const DEFAULT_MAX_PAT_LENGTH = 45;

export function canonicalBoundaryFilterSources(
  typePatternGraph,
  patternIds,
  options = {}
) {
  const maxPatLength = options.maxPatLength ?? DEFAULT_MAX_PAT_LENGTH;
  const leafOccurrences = [];

  // Knots are the patterns that other places of the filter refer to by name.
  function buildSingleRootFilter(rawRootId) {
    const { graph, renamed, roots: [rootId], inDegree } =
      isolatePatterns(typePatternGraph, [rawRootId]);
    const origByNew = new Map(
      Object.entries(renamed).map(([origId, newId]) => [
        graph.find(Number(newId)),
        typePatternGraph.find(Number(origId))
      ])
    );
    const isOpen = (patternId) => graph.get_pattern(patternId).pattern.includes("...");

    function hasOpenDescendant(startId, seen = new Set()) {
      if (seen.has(startId)) return false;
      seen.add(startId);
      return isOpen(startId) ||
        Object.values(graph.edges[startId] || {})
          .some((dests) => hasOpenDescendant(Object.values(dests)[0], seen));
    }

    const knots = [];
    const dagKnots = new Map();

    function build(patternId, ancestorKnots) {
      if (graph.get_pattern(patternId).pattern === "(...)") {
        const origId = origByNew.get(patternId) ?? patternId;
        const node = { type: null, open: true, fields: {} };
        leafOccurrences.push({ origId, node });
        return node;
      }

      const known = ancestorKnots.get(patternId) ?? dagKnots.get(patternId);
      if (known) {
        const refNode = { type: "name" };
        known.refs.push(refNode);
        return refNode;
      }

      const knot = { target: null, refs: [] };
      knots.push(knot);
      if (inDegree[patternId] > 1 && (isOpen(patternId) || !hasOpenDescendant(patternId))) {
        dagKnots.set(patternId, knot);
      }
      const nextAncestors = new Map(ancestorKnots).set(patternId, knot);
      knot.target = patternFilter(graph, patternId, (child) => build(child, nextAncestors));
      return knot.target;
    }

    return { filter: build(rootId, new Map()), knots };
  }

  const builtFilters = patternIds.map((id) => buildSingleRootFilter(id));
  const filters = builtFilters.map((b) => b.filter);

  const origCounts = new Map();
  for (const { origId } of leafOccurrences) {
    origCounts.set(origId, (origCounts.get(origId) || 0) + 1);
  }
  const sharedVarByOrig = new Map();
  for (const { origId, node } of leafOccurrences) {
    if (origCounts.get(origId) > 1) {
      if (!sharedVarByOrig.has(origId)) {
        sharedVarByOrig.set(origId, `X${sharedVarByOrig.size}`);
      }
      node.type = "name";
      node.name = sharedVarByOrig.get(origId);
      delete node.fields;
    }
  }
  const sharedVars = [...sharedVarByOrig.values()];

  for (const { knots } of builtFilters) {
    let knotVar = sharedVars.length;
    for (const { target, refs } of knots) {
      if (refs.length === 0) continue;
      const knotName = `X${knotVar++}`;
      for (const node of [target, ...refs]) node.name = knotName;
    }
  }

  const useCanonicalNames = filters.some(
    (filter) => prettyFilter(filter).length > maxPatLength
  );

  const inlineSources = () =>
    patterns2filters(typePatternGraph, ...patternIds).map((filter) => `?${prettyFilter(filter)}`);
  if (!useCanonicalNames && !options.registerPatterns) return inlineSources();

  const resolvedByInline = new Map();
  const canonicalSources = filters.map((filter) => {
    const inlineStr = prettyFilter(filter);
    if (isWildcard(filter) || (filter.type === "name" && filter.open)) {
      return `?${inlineStr}`;
    }
    let info = resolvedByInline.get(inlineStr);
    if (!info) {
      info = resolvePatternCanonicalInfo(
        null,
        { params: sharedVars, filter },
        options
      );
      resolvedByInline.set(inlineStr, info);
    }
    if (
      info.hash &&
      options.registerPatterns &&
      !options.registerPatterns[info.hash]
    ) {
      options.registerPatterns[info.hash] = canonicalPatternEntry(info, { filter });
    }
    const args = (info.aliasArgs || []).join(", ");
    return `?${info.hash}[${args}]`;
  });
  return useCanonicalNames ? canonicalSources : inlineSources();
}

export default {
  resolvePatternCanonicalInfo,
  canonicalPatternHash,
  buildUsePreamble,
  canonicalBoundaryFilterSources,
  instantiateCanonicalFilter
};
