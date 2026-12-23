#!/usr/bin/env node
import fs from "node:fs";
import { argv, stdin, exit, stdout } from "node:process";
import { Value, composePattern, withPattern, isProduct, isVariant, edgeSubpattern, isValue, setOwnField } from "./Value.mjs";
import {
  constrainWithPattern,
  projectionPattern,
  verify
} from "./run.mjs";
import { decodeWire, encodeToWire } from "./codecs/runtime/prefix-codec.mjs";
import { intersectPropertyListPatterns } from "./codecs/runtime/codec.mjs";
import {
  compileLibrary,
  compileObjectBuffer,
  decodeObject,
  loadLibrary
} from "./object.mjs";
import codes from "./codes.mjs";
import { isMainEntrypoint } from "./codecs/runtime/cli-entry.mjs";
import { isIntrinsic, unsupportedIntrinsic } from "./intrinsics.mjs";
import { objectToKIRP, retypeObjectRelationForBackend } from "./kir.mjs";

export const KVM_FORMAT = "k-vm";
export const KVM_VERSION = 1;

const KVM_SINGLETON_INPUT_KINDS = new Set(["closed-product", "closed-union", "type"]);
const PROPERTY_LIST_KINDS = new Set(["any", "open-product", "closed-product", "open-union", "closed-union"]);

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false;
    throw error;
  }
}

function kirFindCode(kir) {
  return (hash) => kir.codes?.[hash] || codes.find(hash);
}

function kirTypePatternKind(node, codesTable = {}) {
  const code = codesTable[node.code];
  if (code?.code === "product") return "closed-product";
  if (code?.code === "union") return "closed-union";
  throw new Error(`KIR type pattern ${node.code || "<missing>"} is missing a product/union code definition`);
}

function kirPatternToPropertyList(patternGraph, codesTable, rootId) {
  if (rootId == null) return null;
  const nodeById = new Map((patternGraph?.nodes || []).map((node) => [node.id, node]));
  const sortedEdges = (node) =>
    [...(node.edges || [])].sort((a, b) => a.label.localeCompare(b.label) || a.target - b.target);
  const ordered = [];
  const idToIndex = new Map();

  function visit(nodeId) {
    if (idToIndex.has(nodeId)) return;
    const node = nodeById.get(nodeId);
    if (!node) throw new Error(`KIR pattern graph references missing node ${nodeId}`);

    idToIndex.set(nodeId, ordered.length);
    ordered.push(node);
    for (const edge of sortedEdges(node)) visit(edge.target);
  }

  visit(rootId);

  return ordered.map((node) => {
    const kind = node.kind === "type" ? kirTypePatternKind(node, codesTable) : node.kind;
    if (!PROPERTY_LIST_KINDS.has(kind)) throw new Error(`Unsupported KIR pattern kind: ${node.kind}`);
    return [kind, sortedEdges(node).map((edge) => [edge.label, idToIndex.get(edge.target)])];
  });
}

function isKIRRelation(relDef) {
  return relDef?.patternGraph && relDef?.body;
}

function objectRelationToKIRRelation(relDef, name, options = {}) {
  const kir = objectToKIRP({
    format: "k-object",
    codes: options.codes || {},
    rels: { [name]: relDef },
    relAlias: {},
    compileStats: {},
    meta: {},
    main: name
  });
  const relation = kir.rels[name];
  const codesTable = { ...codesFromTypePatternGraph(relDef.typePatternGraph, relation), ...(options.codes || {}) };
  return { relation, codesTable };
}

function codesFromTypePatternGraph(typePatternGraph, kirRelation) {
  if (!typePatternGraph || typeof typePatternGraph.findCode !== "function") return {};
  const result = {};
  for (const node of kirRelation.patternGraph?.nodes || []) {
    if (node.kind !== "type" || !node.code || result[node.code]) continue;
    const code = typePatternGraph.findCode(node.code);
    if (code) result[node.code] = code;
  }
  return result;
}

class KVMBuilder {
  constructor(patternGraph, codesTable = {}) {
    this.patternGraph = patternGraph;
    this.codes = codesTable;
    this.patternCache = new Map();
    this.regCount = 0;
    this.instructions = [];
  }

