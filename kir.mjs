#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { argv, exit, stdin, stdout } from "node:process";
import { fileURLToPath } from "node:url";
import { compileObject, decodeObject, hydrateObject } from "./object.mjs";
import { exportPatternGraph } from "./codecs/runtime/codec.mjs";
import { patternToPropertyList } from "./codecs/runtime/pattern-json.mjs";
import { propertyListToFilter } from "./codecs/runtime/show-value.mjs";
import { TypePatternGraph } from "./TypePatternGraph.mjs";
import { isFullHash } from "./hash.mjs";
import { childExps } from "./expressions.mjs";

const KIR_FORMAT = "k-ir";
const KIR_VERSION = 1;

const PATTERN_KIND = {
  "(...)": "any",
  "{...}": "open-product",
  "{}": "closed-product",
  "<...>": "open-union",
  "<>": "closed-union",
  "type": "type"
};

function stableObject(value) {
  if (Array.isArray(value)) return value.map(stableObject);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => [key, stableObject(child)])
  );
}

function clone(value) {
  return value == null ? value : stableObject(value);
}

function sourcePatternGraph(graph) {
  if (!graph?.patterns?.nodes || !Array.isArray(graph.patterns.nodes)) {
    throw new Error("KIR-P relation is missing a type-pattern graph");
  }
  return graph;
}

function findPattern(graph, id) {
  if (typeof graph.find === "function") return graph.find(id);
  const parents = graph.patterns?.parent || [];
  let current = id;
  const seen = new Set();
  while (parents[current] != null) {
    if (seen.has(current)) {
      throw new Error(`KIR-P pattern graph has a parent cycle at node ${id}`);
    }
    seen.add(current);
    current = parents[current];
  }
  return current;
}

function relationPatternIds(rel) {
  const ids = new Set();

  function addPatternIds(exp) {
    for (const id of exp?.patterns || []) ids.add(id);
    childExps(exp).forEach(addPatternIds);
  }

  addPatternIds(rel.def);
  return ids;
}

function normalizedPatternGraph(typePatternGraph, rootIds = []) {
  const graph = sourcePatternGraph(typePatternGraph);
  const representatives = new Set();
  const queue = [];

  const add = (id) => {
    if (id == null) return;
    const rep = findPattern(graph, id);
    if (representatives.has(rep)) return;
    representatives.add(rep);
    queue.push(rep);
  };

  for (const id of rootIds) add(id);
  for (let id = 0; id < graph.patterns.nodes.length; id++) {
    if (findPattern(graph, id) === id) add(id);
  }

  for (let index = 0; index < queue.length; index++) {
    const sourceId = queue[index];
    for (const dests of Object.values(graph.edges?.[sourceId] || {})) {
      for (const dest of dests || []) add(dest);
    }
  }

  const orderedSourceIds = [...representatives].sort((a, b) => a - b);
  const sourceToKirId = new Map(orderedSourceIds.map((id, index) => [id, index]));
  const mapPatternId = (id) => sourceToKirId.get(findPattern(graph, id));

  const nodes = orderedSourceIds.map((sourceId) => {
    const pattern = graph.patterns.nodes[sourceId];
    const kind = PATTERN_KIND[pattern?.pattern];
    if (!kind) throw new Error(`Unsupported KIR-P pattern kind: ${pattern?.pattern}`);

    const node = {
      id: sourceToKirId.get(sourceId),
      kind
    };
    if (kind === "type") node.code = pattern.type;

    const edges = Object.entries(graph.edges?.[sourceId] || {})
      .flatMap(([label, dests]) => [...new Set((dests || []).map((dest) => mapPatternId(dest)))]
        .sort((a, b) => a - b)
        .map((target) => ({ label, target })))
      .sort((a, b) => a.label.localeCompare(b.label) || a.target - b.target);
    if (edges.length > 0) node.edges = edges;

    return node;
  });

  return {
    graph: {
      nodes,
      sourceNodeMap: Object.fromEntries(orderedSourceIds.map((sourceId) => [sourceId, sourceToKirId.get(sourceId)]))
    },
    mapPatternId
  };
}

function normalizeExp(exp, mapPatternId) {
  if (!exp) return exp;
  return {
    op: exp.op,
    ...normalizeOperands(exp, (child) => normalizeExp(child, mapPatternId)),
    ...(exp.patterns ? { patterns: exp.patterns.map((id) => mapPatternId(id)) } : {})
  };
}

