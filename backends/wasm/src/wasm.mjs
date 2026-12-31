import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  annotate,
  decodeWire,
  encodeToWire,
  exportPatternGraph,
  isProduct,
  isVariant,
  lowerToKVM,
  NODE_KIND,
  patternToPropertyList,
  propertyListToPattern,
  Value,
  specializeKVM,
  specializeObjectRelations
} from "@fraczak/k/backend-api.mjs";
import { makeWireValidator } from "@fraczak/k/codecs/runtime/prefix-codec.mjs";
import { intersectPropertyListPatterns, withEffectiveProducts } from "@fraczak/k/codecs/runtime/codec.mjs";
import {
  adaptPolymorphicInputWords,
  liveCarrierLayout,
  restorePolymorphicOutputWords
} from "@fraczak/k/codecs/runtime/polymorphic-wire.mjs";
import { propertyListToFilter } from "@fraczak/k/codecs/runtime/show-value.mjs";
import { parse } from "@fraczak/k/index.mjs";
import { compileTypes } from "@fraczak/k/compiler.mjs";
import codes from "@fraczak/k/codes.mjs";
import { cloneSubpattern, withPattern } from "@fraczak/k/Value.mjs";
import { lowerToWasm, getTagEntries, resetTagIds } from "./kvm2wasm.mjs";
import { appendCustomSection } from "./custom-section.mjs";
import { compilePolymorphicKVM } from "../../polymorphic-kvm.mjs";
import { linkPolymorphicWasm, readPolymorphicWasmPlan } from "./polymorphic.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const runtimeWat = fs.readFileSync(path.join(__dirname, "../runtime.wat"), "utf8");
let wabtPromise;

const METADATA_SECTION = "k.metadata";
const ARTIFACT_FORMAT = "k-wasm";
const ARTIFACT_VERSION = 1;

export class KVMWasmRelationFailure extends Error {
  constructor() {
    super("Wasm relation execution failed (returned false)");
  }
}

class OutOfMemoryError extends Error {
  constructor(message) {
    super(message);
    this.name = "OutOfMemoryError";
  }
}

function checkWasmOom(exports) {
  if (exports.oom_flag && exports.oom_flag.value) {
    const size = exports.oom_size ? exports.oom_size.value : 0;
    const max = exports.arena_max ? exports.arena_max.value : 0;
    const free = exports.arena_free ? exports.arena_free.value : 0;
    throw new OutOfMemoryError(
      `WebAssembly Out of Memory: linear memory arena exhausted (failed to allocate ${size} bytes; arena used: ${free >>> 0} bytes, arena max: ${max >>> 0} bytes)`
    );
  }
}

const cleanName = (name) => "rel_" + name.replace(/[^a-zA-Z0-9_]/g, "_");

async function getWabt() {
  if (!wabtPromise) {
    wabtPromise = import("wabt").then(({ default: wabtFactory }) => wabtFactory());
  }
  return wabtPromise;
}

async function compileWat(watText) {
  const wabtInstance = await getWabt();
  const watModule = wabtInstance.parseWat("k_wasm.wat", watText, {
    mutable_globals: true,
    sat_float_to_int: true,
    sign_extension: true,
    multi_value: true,
    bulk_memory: true,
    reference_types: true
  });
  watModule.resolveNames();
  watModule.validate();
  return Buffer.from(watModule.toBinary({
    log: false,
    canonicalize_lebs: true,
    relocatable: false,
    write_debug_names: true
  }).buffer);
}

function scanCalls(insts, compiled, queue) {
  for (const inst of insts) {
    if (inst.op === "call" && !compiled.has(inst.func) && !queue.includes(inst.func)) {
      queue.push(inst.func);
    }
    if (inst.branches) {
      for (const branch of inst.branches) {
        scanCalls(branch.body, compiled, queue);
      }
    }
  }
}

function injectLibraries(rels, libraries = []) {
  for (const lib of libraries) {
    const libRels = lib.rels || lib.defs?.rels || {};
    for (const [name, rel] of Object.entries(libRels)) {
      if (!(name in rels)) {
        rels[name] = { ...rel, _library: true };
      }
    }
  }
}

function cloneForRetyping(value) {
  if (Array.isArray(value)) return value.map(cloneForRetyping);
  if (!value || typeof value !== "object") return value;

  const clone = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "patterns") continue;
    clone[key] = cloneForRetyping(child);
  }
  return clone;
}

function composeInputFilter(filterExp, exp) {
  return {
    op: "comp",
    comp: [filterExp, exp],
    ...(filterExp.start ? { start: filterExp.start } : exp.start ? { start: exp.start } : {}),
    ...(exp.end ? { end: exp.end } : filterExp.end ? { end: filterExp.end } : {})
  };
}

function compileParsedDefs(parsed, mainExp, options = {}) {
  const representatives = codes.register(parsed.defs.codes || {});
  const rels = Object.fromEntries(
    Object.entries(parsed.defs.rels || {}).map(([name, rel]) => [
      name,
      { ...cloneForRetyping(rel), def: cloneForRetyping(rel.def) }
    ])
  );
  rels.__main__ = { def: mainExp };
  injectLibraries(rels, options.libraries);

  const { relAlias, compileStats } = compileTypes(representatives, rels, options);
  return {
    rels,
    representatives,
    relAlias,
    compileStats,
    sourceDefs: parsed.defs
  };
}

function compileObjectDefs(object, mainRelName, mainExp = null, options = {}) {
  const representatives = codes.register(object.codes || {});
  const rels = Object.fromEntries(
    Object.entries(object.rels || {}).map(([name, rel]) => {
      if (name === mainRelName) {
        return [name, { def: cloneForRetyping(mainExp ? mainExp : rel.def) }];
      }
      if (rel.typePatternGraph) {
        return [name, { ...rel, _library: true }];
      }
      return [name, { def: cloneForRetyping(rel.def) }];
    })
  );
  injectLibraries(rels, options.libraries);

  const { relAlias, compileStats } = compileTypes(representatives, rels, options);
  return {
    rels,
    representatives,
    relAlias,
    compileStats: {
      ...object.compileStats,
      ...compileStats,
      sccs: [
        ...(object.compileStats?.sccs || []),
        ...(compileStats?.sccs || [])
      ]
    }
  };
}

function collectFilterNames(filter, names) {
  if (!filter || typeof filter !== "object") return;
  if (filter.name) names.add(filter.name);
  if (filter.fields) {
    for (const f of Object.values(filter.fields)) collectFilterNames(f, names);
  }
}