  nextReg() {
    return `%v${this.regCount++}`;
  }

  emit(inst) {
    this.instructions.push(inst);
  }

  // Emits an instruction that writes a new register, which is returned.
  emitTo({ op, ...operands }) {
    const dest = this.nextReg();
    this.emit({ op, dest, ...operands });
    return dest;
  }

  // Applies a pattern guard when there is a pattern to check.
  emitGuard(src, pattern, exp) {
    return pattern ? this.emitTo({ op: "guard_pattern", src, pattern, exp }) : src;
  }

  compileBranch(exp) {
    const branch = new KVMBuilder(this.patternGraph, this.codes);
    branch.emit({ op: "return", src: compileKIRExp(exp, "%in", branch) });
    return branch.instructions;
  }

  getStaticPattern(exp, index) {
    if (!this.patternGraph || !exp.patterns) return null;
    return this.getPattern(exp.patterns[index]);
  }

  getPattern(patternId) {
    if (patternId == null) return null;
    if (!this.patternCache.has(patternId)) {
      this.patternCache.set(patternId, kirPatternToPropertyList(this.patternGraph, this.codes, patternId));
    }
    return this.patternCache.get(patternId);
  }
}

function compileKIRExp(exp, inputReg, builder) {
  switch (exp.op) {
    case "identity":
      return builder.emitTo({ op: "id", src: inputReg });
    case "empty": {
      builder.emit({ op: "fail" });
      return builder.nextReg();
    }
    case "filter":
      return builder.emitTo({ op: "guard_pattern", src: inputReg, pattern: builder.getStaticPattern(exp, 0), exp });
    case "code":
      return builder.emitTo({ op: "guard_code", src: inputReg, code: exp.code, exp });
    case "dot":
      return builder.emitTo({
        op: "project_field",
        src: inputReg,
        label: exp.label,
        pattern: builder.getStaticPattern(exp, 1),
        exp
      });
    case "div":
      return builder.emitTo({
        op: "project_variant",
        src: inputReg,
        tag: exp.tag,
        pattern: builder.getStaticPattern(exp, 1),
        exp
      });
    case "vid":
      return builder.emitTo({ op: "make_variant", tag: exp.tag, src: inputReg });
    case "ref":
      return isIntrinsic(exp.ref)
        ? builder.emitTo({
          op: "call_intrinsic",
          symbol: exp.ref,
          src: inputReg,
          pattern: builder.getStaticPattern(exp, 0),
          exp
        })
        : builder.emitTo({ op: "call", func: exp.ref, src: inputReg, exp });
    case "comp": {
      const guarded = builder.emitGuard(inputReg, builder.getStaticPattern(exp, 0), exp);
      return exp.items.reduce((reg, item) => compileKIRExp(item, reg, builder), guarded);
    }
    case "product":
      return builder.emitTo({
        op: "product",
        src: inputReg,
        branches: exp.fields.map(({ label, expr }) => ({ label, body: builder.compileBranch(expr) })),
        pattern: builder.getStaticPattern(exp, 1),
        exp
      });
    case "union":
      return builder.emitTo({
        op: "union",
        src: inputReg,
        branches: exp.items.map((item) => ({ body: builder.compileBranch(item) })),
        exp
      });
    default:
      throw new Error(`Unsupported KIR operation: ${exp.op}`);
  }
}

export function lowerKIRRelationToKVM(kirRel, name, options = {}) {
  const builder = new KVMBuilder(kirRel.patternGraph, options.codes || {});
  const inputPattern = builder.getPattern(kirRel.inputPattern);
  const input = builder.emitGuard("%in", inputPattern, kirRel.body);
  const output = compileKIRExp(kirRel.body, input, builder);
  const outputPattern = builder.getPattern(kirRel.outputPattern);
  builder.emit({ op: "return", src: builder.emitGuard(output, outputPattern, kirRel.body) });

  return {
    name,
    inputPattern,
    outputPattern,
    isConverged: kirRel.typeDerivation?.status === "converged",
    body: builder.instructions
  };
}