function normalizeOperands(exp, normalizeChild) {
  switch (exp.op) {
    case "identity":
    case "empty":
      return {};
    case "dot":
      return { label: exp.dot };
    case "div":
      return { tag: exp.div };
    case "vid":
      return { tag: exp.vid };
    case "code":
      return { code: exp.code };
    case "filter":
      return { filter: clone(exp.filter) };
    case "ref":
      return { ref: exp.ref };
    case "comp":
    case "union":
      return { items: childExps(exp).map(normalizeChild) };
    case "product":
      return {
        fields: exp.product.map(({ label, exp: child }) => ({
          label,
          expr: normalizeChild(child)
        }))
      };
    default:
      throw new Error(`Unsupported KIR-P expression op: ${exp.op}`);
  }
}

function normalizeRelation(rel) {
  const { graph, mapPatternId } = normalizedPatternGraph(rel.typePatternGraph, relationPatternIds(rel));
  const [inputPattern, outputPattern] = rel.def?.patterns || [];
  return {
    inputPattern: inputPattern == null ? null : mapPatternId(inputPattern),
    outputPattern: outputPattern == null ? null : mapPatternId(outputPattern),
    typeDerivation: { status: rel.typeDerivation?.status || "unknown" },
    patternGraph: graph,
    body: normalizeExp(rel.def, mapPatternId)
  };
}

function sortedEntries(object = {}) {
  return Object.entries(object).sort(([a], [b]) => a.localeCompare(b));
}

function normalizeRelations(rels = {}) {
  return Object.fromEntries(sortedEntries(rels).map(([name, rel]) => [name, normalizeRelation(rel)]));
}

export function relationSourceHash(object, name) {
  const hash = object.relationOrigins?.[name] ?? object.relAlias?.[name];
  if (isFullHash(hash)) return hash;
  return isFullHash(name) ? name : null;
}

function relationOrigins(object) {
  const entries = [];
  for (const name of Object.keys(object.rels || {})) {
    const hash = relationSourceHash(object, name);
    if (hash) entries.push([name, hash]);
  }
  return Object.fromEntries(entries);
}

export function objectToKIRP(object, { includeRelationOrigins = false } = {}) {
  if (object?.format !== "k-object") {
    throw new Error("KIR-P export requires a k object");
  }

  return {
    format: KIR_FORMAT,
    version: KIR_VERSION,
    layer: "KIR-P",
    sourceFormat: object.format,
    kind: object.main == null ? "library" : "executable",
    main: object.main ?? null,
    codes: clone(object.codes || {}),
    rels: normalizeRelations(object.rels || {}),
    relAlias: clone(object.relAlias || {}),
    compileStats: clone(object.compileStats || {}),
    meta: clone(object.meta || {}),
    ...(includeRelationOrigins ? { relationOrigins: relationOrigins(object) } : {})
  };
}

export function resolveRelation(object, relationName = null) {
  const name = relationName || object.main;
  if (!name) throw new Error("KIR retyping requires a relation name");
  const found = findRelation(object.rels || {}, object.relAlias, name);
  if (found) return found;

  throw new Error(`Relation '${name}' not found`);
}

function relationLibraryWithTarget(object, targetRel) {
  const rels = { ...(object.rels || {}) };
  for (const [alias, hash] of Object.entries(object.relAlias || {})) {
    if (!(hash in rels) && alias in rels) rels[hash] = rels[alias];
  }
  rels.__kir_target__ = targetRel;
  return {
    format: "k-object",
    codes: object.codes || {},
    rels,
    relAlias: {
      ...(object.relAlias || {}),
      __kir_target__: "__kir_target__"
    },
    compileStats: object.compileStats || {},
    meta: object.meta || {},
    main: null
  };
}

const { type: _, ...STRUCTURAL_KIND } = PATTERN_KIND;
const KIND_PATTERN = Object.fromEntries(
  Object.entries(STRUCTURAL_KIND).map(([pattern, kind]) => [kind, pattern])
);

function addPropertyListToPatternGraph(graph, propertyList) {
  const nodes = propertyList.map(([kind]) =>
    graph.addNewNode({ pattern: KIND_PATTERN[kind] })
  );

  propertyList.forEach(([, edges], nodeIndex) => {
    for (const [label, target] of edges) {
      graph.edges[nodes[nodeIndex]][label] = [nodes[target]];
    }
  });

  return nodes[0];
}

