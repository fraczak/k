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
import { adaptPolymorphicInput, restorePolymorphicOutput } from "@fraczak/k/codecs/runtime/polymorphic-wire.mjs";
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

function patternForNode(patternPropertyList, patternNodeId) {
  if (!patternPropertyList || patternNodeId == null) return null;
  const subpattern = cloneSubpattern(patternPropertyList, patternNodeId);
  return subpattern?.[0]?.[0] === "any" ? null : subpattern;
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

function readArenaValue(exports, ptr, pattern, patternNodeId, patternPropertyList, arenaValues, tags) {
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
    const view = new DataView(exports.memory.buffer);

    if (arenaValues.has(frame.ptr)) {
      frame.assign(constrainArenaValue(arenaValues.get(frame.ptr), patternPropertyList, frame.patternNodeId));
      continue;
    }

    if (patternNode.kind === NODE_KIND.ANY) {
      throw new Error(`Cannot decode arena pointer ${frame.ptr} through an unconstrained output pattern`);
    }

    if (patternNode.kind === NODE_KIND.OPEN_PRODUCT || patternNode.kind === NODE_KIND.CLOSED_PRODUCT) {
      const N = view.getUint32(frame.ptr + 4, true);
      const product = {};
      frame.assign(Value.product(product, patternForNode(patternPropertyList, frame.patternNodeId)));
      for (let i = N - 1; i >= 0; i--) {
        const tagId = view.getUint32(frame.ptr + 8 + 4 * i, true);
        const label = tags.getTag(tagId) || patternNode.edges[i]?.label;
        const edge = patternNode.edges.find((candidate) => candidate.label === label);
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
      const edge = patternNode.edges.find((candidate) => candidate.label === tag);
      if (!edge) {
        throw new Error(`Variant tag '${tag}' not found in output pattern edges`);
      }
      const payloadPtr = view.getUint32(frame.ptr + 8, true);
      const variant = Value.variant(tag, undefined, patternForNode(patternPropertyList, frame.patternNodeId));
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
      const view = new DataView(exports.memory.buffer);
      view.setUint32(frame.ptr, 8 + 8 * N, true);
      view.setUint32(frame.ptr + 4, N, true);
      for (let i = 0; i < N; i++) {
        const tagId = tags.getId(frame.fields[i].label);
        const offset = 8 + 4 * N + 4 * i;
        view.setUint32(frame.ptr + 8 + 4 * i, tagId, true);
        view.setUint32(frame.ptr + offset, frame.childPtrs[i], true);
      }
      arenaValues.set(frame.ptr, valueWithPatternNode(frame.value, patternPropertyList, frame.patternNodeId));
      frame.assign(frame.ptr);
      continue;
    }

    if (frame.finishVariant) {
      const ptr = wasmPtr(exports.alloc(12));
      const view = new DataView(exports.memory.buffer);
      view.setUint32(ptr, 12, true);
      view.setUint32(ptr + 4, tags.getId(frame.value.tag), true);
      view.setUint32(ptr + 8, frame.childPtr, true);
      arenaValues.set(ptr, valueWithPatternNode(frame.value, patternPropertyList, frame.patternNodeId));
      frame.assign(ptr);
      continue;
    }

    const patternNode = frame.patternNodeId == null ? null : pattern.nodes[frame.patternNodeId];
    if (isProduct(frame.value)) {
      const isAny = patternNode == null || patternNode.kind === NODE_KIND.ANY;
      const isOpenProduct = patternNode?.kind === NODE_KIND.OPEN_PRODUCT;
      const isClosedProduct = patternNode?.kind === NODE_KIND.CLOSED_PRODUCT;
      if (!isAny && !isOpenProduct && !isClosedProduct) {
        throw new Error(`Cannot encode product value through input pattern node ${frame.patternNodeId}`);
      }

      const fields = isAny
        ? Object.keys(frame.value.product)
            .sort()
            .map((label) => ({ label, patternNodeId: frame.patternNodeId }))
        : isOpenProduct
        ? Object.keys(frame.value.product)
            .sort()
            .map((label) => {
              const edge = patternNode.edges.find((e) => e.label === label);
              return { label, patternNodeId: edge ? edge.target : null };
            })
        : patternNode.edges.map((edge) => ({ label: edge.label, patternNodeId: edge.target }));
      const fieldLabels = new Set(fields.map(({ label }) => label));
      if (isClosedProduct) {
        for (const label of Object.keys(frame.value.product)) {
          if (!fieldLabels.has(label)) {
            throw new Error(`Product field '${label}' is not present in input pattern node ${frame.patternNodeId}`);
          }
        }
      }
      if (isOpenProduct) {
        for (const edge of patternNode.edges) {
          if (!Object.hasOwn(frame.value.product, edge.label)) {
            throw new Error(`Product field '${edge.label}' is required by input pattern node ${frame.patternNodeId}`);
          }
        }
      } else {
        for (const { label } of fields) {
          if (!Object.hasOwn(frame.value.product, label)) {
            throw new Error(`Product field '${label}' is required by input pattern node ${frame.patternNodeId}`);
          }
        }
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
          assign(ptr) {
            childPtrs[i] = ptr;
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

      const edge = isAny ? null : patternNode.edges.find((candidate) => candidate.label === frame.value.tag);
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

async function instantiateWasmArtifact(wasmBuffer) {
  const module = wasmBuffer instanceof WebAssembly.Module ? wasmBuffer : await WebAssembly.compile(wasmBuffer);
  const metadata = metadataFromModule(module);
  const plan = readPolymorphicWasmPlan(module);
  const instance = await WebAssembly.instantiate(module);
  const exports = instance.exports;
  const tags = createTagRegistry(metadata.tags);
  const inputPattern = propertyListToPattern(metadata.inputPattern);
  const outputPattern = propertyListToPattern(metadata.outputPattern);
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
    const arenaValues = new Map();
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
    const output = readArenaValue(exports, wasmPtr(result[0]), outputPattern, 0, metadata.outputPattern, arenaValues, tags);
    const t4 = process.hrtime.bigint();
    const outWire = encodeToWire(output, output.pattern);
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
    const start = process.hrtime.bigint();
    const state = adaptPolymorphicInput(plan, inputBuffer, { trusted: Boolean(options?.trusted) });
    const adapted = process.hrtime.bigint();
    const result = executeCarrier(state.wire, options);
    const executed = process.hrtime.bigint();
    const wire = restorePolymorphicOutput(plan, state, options.trace ? result.outputWire : result);
    if (!options.trace) return wire;
    const decodeNs = Number(adapted - start);
    const encodeNs = Number(process.hrtime.bigint() - executed);
    return {
      outputWire: wire,
      trace: {
        ...result.trace,
        decodeNs: result.trace.decodeNs + decodeNs,
        encodeNs: result.trace.encodeNs + encodeNs,
        totalNs: result.trace.totalNs + decodeNs + encodeNs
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