export function lowerKIRToKVM(kir) {
  if (kir?.format !== "k-ir" || kir.layer !== "KIR-P") {
    throw new Error("kVM lowering requires a KIR-P object");
  }
  return Object.fromEntries(
    Object.entries(kir.rels || {}).map(([name, relDef]) => [
      name,
      lowerKIRRelationToKVM(relDef, name, { codes: kir.codes || {} })
    ])
  );
}

export function lowerToKVM(relDef, name, options = {}) {
  if (isKIRRelation(relDef)) {
    return lowerKIRRelationToKVM(relDef, name, options);
  }
  const { relation, codesTable } = objectRelationToKIRRelation(relDef, name, options);
  return lowerKIRRelationToKVM(relation, name, { ...options, codes: codesTable });
}

export function isSingletonKVMInputPattern(pattern) {
  return Array.isArray(pattern)
    && pattern.length > 0
    && pattern.every((node) => Array.isArray(node) && KVM_SINGLETON_INPUT_KINDS.has(node[0]));
}

function assertSingletonKVMInputPattern(pattern) {
  if (!isSingletonKVMInputPattern(pattern)) {
    throw new Error(
      ".kvm emission requires a singleton input pattern; use a closed product/union pattern or a type/code input pattern"
    );
  }
}

function kvmArtifact(object, kir, entry, { layer, relation = entry, isPolymorphic, missing }) {
  const functions = lowerKIRToKVM(kir);
  const entryFunc = functions[entry];
  if (!entryFunc) throw new Error(`${missing} entry relation '${entry}' was not produced`);

  return {
    format: KVM_FORMAT,
    version: KVM_VERSION,
    layer,
    ...(isPolymorphic ? { isPolymorphic } : {}),
    sourceFormat: object.format,
    relation,
    entry,
    inputPattern: entryFunc.inputPattern,
    outputPattern: entryFunc.outputPattern,
    isConverged: entryFunc.isConverged,
    functions,
    ...(isPolymorphic ? { codes: kir.codes || {} } : {}),
    kir
  };
}

export function objectToKVMArtifact(object, relationName, inputPattern, options = {}) {
  if (!inputPattern) {
    const kir = objectToKIRP(object);
    return kvmArtifact(object, kir, relationName || kir.main || object.main, {
      layer: "KVM-P",
      isPolymorphic: true,
      missing: "kVM"
    });
  }

  assertSingletonKVMInputPattern(inputPattern);
  const { relation, kir, entryName } = retypeObjectRelationForBackend(
    object,
    relationName || object.main,
    inputPattern,
    options
  );
  return kvmArtifact(object, kir, entryName, { layer: "KVM", relation, missing: "Retyped kVM" });
}

function labelsNotIn(edges, others) {
  const known = new Set(others.map(([label]) => label));
  return edges.map(([label]) => label).filter((label) => !known.has(label));
}

export function checkEnvelopeCompatibility(targetPattern, inputPattern) {
  if (!targetPattern || targetPattern.length === 0) return inputPattern;
  if (!inputPattern || inputPattern.length === 0) return targetPattern;

  const [targetKind, targetEdges] = targetPattern[0];
  const [inputKind, inputEdges] = inputPattern[0];

  if (targetKind === "any") return inputPattern;

  const shape = /^(?:open|closed)-(product|union)$/.exec(targetKind)?.[1];
  if (shape && !inputKind.endsWith(`-${shape}`)) {
    throw new TypeError(`Type Error: expected ${shape} envelope, got ${inputKind}`);
  }
  if (shape === "product") {
    const missing = labelsNotIn(targetEdges, inputEdges);
    if (missing.length > 0) {
      throw new TypeError(`Type Error: input product missing required fields: ${missing.join(", ")}`);
    }
    if (targetKind === "closed-product" && inputKind === "closed-product" && inputEdges.length !== targetEdges.length) {
      throw new TypeError(`Type Error: closed product field mismatch`);
    }
    return inputPattern;
  }
  if (shape === "union") {
    const unhandled = labelsNotIn(inputEdges, targetEdges);
    if (unhandled.length > 0) {
      throw new TypeError(`Type Error: unhandled variant tags: ${unhandled.join(", ")}`);
    }
    return inputPattern;
  }

  try {
    return intersectPropertyListPatterns(targetPattern, inputPattern);
  } catch (err) {
    throw new TypeError(`Type Error: input envelope does not match function's input pattern: ${err.message}`);
  }
}

