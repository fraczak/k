#!/usr/bin/env node
import fs from "node:fs";
import { argv, stdin, exit, stdout } from "node:process";
import { Value, composePattern, withPattern, isProduct, isVariant, edgeSubpattern, isValue, setOwnField } from "./Value.mjs";
import {
  boundOutputPattern,
  constrainWithPattern,
  projectionPattern,
  verify
} from "./run.mjs";
import { decodeWire, encodeToWire } from "./codecs/runtime/prefix-codec.mjs";
import { intersectPropertyListPatterns, withEffectiveProducts } from "./codecs/runtime/codec.mjs";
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
const KIR_PATTERN_KIND_TO_PROPERTY_LIST_KIND = Object.freeze({
  any: "any",
  "open-product": "open-product",
  "closed-product": "closed-product",
  "open-union": "open-union",
  "closed-union": "closed-union"
});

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

function kirPatternToPropertyList(patternGraph, codesTable, rootId, outputId = null) {
  if (rootId == null) return null;
  const nodes = patternGraph?.nodes || [];
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const ordered = [];
  const idToIndex = new Map();

  function visit(nodeId) {
    if (idToIndex.has(nodeId)) return;
    const node = nodeById.get(nodeId);
    if (!node) throw new Error(`KIR pattern graph references missing node ${nodeId}`);

    idToIndex.set(nodeId, ordered.length + (outputId == null ? 0 : 1));
    ordered.push(node);
    for (const edge of [...(node.edges || [])].sort((a, b) => a.label.localeCompare(b.label) || a.target - b.target)) {
      visit(edge.target);
    }
  }

  visit(rootId);
  if (outputId != null) visit(outputId);

  const pattern = ordered.map((node) => {
    const kind = node.kind === "type"
      ? kirTypePatternKind(node, codesTable)
      : KIR_PATTERN_KIND_TO_PROPERTY_LIST_KIND[node.kind];
    if (!kind) throw new Error(`Unsupported KIR pattern kind: ${node.kind}`);
    const edges = [...(node.edges || [])]
      .sort((a, b) => a.label.localeCompare(b.label) || a.target - b.target)
      .map((edge) => [edge.label, idToIndex.get(edge.target)]);
    return [kind, edges];
  });
  if (outputId != null) {
    pattern.unshift(["closed-product", [["input", 1], ["output", idToIndex.get(outputId)]]]);
  }
  return pattern;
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
    case "identity": {
      const dest = builder.nextReg();
      builder.emit({ op: "id", dest, src: inputReg });
      return dest;
    }
    case "empty": {
      builder.emit({ op: "fail" });
      return builder.nextReg();
    }
    case "filter": {
      const dest = builder.nextReg();
      builder.emit({
        op: "guard_pattern",
        dest,
        src: inputReg,
        pattern: builder.getStaticPattern(exp, 0),
        exp
      });
      return dest;
    }
    case "code": {
      const dest = builder.nextReg();
      builder.emit({
        op: "guard_code",
        dest,
        src: inputReg,
        code: exp.code,
        exp
      });
      return dest;
    }
    case "dot": {
      const dest = builder.nextReg();
      builder.emit({
        op: "project_field",
        dest,
        src: inputReg,
        label: exp.label,
        pattern: builder.getStaticPattern(exp, 1),
        exp
      });
      return dest;
    }
    case "div": {
      const dest = builder.nextReg();
      builder.emit({
        op: "project_variant",
        dest,
        src: inputReg,
        tag: exp.tag,
        pattern: builder.getStaticPattern(exp, 1),
        exp
      });
      return dest;
    }
    case "vid": {
      const dest = builder.nextReg();
      builder.emit({
        op: "make_variant",
        dest,
        tag: exp.tag,
        src: inputReg
      });
      return dest;
    }
    case "ref": {
      const dest = builder.nextReg();
      if (isIntrinsic(exp.ref)) {
        builder.emit({
          op: "call_intrinsic",
          dest,
          symbol: exp.ref,
          src: inputReg,
          pattern: builder.getStaticPattern(exp, 0),
          exp
        });
      } else {
        builder.emit({
          op: "call",
          dest,
          func: exp.ref,
          src: inputReg,
          exp
        });
      }
      return dest;
    }
    case "comp": {
      let currentReg = inputReg;
      const compInputPattern = builder.getStaticPattern(exp, 0);
      if (compInputPattern) {
        const guarded = builder.nextReg();
        builder.emit({ op: "guard_pattern", dest: guarded, src: currentReg, pattern: compInputPattern, exp });
        currentReg = guarded;
      }
      for (const subExp of exp.items) {
        currentReg = compileKIRExp(subExp, currentReg, builder);
      }
      return currentReg;
    }
    case "product": {
      const dest = builder.nextReg();
      const branches = [];
      for (const { label, expr: fieldExp } of exp.fields) {
        const branchBuilder = new KVMBuilder(builder.patternGraph, builder.codes);
        const branchInput = "%in";
        const branchOutput = compileKIRExp(fieldExp, branchInput, branchBuilder);
        branchBuilder.emit({ op: "return", src: branchOutput });
        branches.push({
          label,
          body: branchBuilder.instructions
        });
      }
      builder.emit({
        op: "product",
        dest,
        src: inputReg,
        branches,
        pattern: builder.getStaticPattern(exp, 1),
        exp
      });
      return dest;
    }
    case "union": {
      const dest = builder.nextReg();
      const branches = [];
      for (const branchExp of exp.items) {
        const branchBuilder = new KVMBuilder(builder.patternGraph, builder.codes);
        const branchInput = "%in";
        const branchOutput = compileKIRExp(branchExp, branchInput, branchBuilder);
        branchBuilder.emit({ op: "return", src: branchOutput });
        branches.push({
          body: branchBuilder.instructions
        });
      }
      builder.emit({
        op: "union",
        dest,
        src: inputReg,
        branches,
        exp
      });
      return dest;
    }
    default:
      throw new Error(`Unsupported KIR operation: ${exp.op}`);
  }
}