function collectFilterVarNames(node, names = new Set()) {
  if (!node || typeof node !== "object") return names;
  if (node.op === "filter" && node.filter) {
    collectFilterNames(node.filter, names);
  }
  for (const val of Object.values(node)) {
    if (Array.isArray(val)) {
      for (const item of val) collectFilterVarNames(item, names);
    } else if (typeof val === "object") {
      collectFilterVarNames(val, names);
    }
  }
  return names;
}

function freshFilterVarPrefix(node) {
  const names = collectFilterVarNames(node);
  let prefix = "__in_";
  let count = 0;
  while (Array.from(names).some((name) => name.startsWith(prefix))) {
    prefix = `__in_${count++}_`;
  }
  return prefix;
}

function annotateSourceWithInputFilter(source, inputPattern, valuePattern, options = {}) {
  const intersection = intersectInputEnvelope(inputPattern, valuePattern);
  const parsed = parse(source);
  const prefix = freshFilterVarPrefix(parsed.exp);
  const filter = propertyListToFilter(intersection, prefix);
  const filterExp = parse(`?${filter}`).exp;
  return compileParsedDefs(
    parsed,
    composeInputFilter(filterExp, cloneForRetyping(parsed.exp)),
    options
  );
}

function annotateObjectWithInputFilter(object, mainRelName, inputPattern, valuePattern, options = {}) {
  const intersection = intersectInputEnvelope(inputPattern, valuePattern);
  const mainRel = object.rels?.[mainRelName];
  if (!mainRel) throw new Error(`No main relation (${mainRelName}) defined in object`);
  const prefix = freshFilterVarPrefix(mainRel.def);
  const filter = propertyListToFilter(intersection, prefix);
  const filterExp = parse(`?${filter}`).exp;
  const mainExp = composeInputFilter(filterExp, cloneForRetyping(mainRel.def));
  return compileObjectDefs(object, mainRelName, mainExp, options);
}

function cleanFunctionNameMap(names) {
  const used = new Set();
  const nameMap = new Map();
  for (const name of names) {
    const base = cleanName(name);
    let candidate = base;
    let suffix = 1;
    while (used.has(candidate)) {
      candidate = `${base}_${suffix++}`;
    }
    used.add(candidate);
    nameMap.set(name, candidate);
  }
  return nameMap;
}

function cleanCallNames(insts, nameMap = null) {
  for (const inst of insts) {
    if (inst.op === "call") {
      inst.func = nameMap?.get(inst.func) || cleanName(inst.func);
    }
    if (inst.branches) {
      for (const branch of inst.branches) {
        cleanCallNames(branch.body, nameMap);
      }
    }
  }
}

function cloneKVMInstructions(insts) {
  return insts.map((inst) => ({
    ...inst,
    ...(inst.branches
      ? {
          branches: inst.branches.map((branch) => ({
            label: branch.label,
            body: cloneKVMInstructions(branch.body)
          }))
        }
      : {})
  }));
}

function cloneKVMFunction(kvmFunc) {
  return {
    ...kvmFunc,
    body: cloneKVMInstructions(kvmFunc.body)
  };
}

function compileModule(mainRelName, defs) {
  const compiled = new Set();
  const queue = [mainRelName];
  const wats = [];
  const nameMap = cleanFunctionNameMap(Object.keys(defs.rels));
  let entryBody;

  while (queue.length > 0) {
    const name = queue.shift();
    if (compiled.has(name)) continue;
    compiled.add(name);

    const relDef = defs.rels[name];
    if (!relDef) {
      throw new Error(`Relation ${name} not found`);
    }

    const kvmFunc = lowerToKVM(relDef, name);
    if (name === mainRelName) entryBody = kvmFunc.body;
    kvmFunc.typePatternGraph = relDef.typePatternGraph;
    scanCalls(kvmFunc.body, compiled, queue);

    kvmFunc.name = nameMap.get(name) || cleanName(name);
    cleanCallNames(kvmFunc.body, nameMap);
    const wasmText = lowerToWasm(kvmFunc, kvmFunc.name);
    wats.push(wasmText);
  }

  return {
    wat: wats.join("\n\n"),
    relationNames: [...compiled],
    entryBody,
    entryName: nameMap.get(mainRelName) || cleanName(mainRelName)
  };
}

function compileKVMModule(mainRelName, kvmProgram) {
  const compiled = new Set();
  const queue = [mainRelName];
  const wats = [];
  const nameMap = cleanFunctionNameMap(Object.keys(kvmProgram));
  const cleanKVMProgram = Object.fromEntries(
    Object.entries(kvmProgram).map(([name, kvmFunc]) => [nameMap.get(name), kvmFunc])
  );

  while (queue.length > 0) {
    const name = queue.shift();
    if (compiled.has(name)) continue;
    compiled.add(name);

    const originalFunc = kvmProgram[name];
    if (!originalFunc || !Array.isArray(originalFunc.body)) {
      throw new Error(`kVM function ${name} not found`);
    }

    scanCalls(originalFunc.body, compiled, queue);

    const kvmFunc = cloneKVMFunction(originalFunc);
    kvmFunc.name = nameMap.get(name);
    cleanCallNames(kvmFunc.body, nameMap);
    wats.push(lowerToWasm(kvmFunc, kvmFunc.name, { kvmProgram: cleanKVMProgram }));
  }

  return {
    wat: wats.join("\n\n"),
    entryName: nameMap.get(mainRelName)
  };
}

function getPatternPropertyList(graph, patternId) {
  const nodeId = graph.find(patternId);
  return patternToPropertyList(exportPatternGraph(graph, nodeId));
}

function validateMetadata(metadata) {
  if (!metadata || metadata.format !== ARTIFACT_FORMAT || metadata.version !== ARTIFACT_VERSION) {
    throw new Error("Unsupported k WebAssembly artifact metadata");
  }
  if (typeof metadata.entry !== "string") {
    throw new Error("WebAssembly artifact metadata is missing its entry point");
  }
  if (!Array.isArray(metadata.inputPattern) || !Array.isArray(metadata.outputPattern)) {
    throw new Error("WebAssembly artifact metadata is missing its input/output patterns");
  }
  if (!Array.isArray(metadata.tags)) {
    throw new Error("WebAssembly artifact metadata is missing its tag table");
  }
  propertyListToPattern(metadata.inputPattern);
  propertyListToPattern(metadata.outputPattern);
  return metadata;
}

function metadataFromModule(module) {
  const sections = WebAssembly.Module.customSections(module, METADATA_SECTION);
  if (sections.length !== 1) {
    throw new Error(`Expected one '${METADATA_SECTION}' custom section, found ${sections.length}`);
  }
  return validateMetadata(JSON.parse(Buffer.from(sections[0]).toString("utf8")));
}

function isMonomorphicPattern(pattern) {
  return Array.isArray(pattern) &&
    pattern.length > 0 &&
    pattern.every(([kind]) => kind === "closed-product" || kind === "closed-union");
}