export function specializeKVM(artifactOrFunc, inputEnvelope, options = {}) {
  let inputPattern = inputEnvelope;
  if (inputEnvelope && isValue(inputEnvelope)) {
    inputPattern = inputEnvelope.pattern;
  }
  if (inputPattern && !Array.isArray(inputPattern) && typeof inputPattern.toPropertyList === "function") {
    inputPattern = inputPattern.toPropertyList();
  }
  if (!Array.isArray(inputPattern) || inputPattern.length === 0) {
    throw new Error("specializeKVM requires a valid input envelope pattern property list");
  }

  const isArtifact = artifactOrFunc && typeof artifactOrFunc === "object" && artifactOrFunc.format === KVM_FORMAT;
  const targetFunc = isArtifact ? artifactOrFunc.functions[artifactOrFunc.entry] : artifactOrFunc;
  if (!targetFunc || !Array.isArray(targetFunc.body)) {
    throw new Error("specializeKVM requires a valid kVM function or artifact");
  }

  // 1. Boundary Type Check & Pattern Intersection
  const specializedInputPattern = checkEnvelopeCompatibility(targetFunc.inputPattern, inputPattern);

  function specializeInstructionList(instructions, initialEnv) {
    const regPatterns = new Map(initialEnv);
    const specialized = [];

    for (const inst of instructions) {
      const srcPattern = regPatterns.get(inst.src);
      const specializeBranch = (branch) =>
        specializeInstructionList(branch.body, new Map(regPatterns).set("%in", srcPattern));
      let result = { ...inst };
      let destPattern = null;

      switch (inst.op) {
        case "id":
        case "guard_code":
          destPattern = srcPattern;
          break;
        case "project_field":
        case "project_variant":
          destPattern = edgeSubpattern(srcPattern, inst.op === "project_field" ? inst.label : inst.tag);
          result.pattern = destPattern || inst.pattern;
          break;
        case "make_variant":
          if (srcPattern) destPattern = composePattern("closed-union", [[inst.tag, srcPattern]]);
          break;
        case "guard_pattern":
          if (!srcPattern || !inst.pattern) break;
          try {
            destPattern = checkEnvelopeCompatibility(inst.pattern, srcPattern);
            if (JSON.stringify(destPattern) === JSON.stringify(srcPattern)) {
              // Redundant guard: pattern is already satisfied
              result = { op: "id", dest: inst.dest, src: inst.src };
            } else {
              result.pattern = destPattern;
            }
          } catch {
            // Disjoint guard: can never succeed
            result = { op: "fail", dest: inst.dest };
          }
          break;
        case "product": {
          const fields = inst.branches.map((branch) => ({ label: branch.label, ...specializeBranch(branch) }));
          if (fields.every(({ returnPattern }) => returnPattern)) {
            fields.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
            destPattern = composePattern(
              "closed-product",
              fields.map(({ label, returnPattern }) => [label, returnPattern])
            );
          }
          result.branches = fields.map(({ label, body }) => ({ label, body }));
          result.pattern = destPattern || inst.pattern;
          break;
        }
        case "union": {
          result.branches = [];
          for (const branch of inst.branches) {
            // Dead branch check: if branch begins with project_variant for tag not in srcPattern
            const first = branch.body?.[0];
            if (
              first?.op === "project_variant" &&
              srcPattern?.[0]?.[0]?.endsWith("union") &&
              !edgeSubpattern(srcPattern, first.tag)
            ) {
              continue;
            }

            const { body, returnPattern } = specializeBranch(branch);
            if (body[0]?.op === "fail") continue;
            result.branches.push({ label: branch.label, body });
            destPattern ||= returnPattern;
          }
          break;
        }
        case "return":
          return { body: [...specialized, result], returnPattern: srcPattern };
      }

      if (destPattern) regPatterns.set(inst.dest, destPattern);
      specialized.push(result);
    }
    return { body: specialized, returnPattern: regPatterns.get("%out") };
  }

  const { body: specializedBody, returnPattern } = specializeInstructionList(
    targetFunc.body,
    new Map([["%in", specializedInputPattern]])
  );

  const derivedOutputPattern = returnPattern || targetFunc.outputPattern;

  const specializedFunc = {
    name: `${targetFunc.name}__spec`,
    inputPattern: specializedInputPattern,
    outputPattern: derivedOutputPattern,
    isConverged: true,
    isSpecialized: true,
    body: specializedBody
  };

  if (isArtifact) {
    return {
      ...artifactOrFunc,
      layer: "KVM-M",
      isPolymorphic: false,
      isSpecialized: true,
      inputPattern: specializedInputPattern,
      outputPattern: derivedOutputPattern,
      functions: {
        ...artifactOrFunc.functions,
        [specializedFunc.name]: specializedFunc
      },
      entry: specializedFunc.name
    };
  }

  return specializedFunc;
}