// Specializes a pattern of `rel`; on a type conflict the pattern stays as it is.
function unifyWithPropertyList(rel, patternId, propertyList) {
  const root = addPropertyListToPatternGraph(rel.typePatternGraph, propertyList);
  try {
    rel.typePatternGraph.unify("specialize", patternId, root);
  } catch {
    // Unification failure: keep the pattern unspecialized
  }
}

export function cloneRelation(rel) {
  const clonedGraph = new TypePatternGraph(
    rel.typePatternGraph.registerCodeDef,
    rel.typePatternGraph.findCode
  );
  clonedGraph.patterns.nodes = JSON.parse(JSON.stringify(rel.typePatternGraph.patterns.nodes));
  clonedGraph.patterns.parent = [...rel.typePatternGraph.patterns.parent];
  clonedGraph.edges = JSON.parse(JSON.stringify(rel.typePatternGraph.edges));
  clonedGraph.codeId = { ...rel.typePatternGraph.codeId };

  const def = JSON.parse(JSON.stringify(rel.def, function (key, value) {
    if (typeof this.op === "string" && (key === "_compiledRun" || key === "_compiledConvergedRun")) {
      return undefined;
    }
    return value;
  }));
  const result = {
    ...rel,
    def,
    typePatternGraph: clonedGraph,
    typeDerivation: { ...(rel.typeDerivation || {}) }
  };
  delete result._compiledRunRel;
  return result;
}

function findExps(exp, op) {
  return [...(exp.op === op ? [exp] : []), ...childExps(exp).flatMap((child) => findExps(child, op))];
}

function findRelation(rels, relAlias, name) {
  if (!name) return null;
  if (rels[name]) return { name, rel: rels[name] };
  const alias = relAlias?.[name];
  if (alias && rels[alias]) return { name: alias, rel: rels[alias] };
  if (alias) {
    for (const [k, rel] of Object.entries(rels)) {
      if (relAlias?.[k] === alias) return { name: k, rel };
    }
  }
  return null;
}

function dotIndex(rel, dotExp) {
  const edges = expPatternPropertyList(rel, dotExp, 0)?.[0]?.[1];
  return edges && dotExp.dot ? edges.findIndex(([label]) => label === dotExp.dot) : -1;
}

function relationLayoutSignature(rel) {
  const inPropList = relationPatternPropertyList(rel, 0);
  if (!Array.isArray(inPropList)) return "";

  const dotIndices = findExps(rel.def, "dot").map((exp) => [exp.dot, dotIndex(rel, exp)]);
  return JSON.stringify([dotIndices, productShapeSignature(inPropList)]);
}

function productShapeSignature(propList) {
  if (!Array.isArray(propList)) return "";
  const shapes = [];
  for (const [kind, edges] of propList) {
    if (kind === "open-product" || kind === "closed-product") {
      const fieldNames = edges.map(([l]) => l).sort();
      if (fieldNames.length > 0) shapes.push(JSON.stringify(fieldNames));
    }
  }
  return JSON.stringify(shapes.sort());
}

