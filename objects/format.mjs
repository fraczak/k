import codes from "../codes.mjs";
import { TypePatternGraph } from "../TypePatternGraph.mjs";
import { patterns2filters, prettyRel } from "../pretty.mjs";

const OBJECT_MAGIC = Buffer.from("KOBJ\n");
const NAME_RE = /^[a-zA-Z0-9_+-][a-zA-Z0-9_?!+-]*$/;

function isSourceName(name) {
  return NAME_RE.test(name) && !name.startsWith("@") && !name.startsWith(":");
}

function hydrateTypePatternGraph(serialized, repository) {
  const graph = new TypePatternGraph(repository.register, repository.find);
  graph.patterns.nodes = serialized.patterns.nodes;
  graph.patterns.parent = serialized.patterns.parent.map((parent) => parent ?? undefined);
  graph.edges = serialized.edges;
  graph.codeId = serialized.codeId;
  return graph;
}

function hydrateRelation(rel, repository) {
  return {
    ...rel,
    typePatternGraph: hydrateTypePatternGraph(rel.typePatternGraph, repository)
  };
}

function samePatternId(typePatternGraph, left, right) {
  return typePatternGraph.find(left) === typePatternGraph.find(right);
}

function isBoundaryFilter(exp, typePatternGraph, patternId) {
  return exp?.op === "filter" &&
    exp.patterns?.length === 2 &&
    samePatternId(typePatternGraph, exp.patterns[0], patternId) &&
    samePatternId(typePatternGraph, exp.patterns[1], patternId);
}

function stripRelationBoundaryFilters(exp, typePatternGraph = null) {
  if (!exp) return exp;
  if (typePatternGraph == null) {
    return exp;
  }
  const [inputPattern, outputPattern] = exp.patterns || [];
  if (inputPattern == null || outputPattern == null) return exp;

  if (isBoundaryFilter(exp, typePatternGraph, inputPattern) && samePatternId(typePatternGraph, inputPattern, outputPattern)) {
    return {
      op: "identity",
      patterns: [...exp.patterns],
      ...(exp.start ? { start: exp.start } : {}),
      ...(exp.end ? { end: exp.end } : {})
    };
  }

  if (exp.op !== "comp") return exp;
  let parts = exp.comp || [];
  if (parts.length > 0 && isBoundaryFilter(parts[0], typePatternGraph, inputPattern)) {
    parts = parts.slice(1);
  }
  if (parts.length > 0 && isBoundaryFilter(parts[parts.length - 1], typePatternGraph, outputPattern)) {
    parts = parts.slice(0, -1);
  }
  if (parts.length === (exp.comp || []).length) return exp;
  if (parts.length === 0) {
    return {
      op: "identity",
      patterns: [...exp.patterns],
      ...(exp.start ? { start: exp.start } : {}),
      ...(exp.end ? { end: exp.end } : {})
    };
  }
  if (parts.length === 1) return { ...parts[0], patterns: [...exp.patterns] };
  return { ...exp, comp: parts };
}

function stripDebugFieldsFromFilter(filter) {
  if (!filter) return filter;
  const { start, end, fields, ...rest } = filter;
  if (!fields) return rest;
  return {
    ...rest,
    fields: Object.fromEntries(
      Object.entries(fields).map(([label, child]) => [label, stripDebugFieldsFromFilter(child)])
    )
  };
}

function stripDebugFieldsFromExp(exp) {
  if (!exp) return exp;
  const { start, end, ...rest } = exp;
  switch (rest.op) {
    case "filter":
      return { ...rest, filter: stripDebugFieldsFromFilter(rest.filter) };
    case "comp":
      return { ...rest, comp: rest.comp.map(stripDebugFieldsFromExp) };
    case "union":
      return { ...rest, union: rest.union.map(stripDebugFieldsFromExp) };
    case "product":
      return {
        ...rest,
        product: rest.product.map(({ label, exp: child }) => ({
          label,
          exp: stripDebugFieldsFromExp(child)
        }))
      };
    default:
      return rest;
  }
}

function stripDebugFieldsFromCode(code) {
  if (!code) return code;
  const { start, end, ...rest } = code;
  return rest;
}

function stripDebugFieldsFromCodes(codeTable) {
  return Object.fromEntries(
    Object.entries(codeTable || {}).map(([hash, code]) => [hash, stripDebugFieldsFromCode(code)])
  );
}

function hydrateObject(object) {
  if (object?.format !== "k-object") {
    throw new Error("Unsupported k object file");
  }
  const repository = codes.load(object.codes);
  const hydratedRels = Object.fromEntries(
    Object.entries(object.rels).map(([name, rel]) => [
      name,
      hydrateRelation(rel, repository)
    ])
  );
  return {
    ...object,
    rels: hydratedRels,
    patterns: object.patterns || {},
    patternAlias: object.patternAlias || {}
  };
}

function isHydratedObject(object) {
  if (object?.rels) {
    const firstRel = Object.values(object.rels)[0];
    return firstRel?.typePatternGraph instanceof TypePatternGraph;
  }
  return false;
}

function loadLibrary(object) {
  const hydrated = isHydratedObject(object)
    ? object
    : hydrateObject(object);
  if (hydrated.main != null) {
    throw new Error("Expected a library (main: null), got an executable");
  }
  return hydrated;
}