const TAIL_CALL = Symbol("TAIL_CALL");

function tailValueAfter(insts, startIndex, valueReg) {
  let current = valueReg;
  for (let i = startIndex; i < insts.length; i++) {
    const inst = insts[i];
    if (inst.op === "guard_pattern" || inst.op === "guard_code" || inst.op === "id") {
      if (inst.src !== current) return false;
      current = inst.dest;
      continue;
    }
    if (inst.op === "return" && inst.src === current) {
      return true;
    }
    return false;
  }
  return false;
}

// Returns the value of a block, undefined when it fails, or a TAIL_CALL to be made by the caller.
function executeBlock(instructions, inputVal, context, isTail = false) {
  const registers = new Map();
  registers.set("%in", inputVal);

  for (let i = 0; i < instructions.length; i++) {
    const inst = instructions[i];
    const val = registers.get(inst.src);
    if (inst.op === "return") return val;
    const resultIsTail =
      isTail && (inst.op === "call" || inst.op === "union") && tailValueAfter(instructions, i + 1, inst.dest);
    const result = executeInstruction(inst, val, context, resultIsTail);
    if (result === undefined || result[TAIL_CALL]) return result;
    registers.set(inst.dest, result);
  }
  return undefined;
}

// Returns the value for the destination register; undefined when the instruction fails.
function executeInstruction(inst, val, context, isTail) {
  const options = context.options || {};
  switch (inst.op) {
    case "id":
      return val;
    case "fail":
      return undefined;
    case "guard_pattern":
      if (options.envelopeFree) return val;
      try {
        return constrainWithPattern(val, inst.pattern, inst.exp);
      } catch (err) {
        if (err instanceof TypeError) {
          throw err;
        }
        return undefined;
      }
    case "guard_code":
      return options.envelopeFree || verify(context.findCode, inst.code, val) ? val : undefined;
    case "project_field": {
      if (!isProduct(val) || !Object.hasOwn(val.product, inst.label)) return undefined;
      const fieldVal = val.product[inst.label];
      if (options.envelopeFree || fieldVal === undefined) return fieldVal;
      return withPattern(fieldVal, projectionPattern(inst.pattern, val.pattern, inst.label, inst.exp));
    }
    case "project_variant":
      if (!isVariant(val) || val.tag !== inst.tag) return undefined;
      if (options.envelopeFree) return val.value;
      return withPattern(val.value, projectionPattern(inst.pattern, val.pattern, inst.tag, inst.exp));
    case "make_variant":
      return Value.variant(
        inst.tag,
        val,
        options.envelopeFree ? null : composePattern("open-union", [[inst.tag, val.pattern]])
      );
    case "call": {
      const relDef = context.rels[inst.func];
      if (!relDef) {
        throw new Error(`Unknown ref: '${inst.func}'`);
      }
      if (options.requireConverged && relDef.typeDerivation?.status !== "converged") {
        throw new Error(`Cannot run '${inst.func}' without envelopes: type derivation is not converged`);
      }
      if (options.trace) {
        console.log(`[Trace] Calling ${inst.func} with:`, val ? val.toString() : "null");
      }
      if (!relDef._kvmFunc) {
        relDef._kvmFunc = lowerToKVM(relDef, inst.func, { codes: context.codes || {} });
      }
      if (!options.trace && isTail) {
        return { [TAIL_CALL]: true, func: relDef._kvmFunc, val };
      }
      const res = executeKVM(relDef._kvmFunc, val, context);
      if (options.trace) {
        console.log(`[Trace] Returned from ${inst.func} ->:`, res ? res.toString() : "fail");
      }
      return res;
    }
    case "call_intrinsic":
      throw unsupportedIntrinsic("kVM interpreter", inst.symbol);
    case "product": {
      const result = {};
      const patternEntries = [];
      for (const branch of inst.branches) {
        const branchRes = executeBlock(branch.body, val, context, false);
        if (branchRes === undefined) return undefined;
        setOwnField(result, branch.label, branchRes);
        if (!options.envelopeFree) {
          patternEntries.push([branch.label, branchRes.pattern]);
        }
      }
      if (options.envelopeFree) return Value.product(result);
      return Value.product(result, inst.pattern || composePattern("closed-product", patternEntries));
    }
    case "union": {
      const last = inst.branches.length - 1;
      for (let i = 0; i <= last; i++) {
        const branchRes = executeBlock(inst.branches[i].body, val, context, isTail && i === last);
        if (branchRes !== undefined) return branchRes;
      }
      return undefined;
    }
    default:
      throw new Error(`Unknown instruction op: ${inst.op}`);
  }
}