export function lowerKIRRelationToKVM(kirRel, name, options = {}) {
  const builder = new KVMBuilder(kirRel.patternGraph, options.codes || {});
  const inputReg = "%in";

  let currentReg = inputReg;
  const inputPattern = builder.getPattern(kirRel.inputPattern);
  if (inputPattern) {
    const guarded = builder.nextReg();
    builder.emit({ op: "guard_pattern", dest: guarded, src: currentReg, pattern: inputPattern, exp: kirRel.body });
    currentReg = guarded;
  }

  const bodyOutput = compileKIRExp(kirRel.body, currentReg, builder);

  let finalReg = bodyOutput;
  const outputPattern = builder.getPattern(kirRel.outputPattern);
  if (outputPattern) {
    const guarded = builder.nextReg();
    builder.emit({ op: "guard_pattern", dest: guarded, src: finalReg, pattern: outputPattern, exp: kirRel.body });
    finalReg = guarded;
  }

  builder.emit({ op: "return", src: finalReg });

  return {
    name,
    inputPattern,
    outputPattern,
    // Independent projections lose the sharing needed to recover the
    // output pattern at the end of an envelope-free call.
    boundaryPattern: inputPattern && outputPattern && !isSingletonKVMInputPattern(outputPattern)
      ? kirPatternToPropertyList(kirRel.patternGraph, builder.codes, kirRel.inputPattern, kirRel.outputPattern)
      : null,
    isConverged: kirRel.typeDerivation?.status === "converged",
    body: builder.instructions
  };
}