function sameClosedPattern(inputPattern, outputPattern) {
  return isMonomorphicPattern(inputPattern) &&
    JSON.stringify(inputPattern) === JSON.stringify(outputPattern);
}

// Prove a straight-line return of the original input. Every guard must be
// implied by the contract that will be checked at the wire boundary.
function isWireIdentity(body, inputPattern, outputPattern) {
  if (!sameClosedPattern(inputPattern, outputPattern) || !body?.length) return false;
  const contract = JSON.stringify(inputPattern);
  let input = "%in";
  for (const inst of body.slice(0, -1)) {
    if (inst.src !== input || !inst.dest) return false;
    if (inst.op !== "id" &&
        !(inst.op === "guard_pattern" && JSON.stringify(inst.pattern) === contract)) return false;
    input = inst.dest;
  }
  const last = body[body.length - 1];
  return last.op === "return" && last.src === input;
}

function classifyTyping(inputPattern, outputPattern, status = "unknown", mode = "generic") {
  const input = isMonomorphicPattern(inputPattern) ? "monomorphic" : "polymorphic";
  const output = isMonomorphicPattern(outputPattern) ? "monomorphic" : "polymorphic";
  return {
    status,
    mode,
    input,
    output,
    program: input === "monomorphic" && output === "monomorphic" ? "monomorphic" : "polymorphic"
  };
}

function compileStatsByRelName(compileStats = {}) {
  const byName = new Map();
  for (const scc of compileStats.sccs || []) {
    for (const member of scc.members || []) {
      byName.set(member, scc);
    }
  }
  return byName;
}

function relTypeStatus(defs, name) {
  const rel = defs.rels?.[name];
  const explicit = rel?.typeDerivation?.status;
  if (explicit) return explicit;
  const stats = compileStatsByRelName(defs.compileStats);
  const scc = stats.get(name) || (name.includes("$") ? stats.get(name.split("$")[0]) : null);
  if (scc) return scc.converged ? "converged" : "not-converged";
  return "unknown";
}

function assertRelationsConverged(defs, relationNames) {
  for (const name of relationNames) {
    const status = relTypeStatus(defs, name);
    if (status !== "converged") {
      throw new Error(`Cannot compile '${name}' to WebAssembly: type derivation is ${status}`);
    }
  }
}

function intersectInputEnvelope(inputPattern, valuePattern) {
  try {
    return intersectPropertyListPatterns(inputPattern, valuePattern);
  } catch (error) {
    throw new TypeError(
      "Input value envelope does not intersect WebAssembly artifact input pattern.\n" +
      ` - input pattern: ${JSON.stringify(inputPattern)}\n` +
      ` - value envelope: ${JSON.stringify(valuePattern)}`
    );
  }
}

function validateInputEnvelope(inputPattern, valuePattern) {
  intersectInputEnvelope(inputPattern, valuePattern);
}

async function compileWasmArtifactFromDefs(
  defs,
  mainRelName = "__main__",
  { typingMode = "generic" } = {}
) {
  resetTagIds();
  const mainRel = defs.rels[mainRelName];
  if (!mainRel) {
    throw new Error(`No main relation (${mainRelName}) defined in script`);
  }

  const { wat: moduleWatBody, relationNames, entryName, entryBody } = compileModule(
    mainRelName,
    defs
  );
  assertRelationsConverged(defs, relationNames);
  const fullWat = runtimeWat.trim().slice(0, -1) + "\n" + moduleWatBody + "\n)";
  const graph = mainRel.typePatternGraph;
  const inputPattern = getPatternPropertyList(graph, mainRel.def.patterns[0]);
  const outputPattern = getPatternPropertyList(graph, mainRel.def.patterns[1]);
  const metadata = {
    format: ARTIFACT_FORMAT,
    version: ARTIFACT_VERSION,
    abi: "arena-v1",
    entry: entryName || cleanName(mainRelName),
    inputPattern,
    outputPattern,
    ...(isWireIdentity(entryBody, inputPattern, outputPattern) && { wireIdentity: true }),
    typing: classifyTyping(
      inputPattern,
      outputPattern,
      relTypeStatus(defs, mainRelName),
      typingMode
    ),
    tags: getTagEntries()
  };
  return appendCustomSection(await compileWat(fullWat), METADATA_SECTION, JSON.stringify(metadata));
}

function normalizeKVMInput(kvmInput, { entry = "__main__", typingMode = "generic", inputEnvelopePattern = null } = {}) {
  if (kvmInput?.format === "k-vm") {
    if (kvmInput.layer === "KVM-P" && inputEnvelopePattern) {
      kvmInput = specializeKVM(kvmInput, inputEnvelopePattern);
    }
    const program = kvmInput.functions;
    if (!program || typeof program !== "object" || Array.isArray(program)) {
      throw new Error("Expected .kvm artifact to contain a functions object");
    }
    if (kvmInput.layer != null && !["KVM", "KVM-P", "KVM-M"].includes(kvmInput.layer)) {
      throw new Error(`Unsupported .kvm artifact layer '${kvmInput.layer}'`);
    }
    return {
      program,
      entry: kvmInput.entry || entry,
      typingMode: kvmInput.layer === "KVM" || kvmInput.layer === "KVM-M" ? "specialized" : typingMode,
      relation: kvmInput.relation || null
    };
  }

  return {
    program: kvmInput,
    entry,
    typingMode,
    relation: null
  };
}

async function compileWasmArtifactFromKVM(kvmInput, options = {}) {
  resetTagIds();
  const normalized = normalizeKVMInput(kvmInput, options);
  const { program: kvmProgram, relation } = normalized;
  const entry = normalized.entry;
  const typingMode = normalized.typingMode;

  if (!kvmProgram || typeof kvmProgram !== "object" || Array.isArray(kvmProgram)) {
    throw new Error("Expected .kvm input to contain a JSON object of kVM functions");
  }

  const mainFunc = kvmProgram[entry];
  if (!mainFunc) {
    throw new Error(`No kVM entry function (${entry}) defined in program`);
  }
  if (!Array.isArray(mainFunc.inputPattern) || !Array.isArray(mainFunc.outputPattern)) {
    throw new Error(`kVM entry function (${entry}) is missing input/output patterns`);
  }

  const moduleWat = compileKVMModule(entry, kvmProgram);
  const moduleWatBody = moduleWat.wat;
  const fullWat = runtimeWat.trim().slice(0, -1) + "\n" + moduleWatBody + "\n)";
  const metadata = {
    format: ARTIFACT_FORMAT,
    version: ARTIFACT_VERSION,
    abi: "arena-v1",
    entry: moduleWat.entryName,
    relation,
    inputPattern: mainFunc.inputPattern,
    outputPattern: mainFunc.outputPattern,
    ...(isWireIdentity(mainFunc.body, mainFunc.inputPattern, mainFunc.outputPattern) && { wireIdentity: true }),
    typing: classifyTyping(
      mainFunc.inputPattern,
      mainFunc.outputPattern,
      mainFunc.isConverged ? "converged" : "unknown",
      typingMode
    ),
    tags: getTagEntries()
  };
  return appendCustomSection(await compileWat(fullWat), METADATA_SECTION, JSON.stringify(metadata));
}