export function executeKVM(kvmFunc, inputVal, context) {
  const options = context.options || {};
  let currentFunc = kvmFunc;
  let currentVal = inputVal;

  while (true) {
    if (context.profile) {
      const funcName = currentFunc.name || "anon";
      const name = context.hashToName?.get(funcName) ?? funcName;
      context.profile[name] = (context.profile[name] || 0) + 1;
    }
    if (options.requireConverged && !currentFunc.isConverged) {
      throw new Error(`Cannot run '${currentFunc.name}' without envelopes: type derivation is not converged`);
    }

    const result = executeBlock(currentFunc.body, currentVal, context, true);
    if (result === undefined) return undefined;
    if (result && result[TAIL_CALL]) {
      currentFunc = result.func;
      currentVal = result.val;
      continue;
    }

    if (options.envelopeFree && currentFunc.isConverged) {
      return withPattern(result, currentFunc.outputPattern);
    }
    return result;
  }
}

export default {
  KVM_FORMAT,
  KVM_VERSION,
  lowerToKVM,
  lowerKIRRelationToKVM,
  lowerKIRToKVM,
  executeKVM,
  isSingletonKVMInputPattern,
  objectToKVMArtifact,
  specializeKVM
};

function helpText() {
  const prog = argv[1] || "kvm.mjs";
  return [
    "Execute a k expression or file via the kVM bytecode interpreter",
    "over a binary pattern+value wire stream.",
    "",
    `Usage: ${prog} [options]`,
    "       ( source-snippet | input-file ) [ input-wire-file ]",
    "",
    "Arguments:",
    "  source-snippet   Inline k source snippet.",
    "  input-file       Source .k, .ko, or .klib file.",
    "  input-wire-file  Optional binary wire input (default: stdin).",
    "",
    "Options:",
    "  --lib file       Load one .klib or .k library before compiling.",
    "  --use spec       Use library alias in scope (repeatable).",
    "                   spec is 'name' or 'libname:localname'.",
    "  --envelope-free  Run the interpreter in envelope-free mode.",
    "  --trusted        Trust incoming k-wire payload bits (still verifies header).",
    "  -h, --help       Show this help.",
    "",
    "Examples:",
    `  echo '[a,b,c]' | k-parse | ${prog} '.1' | k-print`,
    `  echo '{"x":1,"y":2}' | k-json --parse | \\`,
    `    ${prog} --lib Examples/poly.k --use concat \\`,
    `      's={()xs,()ys}concat; s' | k-json --print`
  ].join("\n");
}