function encodeLibrary(object) {
  return Buffer.from(JSON.stringify(object), "utf8");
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

function decodeLibrary(buffer) {
  const object = decodeObject(buffer);
  if (object.main != null) {
    throw new Error("Expected a library (main: null), got an executable");
  }
  return object;
}

function hashAlias(hash) {
  return hash.startsWith("@") ? hash.slice(1) : hash;
}

function shortestUniqueAliases(hashes, minimumLength = 4) {
  const sorted = [...new Set(hashes)].sort();
  const aliases = {};

  for (const hash of sorted) {
    const base = hashAlias(hash);
    let length = Math.min(minimumLength, base.length);
    while (
      sorted.some((other) =>
        other !== hash && hashAlias(other).startsWith(base.slice(0, length))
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
    rewritten.fields = Object.fromEntries(
      Object.entries(rewritten.fields).map(([label, child]) => [label, rewriteCodesInFilter(child, aliases)])
    );
  }
  return rewritten;
}

function rewriteRefsInExp(exp, aliases, relAliases) {
  const rewritten = { ...exp };
  switch (rewritten.op) {
    case "filter":
      rewritten.filter = rewriteCodesInFilter(rewritten.filter, aliases);
      break;
    case "code":
      if (aliases[rewritten.code]) rewritten.code = aliases[rewritten.code];
      break;
    case "ref":
      if (relAliases[rewritten.ref]) rewritten.ref = aliases[relAliases[rewritten.ref]] || relAliases[rewritten.ref];
      else if (aliases[rewritten.ref]) rewritten.ref = aliases[rewritten.ref];
      break;
    case "comp":
      rewritten.comp = rewritten.comp.map((child) => rewriteRefsInExp(child, aliases, relAliases));
      break;
    case "union":
      rewritten.union = rewritten.union.map((child) => rewriteRefsInExp(child, aliases, relAliases));
      break;
    case "product":
      rewritten.product = rewritten.product.map(({ label, exp: child }) => ({
        label,
        exp: rewriteRefsInExp(child, aliases, relAliases)
      }));
      break;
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

function prettyRelationWithBoundary(rel, aliases = {}, relAliases = {}, boundaryFn = null) {
  const [inputFilter, outputFilter] = boundaryFn
    ? boundaryFn(rel.typePatternGraph, [rel.def.patterns[0], rel.def.patterns[1]])
    : boundaryFilterSources(rel.typePatternGraph, [rel.def.patterns[0], rel.def.patterns[1]], aliases);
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
  const hydrated = isHydratedObject(object) ? object : hydrateObject(object);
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
    return `${aliases[relName] || relName} = ${prettyRelationWithBoundary(rel, aliases, relAliases)};`;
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

function hashBody(hash) {
  return hash.startsWith("@") ? hash.slice(1) : hash;
}

function compareMaybeTimestamp(left, right) {
  if (left == null && right == null) return 0;
  if (left == null) return 1;
  if (right == null) return -1;
  return left.localeCompare(right);
}

function compareAliasEntries(left, right) {
  return (
    left.typeOrder - right.typeOrder ||
    left.name.localeCompare(right.name) ||
    compareMaybeTimestamp(left.compiledAt, right.compiledAt) ||
    left.hash.localeCompare(right.hash) ||
    left.source.localeCompare(right.source)
  );
}

function originComment(origin) {
  return JSON.stringify({
    ...(origin.source == null ? {} : { source: origin.source }),
    ...(origin.compiledAt == null ? {} : { compiledAt: origin.compiledAt })
  });
}

function extractAliasesFromObject(object) {
  const hydrated = isHydratedObject(object) ? object : hydrateObject(object);
  const entries = [];

  for (const [hash, entry] of Object.entries(hydrated.meta || {})) {
    for (const origin of entry.origins || []) {
      const type = origin.type || entry?.type;
      if (
        type !== "code" &&
        type !== "rel" &&
        type !== "pattern"
      ) continue;
      const typeOrder =
        type === "code" ? 0 : (type === "pattern" ? 1 : 2);
      if (origin?.name === "__main__") continue;
      if (!origin?.name || !isSourceName(origin.name)) continue;
      entries.push({
        type,
        typeOrder,
        hash,
        name: origin.name,
        params: origin.params || entry.params || [],
        aliasArgs:
          origin.aliasArgs ||
          entry.aliasArgs ||
          origin.params ||
          [],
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
    let line;
    const body = hashBody(entry.hash);
    if (entry.type === "code") {
      line = `$ ${entry.name} = @${body}; # ${entry.comment}`;
    } else if (entry.type === "pattern") {
      const paramStr =
        entry.params && entry.params.length > 0
          ? `[${entry.params.join(", ")}]`
          : "[]";
      const args = entry.aliasArgs || entry.params;
      const argStr =
        args && args.length > 0
          ? `[${args.join(", ")}]`
          : paramStr;
      line =
        `${entry.name}${paramStr} = @${body}${argStr}; ` +
        `# ${entry.comment}`;
    } else {
      line = `${entry.name} = @${body}; # ${entry.comment}`;
    }
    lines.push(activeEntries.has(entry) ? line : `# ${line}`);
  }

  return `${lines.join("\n")}${lines.length === 0 ? "" : "\n"}`;
}

function extractAliasesFromObjectBuffer(buffer) {
  return extractAliasesFromObject(decodeObject(buffer));
}

export {
  OBJECT_MAGIC,
  isSourceName,
  stripRelationBoundaryFilters,
  stripDebugFieldsFromFilter,
  stripDebugFieldsFromExp,
  stripDebugFieldsFromCode,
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
};