export async function compilePolymorphicKVMWasm(object, relation) {
  const { kvm, plan } = compilePolymorphicKVM(object, relation);
  return linkPolymorphicWasm(await compileWasmArtifactFromKVM(kvm), plan);
}

async function compileWasmArtifactFromObject(
  object,
  { entry = null, inputEnvelopePattern = null } = {}
) {
  if (!object?.rels) {
    throw new Error("Expected .ko input to contain k object relations");
  }
  if (object.main == null) {
    throw new Error(
      "Cannot compile a .klib library to WebAssembly without a main relation"
    );
  }
  const mainRelName = entry || object.main || "__main__";
  let defs = { rels: object.rels, compileStats: object.compileStats };
  let typingMode = "generic";

  if (inputEnvelopePattern) {
    const mainRel = object.rels[mainRelName];
    if (!mainRel) {
      throw new Error(`No main relation (${mainRelName}) defined in object`);
    }
    const inputPattern = getPatternPropertyList(
      mainRel.typePatternGraph,
      mainRel.def.patterns[0]
    );
    const outputPattern = getPatternPropertyList(
      mainRel.typePatternGraph,
      mainRel.def.patterns[1]
    );
    const typing = classifyTyping(inputPattern, outputPattern);
    if (typing.program === "polymorphic") {
      const specialized = specializeObjectRelations(
        object,
        mainRelName,
        inputEnvelopePattern
      );
      defs = {
        rels: specialized.rels,
        relAlias: specialized.relAlias,
        compileStats: specialized.compileStats
      };
      typingMode = "specialized";
    }
  }

  return compileWasmArtifactFromDefs(defs, mainRelName, {
    typingMode
  });
}

async function compileWasmArtifact(
  source,
  {
    libraries = [],
    use = [],
    exports = [],
    source: sourceName = null,
    inputEnvelopePattern = null
  } = {}
) {
  const specs = use.length > 0 ? use : exports;
  const options = {
    libraries,
    useSpecs: specs,
    ...(sourceName ? { source: sourceName } : {})
  };
  let defs = annotate(source, options);

  let typingMode = "generic";
  if (inputEnvelopePattern) {
    const mainRel = defs.rels.__main__;
    const inputPattern = getPatternPropertyList(
      mainRel.typePatternGraph,
      mainRel.def.patterns[0]
    );
    const outputPattern = getPatternPropertyList(
      mainRel.typePatternGraph,
      mainRel.def.patterns[1]
    );
    if (classifyTyping(inputPattern, outputPattern).program === "polymorphic") {
      const obj = {
        format: "k-object",
        rels: defs.rels,
        relAlias: defs.relAlias,
        compileStats: defs.compileStats,
        main: "__main__"
      };
      const specialized = specializeObjectRelations(
        obj,
        "__main__",
        inputEnvelopePattern
      );
      defs = {
        rels: specialized.rels,
        relAlias: specialized.relAlias,
        compileStats: specialized.compileStats
      };
      typingMode = "specialized";
    }
  }

  return compileWasmArtifactFromDefs(defs, "__main__", {
    typingMode
  });
}

function createTagRegistry(entries) {
  const tagToId = new Map();
  const idToTag = new Map();
  let nextId = 1;

  for (const entry of entries) {
    if (!entry || typeof entry.tag !== "string" || !Number.isInteger(entry.id) || entry.id < 1) {
      throw new Error("WebAssembly artifact metadata contains an invalid tag entry");
    }
    if (tagToId.has(entry.tag) || idToTag.has(entry.id)) {
      throw new Error("WebAssembly artifact metadata contains a duplicate tag entry");
    }
    tagToId.set(entry.tag, entry.id);
    idToTag.set(entry.id, entry.tag);
    nextId = Math.max(nextId, entry.id + 1);
  }

  return {
    getId(tag) {
      if (!tagToId.has(tag)) {
        tagToId.set(tag, nextId);
        idToTag.set(nextId, tag);
        nextId++;
      }
      return tagToId.get(tag);
    },
    getTag(id) {
      return idToTag.get(id) ?? null;
    }
  };
}

const subpatternCache = new WeakMap();
const patternIndexCache = new WeakMap();

function patternForNode(patternPropertyList, patternNodeId) {
  if (!patternPropertyList || patternNodeId == null) return null;
  let byNode = subpatternCache.get(patternPropertyList);
  if (!byNode) {
    byNode = new Array(patternPropertyList.length);
    subpatternCache.set(patternPropertyList, byNode);
  }
  let cached = byNode[patternNodeId];
  if (cached === undefined) {
    const subpattern = cloneSubpattern(patternPropertyList, patternNodeId);
    cached = subpattern?.[0]?.[0] === "any" ? null : subpattern;
    byNode[patternNodeId] = cached;
  }
  return cached;
}

function getPatternIndex(pattern) {
  let indexed = patternIndexCache.get(pattern);
  if (indexed) return indexed;
  let allClosed = true;
  const nodes = pattern.nodes.map((node) => {
    if (node.kind !== NODE_KIND.CLOSED_PRODUCT && node.kind !== NODE_KIND.CLOSED_UNION) {
      allClosed = false;
    }
    const edgeByLabel = new Map();
    const closedFields = new Array(node.edges.length);
    const closedLabelSet = new Set();
    for (let i = 0; i < node.edges.length; i++) {
      const edge = node.edges[i];
      edgeByLabel.set(edge.label, edge);
      closedFields[i] = { label: edge.label, patternNodeId: edge.target };
      closedLabelSet.add(edge.label);
    }
    return { edgeByLabel, closedFields, closedLabelSet };
  });
  indexed = { nodes, allClosed };
  patternIndexCache.set(pattern, indexed);
  return indexed;
}

function valueWithPatternNode(value, patternPropertyList, patternNodeId) {
  const pattern = patternForNode(patternPropertyList, patternNodeId);
  return pattern ? withPattern(value, pattern) : value;
}

function constrainArenaValue(value, patternPropertyList, patternNodeId) {
  const staticPattern = patternForNode(patternPropertyList, patternNodeId);
  if (!staticPattern) return value;
  if (!value.pattern) return withPattern(value, staticPattern);
  return withPattern(value, intersectInputEnvelope(staticPattern, value.pattern));
}