export function specializeObjectRelations(object, entryRelationName = null, inputPattern = null) {
  if (object?.format !== "k-object") {
    throw new Error("specializeObjectRelations requires a k object");
  }

  const baseRels = Object.fromEntries(
    Object.entries(object.rels || {}).map(([name, rel]) => [name, cloneRelation(rel)])
  );
  const origins = Object.assign(Object.create(null), relationOrigins(object));
  for (const [aliasName, hash] of Object.entries(object.relAlias || {})) {
    if (!baseRels[aliasName]) {
      const match = Object.entries(baseRels).find(([k]) => object.relAlias?.[k] === hash);
      if (match) {
        baseRels[aliasName] = match[1];
        if (origins[match[0]]) origins[aliasName] = origins[match[0]];
      }
    }
  }

  const entry = findRelation(
    baseRels,
    object.relAlias,
    entryRelationName || object.main || "__main__"
  );
  if (!entry) return object;

  const specializedRels = new Map();
  const specializedCounts = new Map();
  const newRels = {};
  const inProgress = new Map();
  let entryCandidate = null;

  function specializeRelation(relName, argPropList) {
    const target = findRelation(baseRels, object.relAlias, relName);
    if (!target) return relName;

    const baseInSig = relationLayoutSignature(target.rel);
    const shapeSig = productShapeSignature(argPropList);
    const specKey = JSON.stringify([target.name, shapeSig]);

    if (specializedRels.has(specKey)) {
      return specializedRels.get(specKey);
    }
    if (inProgress.has(specKey)) {
      return inProgress.get(specKey);
    }

    const count = (specializedCounts.get(target.name) || 0) + 1;
    const specName = `${target.name}$${count}`;
    inProgress.set(specKey, specName);

    const candidateRel = cloneRelation(target.rel);
    if (!candidateRel.typeDerivation) candidateRel.typeDerivation = {};
    if (!candidateRel.typeDerivation.status) {
      candidateRel.typeDerivation.status = target.rel?.typeDerivation?.status || "converged";
    }

    if (Array.isArray(argPropList) && argPropList.length > 0) {
      unifyWithPropertyList(candidateRel, candidateRel.def.patterns[0], argPropList);
    }

    if (relName === entry.name && (!entryCandidate || Array.isArray(argPropList))) {
      entryCandidate = candidateRel;
    }

    let anyCallChanged = false;
    for (const call of findExps(candidateRel.def, "ref")) {
      const childArgPropList = expPatternPropertyList(candidateRel, call, 0);
      if (childArgPropList == null) continue;
      const childSpecName = specializeRelation(call.ref, childArgPropList);
      if (childSpecName !== call.ref) {
        call.ref = childSpecName;
        anyCallChanged = true;
      }

      const childRel = newRels[childSpecName] || baseRels[childSpecName];
      const retPropList = childRel && relationPatternPropertyList(childRel, 1);
      const retPatternId = call.patterns[1];
      if (retPropList != null && retPatternId != null) {
        unifyWithPropertyList(candidateRel, retPatternId, retPropList);
      }
    }

    inProgress.delete(specKey);

    const newInSig = relationLayoutSignature(candidateRel);
    const isDifferent = (newInSig !== baseInSig) || anyCallChanged;

    if (!isDifferent) {
      specializedRels.set(specKey, target.name);
      return target.name;
    }

    specializedCounts.set(target.name, count);
    specializedRels.set(specKey, specName);
    newRels[specName] = candidateRel;
    if (origins[target.name]) origins[specName] = origins[target.name];
    return specName;
  }

  const entrySpecName = specializeRelation(entry.name, inputPattern);
  if (entrySpecName !== entry.name && newRels[entrySpecName]) {
    newRels[entry.name] = newRels[entrySpecName];
  } else if (entryCandidate) {
    newRels[entry.name] = entryCandidate;
  } else if (!newRels[entry.name]) {
    newRels[entry.name] = baseRels[entry.name];
  }

  const resultRels = {
    ...baseRels,
    ...newRels
  };
  const resultRelAlias = { ...(object.relAlias || {}) };
  for (const name of Object.keys(newRels)) {
    if (!resultRelAlias[name]) resultRelAlias[name] = name;
  }

  return {
    ...object,
    rels: resultRels,
    relAlias: resultRelAlias,
    relationOrigins: { ...origins }
  };
}

export function relationPatternPropertyList(rel, index) {
  return expPatternPropertyList(rel, rel.def, index);
}

export function relationBoundaryPropertyList(rel) {
  const [input, output] = rel.def.patterns;
  return patternToPropertyList(exportPatternGraph(rel.typePatternGraph, input, output));
}

function expPatternPropertyList(rel, exp, index) {
  const patternId = exp?.patterns?.[index];
  if (patternId == null) return null;
  const root = rel.typePatternGraph.find(patternId);
  return patternToPropertyList(exportPatternGraph(rel.typePatternGraph, root));
}

function retypeTarget(object, relationName, inputPattern) {
  if (object?.format !== "k-object") {
    throw new Error("KIR retyping requires a k object");
  }
  if (!Array.isArray(inputPattern)) {
    throw new Error("KIR retyping requires an input pattern property list");
  }
  return resolveRelation(object, relationName);
}

export function retypeObjectRelationForBackend(object, relationName, inputPattern, options = {}) {
  const target = retypeTarget(object, relationName, inputPattern);
  const specializedObject = specializeObjectRelations(object, target.name, inputPattern);
  const specializedRel = resolveRelation(specializedObject, target.name);
  const kir = objectToKIRP(specializedObject, options);

  return {
    relation: target.name,
    retypedObject: specializedObject,
    kir,
    entryName: target.name,
    inputPattern: relationPatternPropertyList(specializedRel.rel, 0),
    outputPattern: relationPatternPropertyList(specializedRel.rel, 1)
  };
}

