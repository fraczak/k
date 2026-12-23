import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  annotate,
  decodeWire,
  encodeToWire,
  isProduct,
  isVariant,
  lowerToKVM,
  NODE_KIND,
  propertyListToPattern,
  relationPatternPropertyList,
  Value,
  specializeKVM,
  specializeObjectRelations
} from "@fraczak/k/backend-api.mjs";
import { isClosedPlist } from "@fraczak/k/codecs/runtime/pattern-json.mjs";
import { makeWireValidator } from "@fraczak/k/codecs/runtime/prefix-codec.mjs";
import { intersectPropertyListPatterns } from "@fraczak/k/codecs/runtime/codec.mjs";
import { adaptPolymorphicInput, restorePolymorphicOutput } from "@fraczak/k/codecs/runtime/polymorphic-wire.mjs";
import { cloneSubpattern, withPattern } from "@fraczak/k/Value.mjs";
import { lowerToWasm, getTagEntries, resetTagIds } from "./kvm2wasm.mjs";
import { assembleWat } from "./assemble.mjs";
import { appendCustomSection } from "./custom-section.mjs";
import { compilePolymorphicKVM } from "../../polymorphic-kvm.mjs";
import { linkPolymorphicWasm, readPolymorphicWasmPlan } from "./polymorphic.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const runtimeWat = fs.readFileSync(path.join(__dirname, "../runtime.wat"), "utf8");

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

// A copy of `insts` that calls functions by the names they have in the module.
function renameCalls(insts, nameMap) {
  return insts.map((inst) => ({
    ...inst,
    ...(inst.op === "call" && { func: nameMap.get(inst.func) || cleanName(inst.func) }),
    ...(inst.branches && {
      branches: inst.branches.map(({ label, body }) => ({ label, body: renameCalls(body, nameMap) }))
    })
  }));
}

function collectCalls(insts, reached) {
  for (const inst of insts) {
    if (inst.op === "call") reached.add(inst.func);
    for (const branch of inst.branches || []) collectCalls(branch.body, reached);
  }
}

// Compiles `entry` and all it calls, in order of first use. `load` gives the kVM function of a name.
function compileFunctions(entry, nameMap, load, options) {
  const reached = new Set([entry]);
  const wats = [];
  for (const name of reached) {
    const kvmFunc = load(name);
    collectCalls(kvmFunc.body, reached);
    const cleanFunc = { ...kvmFunc, name: nameMap.get(name), body: renameCalls(kvmFunc.body, nameMap) };
    wats.push(lowerToWasm(cleanFunc, cleanFunc.name, options));
  }
  return { wat: wats.join("\n\n"), relationNames: [...reached], entryName: nameMap.get(entry) };
}

function compileModule(mainRelName, defs) {
  let entryBody;
  const compiled = compileFunctions(mainRelName, cleanFunctionNameMap(Object.keys(defs.rels)), (name) => {
    const relDef = defs.rels[name];
    if (!relDef) {
      throw new Error(`Relation ${name} not found`);
    }
    const kvmFunc = lowerToKVM(relDef, name);
    if (name === mainRelName) entryBody = kvmFunc.body;
    return { ...kvmFunc, typePatternGraph: relDef.typePatternGraph };
  });
  return { ...compiled, entryBody };
}