function wasmPtr(ptr) {
  return ptr >>> 0;
}

function readArenaValue(exports, ptr, pattern, patternNodeId, patternPropertyList, arenaValues, tags, options = null) {
  const attachPatterns = options?.attachPatterns !== false;
  const hasArenaValues = arenaValues != null && arenaValues.size > 0;
  const patternIndex = getPatternIndex(pattern);
  const view = new DataView(exports.memory.buffer);
  let result;
  const stack = [{
    ptr: wasmPtr(ptr),
    patternNodeId,
    assign(value) {
      result = value;
    }
  }];

  while (stack.length > 0) {
    const frame = stack.pop();
    const patternNode = pattern.nodes[frame.patternNodeId];
    const nodeIndex = patternIndex.nodes[frame.patternNodeId];

    if (hasArenaValues && arenaValues.has(frame.ptr)) {
      frame.assign(constrainArenaValue(arenaValues.get(frame.ptr), patternPropertyList, frame.patternNodeId));
      continue;
    }

    if (patternNode.kind === NODE_KIND.ANY) {
      throw new Error(`Cannot decode arena pointer ${frame.ptr} through an unconstrained output pattern`);
    }

    if (patternNode.kind === NODE_KIND.OPEN_PRODUCT || patternNode.kind === NODE_KIND.CLOSED_PRODUCT) {
      const N = view.getUint32(frame.ptr + 4, true);
      const product = {};
      const nodePattern = attachPatterns ? patternForNode(patternPropertyList, frame.patternNodeId) : null;
      frame.assign(Value.product(product, nodePattern));
      for (let i = N - 1; i >= 0; i--) {
        const tagId = view.getUint32(frame.ptr + 8 + 4 * i, true);
        const label = tags.getTag(tagId) || patternNode.edges[i]?.label;
        const edge = nodeIndex.edgeByLabel.get(label);
        const childPtr = view.getUint32(frame.ptr + 8 + 4 * N + 4 * i, true);
        stack.push({
          ptr: wasmPtr(childPtr),
          patternNodeId: edge?.target ?? null,
          assign(value) {
            product[label] = value;
          }
        });
      }
      continue;
    }

    if (patternNode.kind === NODE_KIND.OPEN_UNION || patternNode.kind === NODE_KIND.CLOSED_UNION) {
      const tag = tags.getTag(view.getUint32(frame.ptr + 4, true));
      const edge = nodeIndex.edgeByLabel.get(tag);
      if (!edge) {
        throw new Error(`Variant tag '${tag}' not found in output pattern edges`);
      }
      const payloadPtr = view.getUint32(frame.ptr + 8, true);
      const nodePattern = attachPatterns ? patternForNode(patternPropertyList, frame.patternNodeId) : null;
      const variant = Value.variant(tag, undefined, nodePattern);
      frame.assign(variant);
      stack.push({
        ptr: wasmPtr(payloadPtr),
        patternNodeId: edge.target,
        assign(value) {
          variant.value = value;
        }
      });
      continue;
    }

    throw new Error(`Unsupported pattern kind: ${patternNode.kind}`);
  }

  return result;
}

function writeValueToArena(exports, value, pattern, patternNodeId, arenaValues, tags, patternPropertyList = null) {
  const patternIndex = getPatternIndex(pattern);
  let memBuf = exports.memory.buffer;
  let view = new DataView(memBuf);
  const getView = () => {
    if (exports.memory.buffer !== memBuf) {
      memBuf = exports.memory.buffer;
      view = new DataView(memBuf);
    }
    return view;
  };
  let result;
  const stack = [{
    value,
    patternNodeId,
    assign(ptr) {
      result = ptr;
    }
  }];

  while (stack.length > 0) {
    const frame = stack.pop();

    if (frame.finishProduct) {
      const N = frame.childPtrs.length;
      const v = getView();
      v.setUint32(frame.ptr, 8 + 8 * N, true);
      v.setUint32(frame.ptr + 4, N, true);
      for (let i = 0; i < N; i++) {
        const tagId = tags.getId(frame.fields[i].label);
        const offset = 8 + 4 * N + 4 * i;
        v.setUint32(frame.ptr + 8 + 4 * i, tagId, true);
        v.setUint32(frame.ptr + offset, frame.childPtrs[i], true);
      }
      if (arenaValues != null) {
        arenaValues.set(frame.ptr, valueWithPatternNode(frame.value, patternPropertyList, frame.patternNodeId));
      }
      frame.assign(frame.ptr);
      continue;
    }

    if (frame.finishVariant) {
      const ptr = wasmPtr(exports.alloc(12));
      const v = getView();
      v.setUint32(ptr, 12, true);
      v.setUint32(ptr + 4, tags.getId(frame.value.tag), true);
      v.setUint32(ptr + 8, frame.childPtr, true);
      if (arenaValues != null) {
        arenaValues.set(ptr, valueWithPatternNode(frame.value, patternPropertyList, frame.patternNodeId));
      }
      frame.assign(ptr);
      continue;
    }

    const patternNode = frame.patternNodeId == null ? null : pattern.nodes[frame.patternNodeId];
    const nodeIndex = frame.patternNodeId == null ? null : patternIndex.nodes[frame.patternNodeId];
    if (isProduct(frame.value)) {
      const isAny = patternNode == null || patternNode.kind === NODE_KIND.ANY;
      const isOpenProduct = patternNode?.kind === NODE_KIND.OPEN_PRODUCT;
      const isClosedProduct = patternNode?.kind === NODE_KIND.CLOSED_PRODUCT;
      if (!isAny && !isOpenProduct && !isClosedProduct) {
        throw new Error(`Cannot encode product value through input pattern node ${frame.patternNodeId}`);
      }

      let fields;
      if (isClosedProduct) {
        fields = nodeIndex.closedFields;
        const prod = frame.value.product;
        let presentCount = 0;
        for (let i = 0; i < fields.length; i++) {
          const label = fields[i].label;
          if (!Object.hasOwn(prod, label)) {
            const keys = Object.keys(prod);
            for (let k = 0; k < keys.length; k++) {
              if (!nodeIndex.closedLabelSet.has(keys[k])) {
                throw new Error(`Product field '${keys[k]}' is not present in input pattern node ${frame.patternNodeId}`);
              }
            }
            throw new Error(`Product field '${label}' is required by input pattern node ${frame.patternNodeId}`);
          }
          presentCount++;
        }
        const keys = Object.keys(prod);
        if (keys.length !== presentCount) {
          for (let k = 0; k < keys.length; k++) {
            if (!nodeIndex.closedLabelSet.has(keys[k])) {
              throw new Error(`Product field '${keys[k]}' is not present in input pattern node ${frame.patternNodeId}`);
            }
          }
        }
      } else if (isOpenProduct) {
        for (const edge of patternNode.edges) {
          if (!Object.hasOwn(frame.value.product, edge.label)) {
            throw new Error(`Product field '${edge.label}' is required by input pattern node ${frame.patternNodeId}`);
          }
        }
        fields = Object.keys(frame.value.product)
          .sort()
          .map((label) => {
            const edge = nodeIndex.edgeByLabel.get(label);
            return { label, patternNodeId: edge ? edge.target : null };
          });
      } else {
        fields = Object.keys(frame.value.product)
          .sort()
          .map((label) => ({ label, patternNodeId: frame.patternNodeId }));
      }

      const childPtrs = new Array(fields.length);
      const ptr = wasmPtr(exports.alloc(8 + 8 * fields.length));
      stack.push({
        finishProduct: true,
        value: frame.value,
        patternNodeId: frame.patternNodeId,
        fields,
        ptr,
        childPtrs,
        assign: frame.assign
      });
      for (let i = fields.length - 1; i >= 0; i--) {
        const field = fields[i];
        stack.push({
          value: frame.value.product[field.label],
          patternNodeId: field.patternNodeId,
          assign(p) {
            childPtrs[i] = p;
          }
        });
      }
      continue;
    }

    if (isVariant(frame.value)) {
      const isAny = patternNode == null || patternNode.kind === NODE_KIND.ANY;
      const isOpenUnion = patternNode?.kind === NODE_KIND.OPEN_UNION;
      const isClosedUnion = patternNode?.kind === NODE_KIND.CLOSED_UNION;
      if (!isAny && !isOpenUnion && !isClosedUnion) {
        throw new Error(`Cannot encode variant value through input pattern node ${frame.patternNodeId}`);
      }

      const edge = isAny ? null : nodeIndex.edgeByLabel.get(frame.value.tag);
      if (isClosedUnion && !edge) {
        throw new Error(`Variant tag '${frame.value.tag}' is not present in input pattern node ${frame.patternNodeId}`);
      }
      const variantFrame = {
        finishVariant: true,
        value: frame.value,
        patternNodeId: frame.patternNodeId,
        childPtr: null,
        assign: frame.assign
      };
      stack.push(variantFrame);
      stack.push({
        value: frame.value.value,
        patternNodeId: edge ? edge.target : null,
        assign(ptr) {
          variantFrame.childPtr = ptr;
        }
      });
      continue;
    }

    throw new Error(`Unsupported value type: ${frame.value}`);
  }

  return result;
}