export function lowerKIRToKVM(kir) {
  if (kir?.format !== "k-ir" || kir.layer !== "KIR-P") {
    throw new Error("kVM lowering requires a KIR-P object");
  }
  const kvmProgram = {};
  for (const [name, relDef] of Object.entries(kir.rels || {})) {
    kvmProgram[name] = lowerKIRRelationToKVM(relDef, name, { codes: kir.codes || {} });
  }
  return kvmProgram;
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

export function objectToKVMArtifact(object, relationName, inputPattern, options = {}) {
  if (!inputPattern) {
    const kir = objectToKIRP(object);
    const entry = relationName || kir.main || object.main;
    const functions = lowerKIRToKVM(kir);
    const entryFunc = functions[entry];
    if (!entryFunc) throw new Error(`kVM entry relation '${entry}' was not produced`);

    return {
      format: KVM_FORMAT,
      version: KVM_VERSION,
      layer: "KVM-P",
      isPolymorphic: true,
      sourceFormat: object.format,
      relation: entry,
      entry,
      inputPattern: entryFunc.inputPattern,
      outputPattern: entryFunc.outputPattern,
      isConverged: entryFunc.isConverged,
      functions,
      codes: kir.codes || {},
      kir
    };
  }

  assertSingletonKVMInputPattern(inputPattern);
  const { relation, kir, entryName } = retypeObjectRelationForBackend(
    object,
    relationName || object.main,
    inputPattern,
    options
  );
  const entry = entryName;
  const functions = lowerKIRToKVM(kir);
  const entryFunc = functions[entry];
  if (!entryFunc) throw new Error(`Retyped kVM entry relation '${entry}' was not produced`);

  return {
    format: KVM_FORMAT,
    version: KVM_VERSION,
    layer: "KVM",
    sourceFormat: object.format,
    relation,
    entry,
    inputPattern: entryFunc.inputPattern,
    outputPattern: entryFunc.outputPattern,
    isConverged: entryFunc.isConverged,
    functions,
    kir
  };
}

export function checkEnvelopeCompatibility(targetPattern, inputPattern) {
  if (!targetPattern || targetPattern.length === 0) return inputPattern;
  if (!inputPattern || inputPattern.length === 0) return targetPattern;

  const [targetKind, targetEdges] = targetPattern[0];
  const [inputKind, inputEdges] = inputPattern[0];

  // A static closed tag set can restrict a compiled dispatch to a
  // subset of its arms. Keep the child constraints, including products
  // below the retained tags. Open unions still need the full meet.
  if (inputKind === "closed-union" && targetKind.endsWith("-union") &&
      inputEdges.length < targetEdges.length) {
    const tags = new Set(inputEdges.map(([label]) => label));
    const retained = targetEdges.filter(([label]) => tags.has(label));
    if (retained.length === tags.size) {
      targetPattern = [[targetKind, retained], ...targetPattern.slice(1)];
    }
  }

  try {
    return intersectPropertyListPatterns(targetPattern, inputPattern);
  } catch (err) {
    throw new TypeError(`Type Error: input envelope does not match function's input pattern: ${err.message}`);
  }
}

export function specializeKVM(artifactOrFunc, inputEnvelope, options = {}) {
  const value = isValue(inputEnvelope) ? withEffectiveProducts(inputEnvelope) : null;
  let inputPattern = value ? value.pattern : inputEnvelope;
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
  let specializedInputPattern;
  if (value) {
    specializedInputPattern = constrainWithPattern(value, targetFunc.inputPattern, { op: targetFunc.name }).pattern;
  } else if (targetFunc.inputPattern) {
    specializedInputPattern = checkEnvelopeCompatibility(targetFunc.inputPattern, inputPattern);
  } else {
    specializedInputPattern = inputPattern;
  }

  function specializeInstructionList(instructions, initialEnv) {
    const regPatterns = new Map(initialEnv);
    const specialized = [];

    for (const inst of instructions) {
      switch (inst.op) {
        case "id": {
          const srcPattern = regPatterns.get(inst.src);
          if (srcPattern) regPatterns.set(inst.dest, srcPattern);
          specialized.push({ ...inst });
          break;
        }
        case "fail": {
          specialized.push({ ...inst });
          break;
        }
        case "project_field": {
          const srcPattern = regPatterns.get(inst.src);
          let fieldPattern = null;
          if (srcPattern) {
            fieldPattern = edgeSubpattern(srcPattern, inst.label);
            if (fieldPattern) regPatterns.set(inst.dest, fieldPattern);
          }
          specialized.push({
            ...inst,
            pattern: fieldPattern || inst.pattern
          });
          break;
        }
        case "project_variant": {
          const srcPattern = regPatterns.get(inst.src);
          let variantPattern = null;
          if (srcPattern) {
            variantPattern = edgeSubpattern(srcPattern, inst.tag);
            if (variantPattern) regPatterns.set(inst.dest, variantPattern);
          }
          specialized.push({
            ...inst,
            pattern: variantPattern || inst.pattern
          });
          break;
        }
        case "make_variant": {
          const srcPattern = regPatterns.get(inst.src);
          if (srcPattern) {
            const vp = composePattern("closed-union", [[inst.tag, srcPattern]]);
            regPatterns.set(inst.dest, vp);
          }
          specialized.push({ ...inst });
          break;
        }
        case "guard_pattern": {
          const srcPattern = regPatterns.get(inst.src);
          if (srcPattern && inst.pattern) {
            try {
              const intersected = checkEnvelopeCompatibility(inst.pattern, srcPattern);
              if (JSON.stringify(intersected) === JSON.stringify(srcPattern)) {
                // Redundant guard: pattern is already satisfied
                specialized.push({ op: "id", dest: inst.dest, src: inst.src });
                regPatterns.set(inst.dest, srcPattern);
                break;
              } else {
                regPatterns.set(inst.dest, intersected);
                specialized.push({ ...inst, pattern: intersected });
                break;
              }
            } catch {
              // Disjoint guard: can never succeed
              specialized.push({ op: "fail", dest: inst.dest });
              break;
            }
          }
          specialized.push({ ...inst });
          break;
        }
        case "guard_code": {
          const srcPattern = regPatterns.get(inst.src);
          if (srcPattern) regPatterns.set(inst.dest, srcPattern);
          specialized.push({ ...inst });
          break;
        }
        case "product": {
          const srcPattern = regPatterns.get(inst.src);
          const specializedBranches = [];
          const fieldEntries = [];

          for (const branch of inst.branches) {
            const branchEnv = new Map(regPatterns);
            branchEnv.set("%in", srcPattern);
            const { body: branchBody, returnPattern } = specializeInstructionList(branch.body, branchEnv);
            specializedBranches.push({
              label: branch.label,
              body: branchBody
            });
            if (returnPattern) {
              fieldEntries.push([branch.label, returnPattern]);
            }
          }

          let productPattern = null;
          if (fieldEntries.length === inst.branches.length) {
            fieldEntries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
            specializedBranches.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
            productPattern = composePattern("closed-product", fieldEntries);
            regPatterns.set(inst.dest, productPattern);
          }

          specialized.push({
            ...inst,
            branches: specializedBranches,
            pattern: productPattern || inst.pattern
          });
          break;
        }
        case "union": {
          const srcPattern = regPatterns.get(inst.src);
          const specializedBranches = [];
          let unionResultPattern = null;

          for (let i = 0; i < inst.branches.length; i++) {
            const branch = inst.branches[i];
            const branchEnv = new Map(regPatterns);
            branchEnv.set("%in", srcPattern);

            // Dead branch check: if branch begins with project_variant for tag not in srcPattern
            const firstInst = branch.body?.[0];
            if (firstInst?.op === "project_variant" && srcPattern) {
              const tagPattern = edgeSubpattern(srcPattern, firstInst.tag);
              if (srcPattern[0]?.[0] === "closed-union" && !tagPattern) {
                continue;
              }
            }

            const { body: branchBody, returnPattern } = specializeInstructionList(branch.body, branchEnv);
            if (branchBody.length > 0 && branchBody[0].op === "fail") {
              continue;
            }

            specializedBranches.push({
              label: branch.label,
              body: branchBody
            });

            if (returnPattern && !unionResultPattern) {
              unionResultPattern = returnPattern;
            }
          }

          if (unionResultPattern) {
            regPatterns.set(inst.dest, unionResultPattern);
          }

          specialized.push({
            ...inst,
            branches: specializedBranches
          });
          break;
        }
        case "call": {
          specialized.push({ ...inst });
          break;
        }
        case "call_intrinsic": {
          specialized.push({ ...inst });
          break;
        }
        case "return": {
          const retPattern = regPatterns.get(inst.src);
          specialized.push({ ...inst });
          return { body: specialized, returnPattern: retPattern };
        }
        default:
          specialized.push({ ...inst });
      }
    }
    return { body: specialized, returnPattern: regPatterns.get("%out") };
  }

  const { body: specializedBody, returnPattern } = specializeInstructionList(
    targetFunc.body,
    new Map([["%in", specializedInputPattern]])
  );

  const derivedOutputPattern = value && targetFunc.boundaryPattern
    ? boundOutputPattern(targetFunc.boundaryPattern, inputPattern)
    : returnPattern || targetFunc.outputPattern;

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

function executeBlock(instructions, inputVal, context, isTail = false) {
  const registers = new Map();
  registers.set("%in", inputVal);

  for (let i = 0; i < instructions.length; i++) {
    const inst = instructions[i];
    const res = executeInstruction(inst, registers, context, instructions, i, isTail);
    if (res === undefined) {
      return undefined;
    }
    if (res && res[TAIL_CALL]) {
      return res;
    }
    if (res.type === "return") {
      return res.value;
    }
  }
  return undefined;
}

function executeInstruction(inst, registers, context, instructions = null, instIndex = -1, isTail = false) {
  const options = context.options || {};
  switch (inst.op) {
    case "id": {
      registers.set(inst.dest, registers.get(inst.src));
      return { type: "continue" };
    }
    case "fail": {
      return undefined;
    }
    case "guard_pattern": {
      const val = registers.get(inst.src);
      if (options.envelopeFree) {
        registers.set(inst.dest, val);
        return { type: "continue" };
      }
      try {
        const constrained = constrainWithPattern(val, inst.pattern, inst.exp);
        registers.set(inst.dest, constrained);
        return { type: "continue" };
      } catch (err) {
        if (err instanceof TypeError) {
          throw err;
        }
        return undefined;
      }
    }
    case "guard_code": {
      const val = registers.get(inst.src);
      if (options.envelopeFree) {
        registers.set(inst.dest, val);
        return { type: "continue" };
      }
      if (verify(context.findCode, inst.code, val)) {
        registers.set(inst.dest, val);
        return { type: "continue" };
      }
      return undefined;
    }
    case "project_field": {
      const val = registers.get(inst.src);
      if (!isProduct(val) || !Object.hasOwn(val.product, inst.label)) return undefined;
      const fieldVal = val.product[inst.label];
      if (fieldVal === undefined) return undefined;

      if (options.envelopeFree) {
        registers.set(inst.dest, fieldVal);
      } else {
        const pattern = projectionPattern(inst.pattern, val.pattern, inst.label, inst.exp);
        registers.set(inst.dest, withPattern(fieldVal, pattern));
      }
      return { type: "continue" };
    }
    case "project_variant": {
      const val = registers.get(inst.src);
      if (!isVariant(val) || val.tag !== inst.tag) return undefined;

      if (options.envelopeFree) {
        registers.set(inst.dest, val.value);
      } else {
        const pattern = projectionPattern(inst.pattern, val.pattern, inst.tag, inst.exp);
        registers.set(inst.dest, withPattern(val.value, pattern));
      }
      return { type: "continue" };
    }
    case "make_variant": {
      const val = registers.get(inst.src);
      if (options.envelopeFree) {
        registers.set(inst.dest, Value.variant(inst.tag, val));
      } else {
        registers.set(
          inst.dest,
          Value.variant(inst.tag, val, composePattern("open-union", [[inst.tag, val.pattern]]))
        );
      }
      return { type: "continue" };
    }
    case "call": {
      const val = registers.get(inst.src);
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
      if (!options.trace && isTail && instructions && tailValueAfter(instructions, instIndex + 1, inst.dest)) {
        return { [TAIL_CALL]: true, func: relDef._kvmFunc, val };
      }
      const res = executeKVMBody(relDef._kvmFunc, val, context);
      if (options.trace) {
        console.log(`[Trace] Returned from ${inst.func} ->:`, res ? res.toString() : "fail");
      }
      if (res === undefined) return undefined;
      registers.set(inst.dest, res);
      return { type: "continue" };
    }
    case "call_intrinsic": {
      throw unsupportedIntrinsic("kVM interpreter", inst.symbol);
    }
    case "product": {
      const val = registers.get(inst.src);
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
      let productValue;
      if (options.envelopeFree) {
        productValue = Value.product(result);
      } else {
        const staticOutputPattern = inst.pattern;
        if (staticOutputPattern) {
          productValue = Value.product(result, staticOutputPattern);
        } else {
          productValue = Value.product(result, composePattern("closed-product", patternEntries));
        }
      }
      registers.set(inst.dest, productValue);
      return { type: "continue" };
    }
    case "union": {
      const val = registers.get(inst.src);
      const unionIsTail = isTail && instructions && tailValueAfter(instructions, instIndex + 1, inst.dest);
      for (let i = 0; i < inst.branches.length; i++) {
        const branch = inst.branches[i];
        const isLastBranch = i === inst.branches.length - 1;
        const branchIsTail = unionIsTail && isLastBranch;
        const branchRes = executeBlock(branch.body, val, context, branchIsTail);
        if (branchRes !== undefined) {
          if (branchRes && branchRes[TAIL_CALL]) {
            return branchRes;
          }
          registers.set(inst.dest, branchRes);
          return { type: "continue" };
        }
      }
      return undefined;
    }
    case "return": {
      return { type: "return", value: registers.get(inst.src) };
    }
    default:
      throw new Error(`Unknown instruction op: ${inst.op}`);
  }
}

export function executeKVM(kvmFunc, inputVal, context) {
  const options = context.options || {};
  inputVal = withEffectiveProducts(inputVal);
  let output;
  const entry = kvmFunc.body[0]?.exp ?? { op: kvmFunc.name ?? "entry" };
  if (inputVal?.pattern && kvmFunc.boundaryPattern) {
    output = boundOutputPattern(kvmFunc.boundaryPattern, inputVal.pattern, entry);
  } else if (options.envelopeFree && inputVal?.pattern) {
    constrainWithPattern(inputVal, kvmFunc.inputPattern, entry);
  }
  const result = executeKVMBody(kvmFunc, inputVal, context);
  if (result === undefined) return undefined;
  if (options.envelopeFree) return withEffectiveProducts(withPattern(result, output));
  return withEffectiveProducts(output ? constrainWithPattern(result, output, entry) : result);
}

function executeKVMBody(kvmFunc, inputVal, context) {
  const options = context.options || {};
  let currentFunc = kvmFunc;
  let currentVal = inputVal;

  while (true) {
    if (context.profile) {
      let name = currentFunc.name || "anon";
      if (context.hashToName && context.hashToName.has(name)) {
        name = context.hashToName.get(name);
      }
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