function compileKVMModule(mainRelName, kvmProgram) {
  const nameMap = cleanFunctionNameMap(Object.keys(kvmProgram));
  const cleanKVMProgram = Object.fromEntries(
    Object.entries(kvmProgram).map(([name, kvmFunc]) => [nameMap.get(name), kvmFunc])
  );
  return compileFunctions(mainRelName, nameMap, (name) => {
    const kvmFunc = kvmProgram[name];
    if (!Array.isArray(kvmFunc?.body)) {
      throw new Error(`kVM function ${name} not found`);
    }
    return kvmFunc;
  }, { kvmProgram: cleanKVMProgram });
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

function sameClosedPattern(inputPattern, outputPattern) {
  return isClosedPlist(inputPattern) &&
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
  const input = isClosedPlist(inputPattern) ? "monomorphic" : "polymorphic";
  const output = isClosedPlist(outputPattern) ? "monomorphic" : "polymorphic";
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

async function assembleArtifact(moduleWat, { entry, relation, body, inputPattern, outputPattern, status, typingMode }) {
  const fullWat = runtimeWat.trim().slice(0, -1) + "\n" + moduleWat + "\n)";
  const metadata = {
    format: ARTIFACT_FORMAT,
    version: ARTIFACT_VERSION,
    abi: "arena-v1",
    entry,
    relation,
    inputPattern,
    outputPattern,
    ...(isWireIdentity(body, inputPattern, outputPattern) && { wireIdentity: true }),
    typing: classifyTyping(inputPattern, outputPattern, status, typingMode),
    tags: getTagEntries()
  };
  const wasm = await assembleWat("k_wasm.wat", fullWat, { debugNames: true });
  return appendCustomSection(wasm, METADATA_SECTION, JSON.stringify(metadata));
}

async function compileWasmArtifactFromDefs(defs, mainRelName, typingMode) {
  resetTagIds();
  const mainRel = defs.rels[mainRelName];
  if (!mainRel) {
    throw new Error(`No main relation (${mainRelName}) defined in script`);
  }

  const { wat, relationNames, entryName, entryBody } = compileModule(mainRelName, defs);
  assertRelationsConverged(defs, relationNames);
  return assembleArtifact(wat, {
    entry: entryName,
    body: entryBody,
    inputPattern: relationPatternPropertyList(mainRel, 0),
    outputPattern: relationPatternPropertyList(mainRel, 1),
    status: relTypeStatus(defs, mainRelName),
    typingMode
  });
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
  const { program: kvmProgram, entry, relation, typingMode } = normalizeKVMInput(kvmInput, options);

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

  const { wat, entryName } = compileKVMModule(entry, kvmProgram);
  return assembleArtifact(wat, {
    entry: entryName,
    relation,
    body: mainFunc.body,
    inputPattern: mainFunc.inputPattern,
    outputPattern: mainFunc.outputPattern,
    status: mainFunc.isConverged ? "converged" : "unknown",
    typingMode
  });
}

export async function compilePolymorphicKVMWasm(object, relation) {
  const { kvm, plan } = compilePolymorphicKVM(object, relation);
  return linkPolymorphicWasm(await compileWasmArtifactFromKVM(kvm), plan);
}

// Compiles a relation of `object`, specialized for `inputPattern` when that is given and the relation is polymorphic.
function compileForInput(object, mainRelName, inputPattern) {
  if (inputPattern) {
    const mainRel = object.rels[mainRelName];
    if (!mainRel) {
      throw new Error(`No main relation (${mainRelName}) defined in object`);
    }
    if (![0, 1].every((index) => isClosedPlist(relationPatternPropertyList(mainRel, index)))) {
      const specialized = specializeObjectRelations(object, mainRelName, inputPattern);
      return compileWasmArtifactFromDefs(specialized, mainRelName, "specialized");
    }
  }
  return compileWasmArtifactFromDefs(object, mainRelName, "generic");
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
  return compileForInput(object, entry || object.main || "__main__", inputEnvelopePattern);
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
  const { rels, relAlias, compileStats } = annotate(source, {
    libraries,
    useSpecs: use.length > 0 ? use : exports,
    ...(sourceName ? { source: sourceName } : {})
  });
  return compileForInput(
    { format: "k-object", main: "__main__", rels, relAlias, compileStats },
    "__main__",
    inputEnvelopePattern
  );
}

export function createTagRegistry(entries) {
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
      const { product } = frame.value;
      const isAny = patternNode == null || patternNode.kind === NODE_KIND.ANY;
      const isClosedProduct = patternNode?.kind === NODE_KIND.CLOSED_PRODUCT;
      if (!isAny && !isClosedProduct && patternNode.kind !== NODE_KIND.OPEN_PRODUCT) {
        throw new Error(`Cannot encode product value through input pattern node ${frame.patternNodeId}`);
      }

      const edges = isAny ? [] : patternNode.edges;
      if (isClosedProduct) {
        const labels = new Set(edges.map(({ label }) => label));
        for (const label of Object.keys(product)) {
          if (!labels.has(label)) {
            throw new Error(`Product field '${label}' is not present in input pattern node ${frame.patternNodeId}`);
          }
        }
      }
      for (const { label } of edges) {
        if (!Object.hasOwn(product, label)) {
          throw new Error(`Product field '${label}' is required by input pattern node ${frame.patternNodeId}`);
        }
      }
      const fields = isClosedProduct
        ? edges.map(({ label, target }) => ({ label, patternNodeId: target }))
        : Object.keys(product).sort().map((label) => ({
            label,
            patternNodeId: isAny ? frame.patternNodeId : edges.find((edge) => edge.label === label)?.target ?? null
          }));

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
          value: product[field.label],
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
      const isClosedUnion = patternNode?.kind === NODE_KIND.CLOSED_UNION;
      if (!isAny && !isClosedUnion && patternNode.kind !== NODE_KIND.OPEN_UNION) {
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

const WIRE_PHASES = ["decodeNs", "flatInNs", "evalNs", "flatOutNs", "encodeNs"];
const VALUE_PHASES = ["validateNs", "flatInNs", "evalNs", "flatOutNs"];

// The nanoseconds of each of the `phases` between successive `times`, and of all together.
function traceOf(phases, times) {
  const trace = {};
  phases.forEach((phase, i) => {
    trace[phase] = Number(times[i + 1] - times[i]);
  });
  trace.totalNs = Number(times.at(-1) - times[0]);
  return trace;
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
  const now = () => process.hrtime.bigint();

  function checkInputEnvelope(valuePattern) {
    if (!isClosedPlist(metadata.inputPattern)) {
      intersectInputEnvelope(metadata.inputPattern, valuePattern);
    }
  }

  // Runs the entry on a value; undefined when the relation fails. `times` gets the end of each phase.
  function runInArena(value, times) {
    const mark = exports.arena_mark ? exports.arena_mark() : 0;
    const arenaValues = new Map();
    let result;
    try {
      const ptrIn = writeValueToArena(exports, value, inputPattern, 0, arenaValues, tags, metadata.inputPattern);
      times.push(now());
      result = exports[metadata.entry](ptrIn);
    } catch (error) {
      checkWasmOom(exports);
      throw error;
    }
    let output;
    if (result[1] === 1) {
      times.push(now());
      output = readArenaValue(exports, wasmPtr(result[0]), outputPattern, 0, metadata.outputPattern, arenaValues, tags);
      times.push(now());
    }
    if (exports.arena_reset) exports.arena_reset(mark);
    return output;
  }

  function executeCarrier(inputBuffer, options = {}) {
    const trusted = Boolean(options?.trusted);
    const times = [now()];
    if (validateIdentityWire?.(inputBuffer, { trusted })) {
      const validated = now();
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
      // The value never enters the arena.
      times.push(validated, validated, validated, validated, now());
      return { outputWire, trace: traceOf(WIRE_PHASES, times) };
    }

    const { pattern: valuePattern, value } = decodeWire(inputBuffer, { trusted });
    checkInputEnvelope(valuePattern);
    times.push(now());
    const output = runInArena(value, times);
    if (output === undefined) throw new KVMWasmRelationFailure();
    const outputWire = encodeToWire(output, output.pattern);
    times.push(now());
    return options.trace ? { outputWire, trace: traceOf(WIRE_PHASES, times) } : outputWire;
  }

  function execute(inputBuffer, options = {}) {
    if (!plan) return executeCarrier(inputBuffer, options);
    const start = now();
    const state = adaptPolymorphicInput(plan, inputBuffer, { trusted: Boolean(options?.trusted) });
    const adapted = now();
    const result = executeCarrier(state.wire, options);
    const executed = now();
    const wire = restorePolymorphicOutput(plan, state, options.trace ? result.outputWire : result);
    if (!options.trace) return wire;
    const decodeNs = Number(adapted - start);
    const encodeNs = Number(now() - executed);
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
    const times = [now()];
    if (inputValue?.pattern) checkInputEnvelope(inputValue.pattern);
    times.push(now());
    const output = runInArena(inputValue, times);
    if (output === undefined || !options.trace) return output;
    return { output, trace: traceOf(VALUE_PHASES, times) };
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