const HANDLE_TAG_BIT0 = "\u0000uvm0";
const HANDLE_TAG_BIT1 = "\u0000uvm1";
const HANDLE_TAG_END = "\u0000uvmEnd";

function indexCarrierLayout(layout, tags) {
  return layout.map(([kind, edges]) => {
    if (kind === "opaque") {
      return { kind: "opaque" };
    }
    if (kind === "closed-product") {
      const tagIds = new Uint32Array(edges.length);
      const targets = new Int32Array(edges.length);
      for (let i = 0; i < edges.length; i++) {
        tagIds[i] = tags.getId(edges[i][0]);
        targets[i] = edges[i][1];
      }
      return { kind: "closed-product", count: edges.length, tagIds, targets };
    }
    if (kind === "closed-union") {
      const tagIds = new Uint32Array(edges.length);
      const targets = new Int32Array(edges.length);
      const ordByTagId = new Map();
      for (let i = 0; i < edges.length; i++) {
        const tid = tags.getId(edges[i][0]);
        tagIds[i] = tid;
        targets[i] = edges[i][1];
        ordByTagId.set(tid, i);
      }
      return { kind: "closed-union", count: edges.length, tagIds, targets, ordByTagId };
    }
    throw new Error(`Unsupported carrier layout kind: ${kind}`);
  });
}

function writeCarrierWordsToArena(exports, words, indexedLayout, handleTags) {
  let memBuf = exports.memory.buffer;
  let view = new DataView(memBuf);
  const getView = () => {
    if (exports.memory.buffer !== memBuf) {
      memBuf = exports.memory.buffer;
      view = new DataView(memBuf);
    }
    return view;
  };

  let endHandlePtr = 0;
  const getEndHandlePtr = () => {
    if (endHandlePtr !== 0) return endHandlePtr;
    const unitPtr = wasmPtr(exports.alloc(8));
    let v = getView();
    v.setUint32(unitPtr, 8, true);
    v.setUint32(unitPtr + 4, 0, true);
    const endPtr = wasmPtr(exports.alloc(12));
    v = getView();
    v.setUint32(endPtr, 12, true);
    v.setUint32(endPtr + 4, handleTags.end, true);
    v.setUint32(endPtr + 8, unitPtr, true);
    endHandlePtr = endPtr;
    return endPtr;
  };

  const handlePtrCache = new Map();
  const buildHandlePtr = (id) => {
    const cached = handlePtrCache.get(id);
    if (cached !== undefined) return cached;
    let ptr = getEndHandlePtr();
    if (id > 0) {
      const bits = [];
      let rem = id;
      while (rem > 0) {
        bits.push(rem & 1);
        rem = Math.floor(rem / 2);
      }
      for (let i = bits.length - 1; i >= 0; i--) {
        const nextPtr = wasmPtr(exports.alloc(12));
        const v = getView();
        v.setUint32(nextPtr, 12, true);
        v.setUint32(nextPtr + 4, bits[i] ? handleTags.bit1 : handleTags.bit0, true);
        v.setUint32(nextPtr + 8, ptr, true);
        ptr = nextPtr;
      }
    }
    handlePtrCache.set(id, ptr);
    return ptr;
  };

  let wordPos = 0;
  let rootPtr = 0;
  const ptrResults = [];
  // Tasks: nodeId >= 0 (visit node), or { finishProduct: true, node, ptr } | { finishVariant: true, tagId }
  const stack = [0];

  while (stack.length > 0) {
    const task = stack.pop();
    if (typeof task === "object") {
      if (task.finishVariant) {
        const childPtr = ptrResults.pop();
        const ptr = wasmPtr(exports.alloc(12));
        const v = getView();
        v.setUint32(ptr, 12, true);
        v.setUint32(ptr + 4, task.tagId, true);
        v.setUint32(ptr + 8, childPtr, true);
        ptrResults.push(ptr);
      } else {
        const N = task.node.count;
        const tagIds = task.node.tagIds;
        const ptr = task.ptr;
        const v = getView();
        v.setUint32(ptr, 8 + 8 * N, true);
        v.setUint32(ptr + 4, N, true);
        const base = ptrResults.length - N;
        for (let i = 0; i < N; i++) {
          v.setUint32(ptr + 8 + 4 * i, tagIds[i], true);
          v.setUint32(ptr + 8 + 4 * N + 4 * i, ptrResults[base + i], true);
        }
        ptrResults.length = base;
        ptrResults.push(ptr);
      }
      continue;
    }

    const node = indexedLayout[task];
    if (node.kind === "opaque") {
      const id = Number(words[wordPos++]);
      ptrResults.push(buildHandlePtr(id));
    } else if (node.kind === "closed-product") {
      const N = node.count;
      const ptr = wasmPtr(exports.alloc(8 + 8 * N));
      if (N === 0) {
        const v = getView();
        v.setUint32(ptr, 8, true);
        v.setUint32(ptr + 4, 0, true);
        ptrResults.push(ptr);
      } else {
        stack.push({ finishProduct: true, node, ptr });
        for (let i = N - 1; i >= 0; i--) {
          stack.push(node.targets[i]);
        }
      }
    } else {
      const ord = Number(words[wordPos++]);
      stack.push({ finishVariant: true, tagId: node.tagIds[ord] });
      stack.push(node.targets[ord]);
    }
  }

  rootPtr = ptrResults[0];
  return rootPtr;
}