function usage(stream = console.error) {
  stream(helpText());
}

async function main() {
  const args = argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    usage(console.log);
    return exit(0);
  }

  let envelopeFree = false;
  let trusted = false;
  const libraries = [];
  const useSpecs = [];

  // Parse options
  while (args.length > 0) {
    if (args[0] === "--envelope-free") {
      envelopeFree = true;
      args.shift();
    } else if (args[0] === "--trusted") {
      trusted = true;
      args.shift();
    } else if (args[0] === "--lib") {
      args.shift();
      const libPath = args.shift();
      if (!libPath) throw new Error("--lib requires a file argument");
      if (libraries.length > 0) {
        throw new Error("--lib may be specified at most once");
      }
      if (libPath.endsWith(".k")) {
        const raw = fs.readFileSync(libPath, "utf8");
        libraries.push(
          loadLibrary(compileLibrary(raw, { source: libPath }))
        );
      } else {
        const libBuffer = fs.readFileSync(libPath);
        libraries.push(loadLibrary(decodeObject(libBuffer)));
      }
    } else if (args[0] === "--use") {
      args.shift();
      const spec = args.shift();
      if (!spec) throw new Error("--use requires a spec argument");
      useSpecs.push(spec);
    } else if (args[0].startsWith("--")) {
      throw new Error(`Unknown option: ${args[0]}`);
    } else {
      break;
    }
  }

  const programInput = (function (arg) {
    if (arg == null) {
      throw new Error("Missing script argument");
    }
    if (arg === "-k") {
      throw new Error("-k is no longer supported; pass the source/object file path directly");
    }
    if (isFile(arg)) {
      const buffer = fs.readFileSync(arg);
      try {
        const object = decodeObject(buffer);
        if (object.main == null) {
          throw new Error("Cannot run a .klib library without a main relation; load it with --lib.");
        }
        return { kind: "object", object };
      } catch (error) {
        if (error.message === "Cannot run a .klib library without a main relation; load it with --lib.") {
          throw error;
        }
        const raw = buffer.toString("utf8");
        return {
          kind: "source",
          source: raw
        };
      }
    }
    return { kind: "source", source: arg };
  })(args.shift());

  const inputStream = (function (arg) {
    if (arg == null) {
      return stdin;
    }
    return fs.createReadStream(arg);
  })(args.shift());

  if (args.length > 0) {
    throw new Error(`Unexpected argument: ${args[0]}`);
  }

  const object = programInput.kind === "object"
    ? programInput.object
    : decodeObject(compileObjectBuffer(programInput.source, { libraries, useSpecs }));
  const kir = objectToKIRP(object);
  const mainRelName = kir.main;
  const mainRel = kir.rels[mainRelName];
  if (!mainRel) {
    throw new Error(`No main relation (${mainRelName}) defined in script`);
  }

  const kvmFunc = lowerKIRRelationToKVM(mainRel, mainRelName, { codes: kir.codes });

  const buffer = [];
  inputStream.on("data", (data) => buffer.push(Buffer.isBuffer(data) ? data : Buffer.from(data)));
  inputStream.on("end", () => {
    try {
      const inputBuffer = Buffer.concat(buffer);
      const { value } = decodeWire(inputBuffer, { trusted });
      const context = {
        rels: kir.rels,
        codes: kir.codes,
        findCode: kirFindCode(kir),
        options: {
          envelopeFree
        }
      };
      const result = executeKVM(kvmFunc, value, context);
      if (result === undefined) {
        throw new Error("kVM expression evaluated to undefined");
      }
      stdout.write(encodeToWire(result, result.pattern));
    } catch (error) {
      console.error(error.stack || error.message || String(error));
      exit(1);
    }
  });
}

if (isMainEntrypoint(import.meta.url, argv[1])) {
  main().catch((error) => {
    console.error(error.stack || error.message || String(error));
    usage();
    exit(1);
  });
}