export function retypeObjectRelation(object, relationName, inputPattern, options = {}) {
  const target = retypeTarget(object, relationName, inputPattern);
  const source = `?${propertyListToFilter(inputPattern)} __kir_target__`;
  const helperRels = Object.keys(object.rels || {}).filter((k) => k !== "__main__");
  const retypedObject = hydrateObject(compileObject(source, {
    source: options.source || "<kir-retype>",
    libraries: [relationLibraryWithTarget(object, target.rel)],
    use: ["__kir_target__", ...helperRels]
  }));
  return objectToKIRP(retypedObject);
}

export { KIR_FORMAT, KIR_VERSION };

export default {
  KIR_FORMAT,
  KIR_VERSION,
  objectToKIRP,
  relationPatternPropertyList,
  retypeObjectRelation,
  retypeObjectRelationForBackend,
  specializeObjectRelations
};

function helpText() {
  const prog = argv[1] || "kir.mjs";
  return [
    "Export the KIR-P JSON view from a k .ko or .klib object.",
    "",
    `Usage: ${prog} [options] [object-file]`,
    "",
    "Arguments:",
    "  object-file            Input .ko or .klib file (default: stdin).",
    "",
    "Options:",
    "  -o, --output path      Specify output file path explicitly.",
    "  --retype rel           Export retyped KIR-P for relation rel.",
    "  --input-pattern json   Input pattern JSON or file for spec.",
    "  -h, --help             Show this help.",
    "",
    "KIR-P is an inspection/export view; retyping also emits KIR-P.",
    "",
    "Examples:",
    `  ${prog} program.ko`,
    `  ${prog} program.ko -o program.kir.json`,
    `  ${prog} --retype main --input-pattern pattern.json program.ko`
  ].join("\n");
}

function usage(stream = console.error) {
  stream(helpText());
}

async function readStdinBytes() {
  const chunks = [];
  for await (const chunk of stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function isMainModule() {
  return argv[1] != null && path.resolve(argv[1]) === fileURLToPath(import.meta.url);
}

async function main() {
  const args = argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    usage(console.log);
    exit(0);
  }

  let retypeRelation = null;
  let inputPatternArg = null;
  let explicitOutput = null;
  const remainingArgs = [];
  while (args.length > 0) {
    const arg = args[0];
    if (arg === "-o" || arg === "--output") {
      args.shift();
      explicitOutput = args.shift();
      if (!explicitOutput) {
        throw new Error("-o/--output requires a file argument");
      }
    } else if (arg === "--retype") {
      args.shift();
      retypeRelation = args.shift();
      if (!retypeRelation) throw new Error("--retype requires a relation name");
    } else if (arg === "--input-pattern") {
      args.shift();
      inputPatternArg = args.shift();
      if (!inputPatternArg) {
        throw new Error("--input-pattern requires JSON or a file path");
      }
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      remainingArgs.push(args.shift());
    }
  }

  const inputPath = remainingArgs.shift() || null;
  if (remainingArgs.length > 0) {
    throw new Error(`Unexpected argument: ${remainingArgs[0]}`);
  }

  const buffer = inputPath == null
    ? await readStdinBytes()
    : fs.readFileSync(inputPath);
  const object = decodeObject(buffer);
  let outputData;
  if (retypeRelation != null) {
    if (inputPatternArg == null) {
      throw new Error("--retype requires --input-pattern");
    }
    const inputPatternText = fs.existsSync(inputPatternArg)
      ? fs.readFileSync(inputPatternArg, "utf8")
      : inputPatternArg;
    outputData = retypeObjectRelation(
      object,
      retypeRelation,
      JSON.parse(inputPatternText)
    );
  } else {
    outputData = objectToKIRP(object);
  }

  const json = JSON.stringify(outputData, null, 2) + "\n";
  if (explicitOutput) {
    fs.writeFileSync(explicitOutput, json, "utf8");
  } else {
    stdout.write(json);
  }
}

if (isMainModule()) {
  main().catch((error) => {
    console.error(error.message || String(error));
    usage();
    exit(1);
  });
}