function readCarrierWordsFromArena(exports, rootPtr, indexedLayout, handleTags) {
  const view = new DataView(exports.memory.buffer);
  const words = [];
  const stack = [wasmPtr(rootPtr), 0];

  while (stack.length > 0) {
    const nodeId = stack.pop();
    const ptr = stack.pop();
    const node = indexedLayout[nodeId];

    if (node.kind === "opaque") {
      let id = 0;
      let weight = 1;
      let cur = ptr;
      for (;;) {
        const tagId = view.getUint32(cur + 4, true);
        if (tagId === handleTags.end) break;
        if (tagId === handleTags.bit1) {
          id += weight;
        } else if (tagId !== handleTags.bit0) {
          throw new Error("Compiled relation returned an invalid opaque handle");
        }
        weight *= 2;
        if (weight > 2 ** 33) {
          throw new Error("Compiled relation returned an invalid opaque handle");
        }
        cur = wasmPtr(view.getUint32(cur + 8, true));
      }
      words.push(BigInt(id));
    } else if (node.kind === "closed-product") {
      const M = node.count;
      if (M === 0) continue;
      const N = view.getUint32(ptr + 4, true);
      const tagIds = node.tagIds;
      const targets = node.targets;
      for (let j = M - 1; j >= 0; j--) {
        const wantTag = tagIds[j];
        let childPtr = -1;
        if (j < N && view.getUint32(ptr + 8 + 4 * j, true) === wantTag) {
          childPtr = wasmPtr(view.getUint32(ptr + 8 + 4 * N + 4 * j, true));
        } else {
          for (let i = 0; i < N; i++) {
            if (view.getUint32(ptr + 8 + 4 * i, true) === wantTag) {
              childPtr = wasmPtr(view.getUint32(ptr + 8 + 4 * N + 4 * i, true));
              break;
            }
          }
        }
        if (childPtr < 0) {
          throw new Error(`Missing product field tag ${wantTag} in Wasm carrier output`);
        }
        stack.push(childPtr, targets[j]);
      }
    } else {
      const tagId = view.getUint32(ptr + 4, true);
      const ord = node.ordByTagId.get(tagId);
      if (ord === undefined) {
        throw new Error(`Variant tag id ${tagId} not found in Wasm carrier output layout`);
      }
      words.push(BigInt(ord));
      const payloadPtr = wasmPtr(view.getUint32(ptr + 8, true));
      stack.push(payloadPtr, node.targets[ord]);
    }
  }

  return words;
}

async function instantiateWasmArtifact(wasmBuffer) {
  const module = wasmBuffer instanceof WebAssembly.Module ? wasmBuffer : await WebAssembly.compile(wasmBuffer);
  const metadata = metadataFromModule(module);
  const plan = readPolymorphicWasmPlan(module);
  const instance = await WebAssembly.instantiate(module);
  const exports = instance.exports;
  const tags = createTagRegistry(metadata.tags);
  const inputPattern = propertyListToPattern(metadata.inputPattern);
  const outputPattern = propertyListToPattern(metadata.outputPattern);
  const closedCarrier = getPatternIndex(inputPattern).allClosed && getPatternIndex(outputPattern).allClosed;
  const readCarrierOptions = closedCarrier ? { attachPatterns: false } : null;
  const carrierPlanInfo = plan ? {
    inputLayout: indexCarrierLayout(liveCarrierLayout(plan, plan.input), tags),
    outputLayout: indexCarrierLayout(liveCarrierLayout(plan, plan.output), tags),
    handleTags: {
      bit0: tags.getId(HANDLE_TAG_BIT0),
      bit1: tags.getId(HANDLE_TAG_BIT1),
      end: tags.getId(HANDLE_TAG_END)
    }
  } : null;
  const validateIdentityWire = metadata.wireIdentity === true &&
    sameClosedPattern(metadata.inputPattern, metadata.outputPattern)
    ? makeWireValidator(metadata.outputPattern)
    : null;

  function executeCarrier(inputBuffer, options = {}) {
    const trusted = Boolean(options?.trusted);
    const t0 = process.hrtime.bigint();
    if (validateIdentityWire?.(inputBuffer, { trusted })) {
      const validated = process.hrtime.bigint();
      let outputWire;
      if (trusted && validateIdentityWire.exactTotalBits >= 0) {
        const totalBits = validateIdentityWire.exactTotalBits;
        const exactBytes = (totalBits + 7) >> 3;
        outputWire = Buffer.from(inputBuffer.subarray(0, exactBytes));
        const rem = totalBits & 7;
        if (rem > 0) outputWire[exactBytes - 1] &= (0xff << (8 - rem)) & 0xff;
      } else {
        outputWire = Buffer.from(inputBuffer);
      }
      if (!options.trace) return outputWire;
      const done = process.hrtime.bigint();
      return {
        outputWire,
        trace: {
          decodeNs: Number(validated - t0),
          flatInNs: 0,
          evalNs: 0,
          flatOutNs: 0,
          encodeNs: Number(done - validated),
          totalNs: Number(done - t0)
        }
      };
    }

    const { pattern: valuePattern, value } = decodeWire(inputBuffer, { trusted });
    if (!isMonomorphicPattern(metadata.inputPattern)) {
      validateInputEnvelope(metadata.inputPattern, valuePattern);
    }
    const t1 = process.hrtime.bigint();
    const mark = exports.arena_mark ? exports.arena_mark() : 0;
    const arenaValues = closedCarrier ? null : new Map();
    let ptrIn;
    try {
      ptrIn = writeValueToArena(exports, value, inputPattern, 0, arenaValues, tags, metadata.inputPattern);
    } catch (error) {
      checkWasmOom(exports);
      throw error;
    }
    const t2 = process.hrtime.bigint();
    let result;
    try {
      result = exports[metadata.entry](ptrIn);
    } catch (error) {
      checkWasmOom(exports);
      throw error;
    }
    if (result[1] !== 1) {
      if (exports.arena_reset) exports.arena_reset(mark);
      throw new KVMWasmRelationFailure();
    }
    const t3 = process.hrtime.bigint();
    const output = readArenaValue(
      exports,
      wasmPtr(result[0]),
      outputPattern,
      0,
      metadata.outputPattern,
      arenaValues,
      tags,
      readCarrierOptions
    );
    const t4 = process.hrtime.bigint();
    const outWire = encodeToWire(output, closedCarrier ? metadata.outputPattern : output.pattern);
    const t5 = process.hrtime.bigint();
    if (exports.arena_reset) exports.arena_reset(mark);

    if (options.trace) {
      return {
        outputWire: outWire,
        trace: {
          decodeNs: Number(t1 - t0),
          flatInNs: Number(t2 - t1),
          evalNs: Number(t3 - t2),
          flatOutNs: Number(t4 - t3),
          encodeNs: Number(t5 - t4),
          totalNs: Number(t5 - t0)
        }
      };
    }
    return outWire;
  }

  function execute(inputBuffer, options = {}) {
    if (!plan) return executeCarrier(inputBuffer, options);
    const trusted = Boolean(options?.trusted);
    const t0 = process.hrtime.bigint();
    const state = adaptPolymorphicInputWords(plan, inputBuffer, { trusted });
    const t1 = process.hrtime.bigint();
    const mark = exports.arena_mark ? exports.arena_mark() : 0;
    let ptrIn;
    try {
      ptrIn = writeCarrierWordsToArena(exports, state.words, carrierPlanInfo.inputLayout, carrierPlanInfo.handleTags);
    } catch (error) {
      checkWasmOom(exports);
      throw error;
    }
    const t2 = process.hrtime.bigint();
    let result;
    try {
      result = exports[metadata.entry](ptrIn);
    } catch (error) {
      checkWasmOom(exports);
      throw error;
    }
    if (result[1] !== 1) {
      if (exports.arena_reset) exports.arena_reset(mark);
      throw new KVMWasmRelationFailure();
    }
    const t3 = process.hrtime.bigint();
    let outWords;
    try {
      outWords = readCarrierWordsFromArena(
        exports,
        wasmPtr(result[0]),
        carrierPlanInfo.outputLayout,
        carrierPlanInfo.handleTags
      );
    } finally {
      if (exports.arena_reset) exports.arena_reset(mark);
    }
    const t4 = process.hrtime.bigint();
    const wire = restorePolymorphicOutputWords(plan, state, outWords, state.handles);
    if (!options.trace) return wire;
    const t5 = process.hrtime.bigint();
    return {
      outputWire: wire,
      trace: {
        decodeNs: Number(t1 - t0),
        flatInNs: Number(t2 - t1),
        evalNs: Number(t3 - t2),
        flatOutNs: Number(t4 - t3),
        encodeNs: Number(t5 - t4),
        totalNs: Number(t5 - t0)
      }
    };
  }

  function executeValue(inputValue, options = {}) {
    inputValue = withEffectiveProducts(inputValue);
    if (plan) {
      try {
        const result = execute(encodeToWire(inputValue), options);
        const { value: output } = decodeWire(options.trace ? result.outputWire : result);
        return options.trace ? { output, trace: result.trace } : output;
      } catch (error) {
        if (error instanceof KVMWasmRelationFailure) return undefined;
        throw error;
      }
    }
    const t0 = process.hrtime.bigint();
    const valuePattern = inputValue?.pattern || null;
    if (valuePattern && !isMonomorphicPattern(metadata.inputPattern)) {
      validateInputEnvelope(metadata.inputPattern, valuePattern);
    }
    const t1 = process.hrtime.bigint();
    const mark = exports.arena_mark ? exports.arena_mark() : 0;
    const arenaValues = new Map();
    let ptrIn;
    try {
      ptrIn = writeValueToArena(exports, inputValue, inputPattern, 0, arenaValues, tags, metadata.inputPattern);
    } catch (error) {
      checkWasmOom(exports);
      throw error;
    }
    const t2 = process.hrtime.bigint();
    let result;
    try {
      result = exports[metadata.entry](ptrIn);
    } catch (error) {
      checkWasmOom(exports);
      throw error;
    }
    if (result[1] !== 1) {
      if (exports.arena_reset) exports.arena_reset(mark);
      return undefined;
    }
    const t3 = process.hrtime.bigint();
    const output = readArenaValue(exports, wasmPtr(result[0]), outputPattern, 0, metadata.outputPattern, arenaValues, tags);
    const t4 = process.hrtime.bigint();
    if (exports.arena_reset) exports.arena_reset(mark);

    if (options.trace) {
      return {
        output,
        trace: {
          validateNs: Number(t1 - t0),
          flatInNs: Number(t2 - t1),
          evalNs: Number(t3 - t2),
          flatOutNs: Number(t4 - t3),
          totalNs: Number(t4 - t0)
        }
      };
    }
    return output;
  }

  return {
    module,
    instance,
    exports,
    metadata,
    tags,
    inputPattern,
    outputPattern,
    execute,
    executeValue
  };
}

async function runWasmArtifact(wasmBuffer, inputBuffer, options = {}) {
  const runner = await instantiateWasmArtifact(wasmBuffer);
  return runner.execute(inputBuffer, options);
}

export {
  ARTIFACT_FORMAT,
  ARTIFACT_VERSION,
  METADATA_SECTION,
  OutOfMemoryError,
  appendCustomSection,
  compileWasmArtifactFromKVM,
  compileWasmArtifactFromObject,
  compileWasmArtifact,
  instantiateWasmArtifact,
  metadataFromModule,
  readArenaValue,
  runWasmArtifact,
  wasmPtr,
  writeValueToArena
};

export default {
  ARTIFACT_FORMAT,
  ARTIFACT_VERSION,
  METADATA_SECTION,
  OutOfMemoryError,
  appendCustomSection,
  compileWasmArtifactFromKVM,
  compileWasmArtifactFromObject,
  compileWasmArtifact,
  metadataFromModule,
  readArenaValue,
  runWasmArtifact,
  wasmPtr,
  writeValueToArena
};
