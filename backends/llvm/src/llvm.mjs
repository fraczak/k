import fs from "node:fs";
import {
  decodeObject,
  isIntrinsic,
  unsupportedIntrinsic,
  retypeObjectRelationForBackend,
  lowerKIRToKVM,
  objectToKIRP
} from "@fraczak/k/backend-api.mjs";
import {
  ARTIFACT_FORMAT,
  ARTIFACT_VERSION,
  FunctionBuilder,
  K_ARENA_BLOCK_USED_OFFSET,
  K_PRODUCT_HEADER_SIZE,
  K_RT_BIT0_CACHE_OFFSET,
  K_RT_BIT1_CACHE_OFFSET,
  K_RT_BLOCKS_OFFSET,
  K_RT_UNIT_CACHE_OFFSET,
  K_VALUE_PRODUCT_COUNT_OFFSET,
  K_VALUE_PRODUCT_FIELDS_OFFSET,
  compileKVMModuleToLLVM,
  llvmFunctionLines,
  llvmIdentifier,
  llvmModuleText,
  lowerProductGetAt,
  lowerRawProduct,
  lowerRawVariant,
  lowerRtMark,
  lowerRtRewind,
  lowerVariantMatchBranch,
  lowerVariantPayload,
  runtimeDeclarations,
  storeField,
  storeProductHeader
} from "./kvm2llvm.mjs";

const K_ARENA_BLOCK_CAPACITY_OFFSET = 16;
const K_ARENA_BLOCK_DATA_OFFSET = 24;

const TAIL_INPUT_SLOT = "%tail_input_slot";
const TAIL_LOOP_BLOCK = "tail_loop";

function readPattern(inputPattern) {
  if (Array.isArray(inputPattern)) return inputPattern;
  if (typeof inputPattern !== "string" || inputPattern.length === 0) {
    throw new Error("compileToLLVM requires an input pattern property list");
  }
  const text = fs.existsSync(inputPattern) ? fs.readFileSync(inputPattern, "utf8") : inputPattern;
  return JSON.parse(text);
}

/** `module` has what all functions of a module share: `labels`, `functionNames`, `syntheticFunctions`, `runtimeMode`. */
class KIRFunctionBuilder extends FunctionBuilder {
  constructor(module, patternGraph, tailRef = null, catchTail = false) {
    super(module);
    this.module = module;
    this.patternGraph = patternGraph;
    this.tailRef = tailRef;
    this.catchTail = catchTail;
  }

  /** Builder for a function that is split off from this one. */
  nested() {
    return new KIRFunctionBuilder(this.module, this.patternGraph, this.tailRef);
  }

  addSyntheticFunction(body, tail) {
    const { syntheticFunctions } = this.module;
    const index = syntheticFunctions.length;
    const name = `@k_union_arm_${index}`;
    syntheticFunctions.push(null);
    syntheticFunctions[index] = emitFunctionBody(name, body, this.nested(), "internal", tail);
    return name;
  }

  addUnionFunction(items, tail) {
    const { syntheticFunctions } = this.module;
    const name = `@k_union_expr_${syntheticFunctions.length}`;
    const ctx = this.nested();
    items.forEach((item, index) => {
      const isLast = index === items.length - 1;
      unionBranch(ctx, ctx.addSyntheticFunction(item, tail && isLast), isLast);
    });
    syntheticFunctions.push(llvmFunctionLines(name, ctx, "internal"));
    return name;
  }

  nullCheck(value) {
    const isMissing = this.assign("missing", `icmp eq ptr ${value}, null`);
    const okBlock = this.blockName("ok");
    const missingBlock = this.blockName("missing");
    this.branch(isMissing, missingBlock, okBlock);
    this.startBlock(missingBlock);
    this.returnResult(1);
    this.startBlock(okBlock);
  }

  /** Bump allocation in the current arena block, or a call of the runtime when the block is full. */
  allocate(requestedSize, allocatedSize) {
    const blockSlot = this.bytePtr("%rt", K_RT_BLOCKS_OFFSET, "rt_blocks_slot");
    const block = this.assign("arena_block", `load ptr, ptr ${blockSlot}`);
    const hasBlock = this.assign("has_block", `icmp ne ptr ${block}, null`);
    const checkBlock = this.blockName("alloc_check");
    const fastBlock = this.blockName("alloc_fast");
    const slowBlock = this.blockName("alloc_slow");
    const doneBlock = this.blockName("alloc_done");
    this.branch(hasBlock, checkBlock, slowBlock);

    this.startBlock(checkBlock);
    const usedSlot = this.bytePtr(block, K_ARENA_BLOCK_USED_OFFSET, "arena_used_slot");
    const capacitySlot = this.bytePtr(block, K_ARENA_BLOCK_CAPACITY_OFFSET, "arena_capacity_slot");
    const used = this.assign("arena_used", `load i64, ptr ${usedSlot}`);
    const capacity = this.assign("arena_capacity", `load i64, ptr ${capacitySlot}`);
    const remaining = this.assign("arena_remaining", `sub i64 ${capacity}, ${used}`);
    const fits = this.assign("arena_fits", `icmp uge i64 ${remaining}, ${allocatedSize}`);
    this.branch(fits, fastBlock, slowBlock);

    this.startBlock(fastBlock);
    const data = this.bytePtr(block, K_ARENA_BLOCK_DATA_OFFSET, "arena_data");
    const fastValue = this.assign("raw_value", `getelementptr inbounds i8, ptr ${data}, i64 ${used}`);
    const newUsed = this.assign("arena_new_used", `add i64 ${used}, ${allocatedSize}`);
    this.emit(`store i64 ${newUsed}, ptr ${usedSlot}`);
    this.jump(doneBlock);

    this.startBlock(slowBlock);
    const slowValue = this.assign("raw_slow_value", `call ptr @k_rt_alloc(ptr %rt, i64 ${requestedSize})`);
    this.jump(doneBlock);

    this.startBlock(doneBlock);
    return this.assign("raw_alloc", `phi ptr [${fastValue}, %${fastBlock}], [${slowValue}, %${slowBlock}]`);
  }
}

/** Index of the edge `label` of pattern node `patternId`, or -1. */
function patternEdgeIndex(ctx, patternId, label) {
  return patternEdges(ctx, patternId)?.findIndex((edge) => edge.label === label) ?? -1;
}

function patternEdges(ctx, patternId) {
  return ctx.patternGraph?.nodes?.find((node) => node.id === patternId)?.edges;
}

/** The value cached in the runtime at `offset`, which `allocate` makes the first time. */
function lowerCached(ctx, name, slotName, offset, allocate) {
  const slot = ctx.bytePtr("%rt", offset, slotName);
  const cached = ctx.assign(`${name}_cached`, `load ptr, ptr ${slot}`);
  const hasCached = ctx.assign(`${name}_cached_ok`, `icmp ne ptr ${cached}, null`);
  const hitBlock = ctx.blockName(`${name}_cached`);
  const allocBlock = ctx.blockName(`${name}_alloc`);
  const doneBlock = ctx.blockName(`${name}_done`);
  ctx.branch(hasCached, hitBlock, allocBlock);

  ctx.startBlock(hitBlock);
  ctx.jump(doneBlock);

  ctx.startBlock(allocBlock);
  const allocated = allocate();
  ctx.emit(`store ptr ${allocated}, ptr ${slot}`);
  const allocatedBlock = ctx.currentBlock;
  ctx.jump(doneBlock);

  ctx.startBlock(doneBlock);
  return ctx.assign(name, `phi ptr [${cached}, %${hitBlock}], [${allocated}, %${allocatedBlock}]`);
}

/** The unit value, checked. */
function lowerUnit(ctx) {
  const unit = ctx.runtimeMode === "compact"
    ? ctx.assign("unit", "call ptr @k_unit(ptr %rt)")
    : lowerCached(ctx, "unit", "rt_unit_slot", K_RT_UNIT_CACHE_OFFSET, () => {
        const allocated = ctx.allocate(K_PRODUCT_HEADER_SIZE, K_PRODUCT_HEADER_SIZE);
        storeProductHeader(ctx, allocated, 0, "null");
        return allocated;
      });
  ctx.nullCheck(unit);
  return unit;
}

/** The bit `tag`, checked. */
function lowerBit(ctx, tag) {
  const cacheOffset = tag === "0" ? K_RT_BIT0_CACHE_OFFSET : K_RT_BIT1_CACHE_OFFSET;
  const bit = ctx.runtimeMode === "compact"
    ? ctx.assign("bit", `call ptr @k_bit${tag}(ptr %rt)`)
    : lowerCached(ctx, "bit", `rt_bit${tag}_slot`, cacheOffset, () => lowerRawVariant(ctx, tag, lowerUnit(ctx)));
  ctx.nullCheck(bit);
  return bit;
}

function lowerUnitVariantConstant(ctx, tag) {
  if (tag === "0" || tag === "1") return lowerBit(ctx, tag);
  if (ctx.runtimeMode !== "compact") return lowerRawVariant(ctx, tag, lowerUnit(ctx));
  const label = ctx.labelRef(tag);
  const variant = ctx.assign(
    "variant", `call ptr @k_variant_unit_borrowed_n(ptr %rt, ptr ${label.pointer}, i64 ${label.length})`
  );
  ctx.nullCheck(variant);
  return variant;
}

/** Call `functionName` and return its value, unless it fails. */
function lowerCall(ctx, functionName, input, callPrefix, valuePrefix) {
  const callResult = ctx.assign(callPrefix, `call %k_result ${functionName}(ptr %rt, ptr ${input})`);
  const status = ctx.assign("status", `extractvalue %k_result ${callResult}, 0`);
  const isFailed = ctx.assign("failed", `icmp ne i32 ${status}, 0`);
  const okBlock = ctx.blockName("ok");
  const failedBlock = ctx.blockName("failed");
  ctx.branch(isFailed, failedBlock, okBlock);

  ctx.startBlock(failedBlock);
  if (ctx.catchTail) {
    const isTail = ctx.assign("tail_status", `icmp eq i32 ${status}, 2`);
    const tailBlock = ctx.blockName("tail");
    const returnBlock = ctx.blockName("return_failed");
    ctx.branch(isTail, tailBlock, returnBlock);
    ctx.startBlock(tailBlock);
    lowerTailSelfRef(ctx, ctx.assign("tail_input", `extractvalue %k_result ${callResult}, 1`));
    ctx.startBlock(returnBlock);
  }
  ctx.emit(`ret %k_result ${callResult}`);
  ctx.startBlock(okBlock);
  return ctx.assign(valuePrefix, `extractvalue %k_result ${callResult}, 1`);
}

/** Return the value of `functionName`, or rewind the arena and go on when it fails. */
function unionBranch(ctx, functionName, isLast) {
  const isCompact = ctx.runtimeMode === "compact";
  const mark = isCompact ? ctx.assign("mark", "call %k_rt_mark @k_rt_mark(ptr %rt)") : lowerRtMark(ctx);
  const callResult = ctx.assign("union", `call %k_result ${functionName}(ptr %rt, ptr %input)`);
  const status = ctx.assign("status", `extractvalue %k_result ${callResult}, 0`);
  const isFailed = ctx.assign("failed", `icmp ne i32 ${status}, 0`);
  const successBlock = ctx.blockName("union_success");
  const failedDispatchBlock = ctx.blockName("union_failed");
  const tailBlock = ctx.blockName("union_tail");
  const failureBlock = ctx.blockName(isLast ? "union_failure" : "union_next");
  ctx.branch(isFailed, failedDispatchBlock, successBlock);

  ctx.startBlock(failedDispatchBlock);
  const isTail = ctx.assign("tail_status", `icmp eq i32 ${status}, 2`);
  ctx.branch(isTail, tailBlock, failureBlock);

  ctx.startBlock(tailBlock);
  ctx.emit(`ret %k_result ${callResult}`);

  ctx.startBlock(successBlock);
  ctx.returnResult(0, ctx.assign("union_value", `extractvalue %k_result ${callResult}, 1`));

  ctx.startBlock(failureBlock);
  if (isCompact) ctx.emit(`call void @k_rt_rewind(ptr %rt, %k_rt_mark ${mark})`);
  else lowerRtRewind(ctx, mark);
  if (isLast) ctx.returnResult(1);
}

function isTailNeutral(exp) {
  if (exp == null) return false;
  if (exp.op === "identity" || exp.op === "code" || exp.op === "filter") return true;
  return exp.op === "comp" && exp.items.every(isTailNeutral);
}

/** Whether `items` do nothing but call the function itself, once. */
function isTailSelfCall(items, ctx) {
  const others = items.filter((item) => item?.op !== "ref" || item.ref !== ctx.tailRef);
  return others.length === items.length - 1 && others.every(isTailNeutral);
}

/** Start the function again with `input`; returns false, since no value is left to work with. */
function lowerTailSelfRef(ctx, input) {
  if (ctx.catchTail) {
    ctx.emit(`store ptr ${input}, ptr ${TAIL_INPUT_SLOT}`);
    ctx.jump(TAIL_LOOP_BLOCK);
  } else {
    ctx.returnResult(2, input);
  }
  return false;
}

function lowerProductSetAt(ctx, product, edgeIndex, label, value) {
  const fields = ctx.load("ptr", product, K_VALUE_PRODUCT_FIELDS_OFFSET, "product_fields_ptr");
  storeField(ctx, fields, edgeIndex, label, value);

  const countSlot = ctx.bytePtr(product, K_VALUE_PRODUCT_COUNT_OFFSET, "product_count_slot");
  const count = ctx.assign("product_count", `load i64, ptr ${countSlot}`);
  const needsCountUpdate = ctx.assign("product_count_update", `icmp ule i64 ${count}, ${edgeIndex}`);
  const updateBlock = ctx.blockName("product_count_update");
  const doneBlock = ctx.blockName("product_count_done");
  ctx.branch(needsCountUpdate, updateBlock, doneBlock);
  ctx.startBlock(updateBlock);
  ctx.emit(`store i64 ${edgeIndex + 1}, ptr ${countSlot}`);
  ctx.jump(doneBlock);
  ctx.startBlock(doneBlock);
}

function callProductSetAt(ctx, product, edgeIndex, label, value) {
  ctx.emit(
    `call void @k_product_set_at(ptr ${product}, i64 ${edgeIndex}, ptr ${label.pointer}, i64 ${label.length}, ptr ${value})`
  );
}

/** Build the input of a tail call in place, when the product replaces every field of the current input. */
function lowerTailSelfProduct(ctx, exp, input) {
  const edges = patternEdges(ctx, exp.patterns?.[1]);
  if (!Array.isArray(edges) || edges.length !== exp.fields.length) return null;

  const seen = new Set();
  const fields = [];
  for (const field of exp.fields) {
    const edgeIndex = patternEdgeIndex(ctx, exp.patterns?.[1], field.label);
    if (edgeIndex < 0 || seen.has(edgeIndex)) return null;
    seen.add(edgeIndex);
    const child = lowerExpr(ctx, field.expr, input);
    if (child == null) return null;
    fields.push({ field, edgeIndex, child });
  }

  const setField = ctx.runtimeMode === "compact" ? callProductSetAt : lowerProductSetAt;
  for (const { field, edgeIndex, child } of fields) {
    setField(ctx, input, edgeIndex, ctx.labelRef(field.label), child);
  }
  return lowerTailSelfRef(ctx, input);
}

function lowerProduct(ctx, exp, input) {
  const count = exp.fields.length;
  const edgeIndexes = exp.fields.map((field) => patternEdgeIndex(ctx, exp.patterns?.[1], field.label));
  // Index of the field for each slot of the product, if the fields fill it exactly
  const slots = edgeIndexes.map((_, slot) => edgeIndexes.indexOf(slot));
  if (ctx.runtimeMode === "compact" || slots.includes(-1)) {
    const product = ctx.assign("product", `call ptr @k_product(ptr %rt, i64 ${count})`);
    for (const [index, field] of exp.fields.entries()) {
      const child = lowerExpr(ctx, field.expr, input);
      if (child == null) return null;
      const label = ctx.labelRef(field.label);
      if (edgeIndexes[index] >= 0) {
        callProductSetAt(ctx, product, edgeIndexes[index], label, child);
      } else {
        ctx.emit(
          `call void @k_product_set_borrowed_n(ptr ${product}, ptr ${label.pointer}, i64 ${label.length}, ptr ${child})`
        );
      }
    }
    return product;
  }

  const lowered = [];
  for (const field of exp.fields) {
    const child = lowerExpr(ctx, field.expr, input);
    if (child == null) return null;
    lowered.push({ child, label: ctx.labelRef(field.label) });
  }
  const { product, fields } = lowerRawProduct(ctx, count);
  slots.forEach((index, slot) => storeField(ctx, fields, slot, lowered[index].label, lowered[index].child));
  return product;
}

/** Lower `exp` to a value: null when it always fails, false when it already left the function. */
function lowerExpr(ctx, exp, input, isTail = false) {
  switch (exp?.op) {
    case "identity":
    case "code":
    case "filter":
      return input;
    case "ref": {
      const functionName = ctx.functionNames.get(exp.ref);
      if (!functionName) {
        if (isIntrinsic(exp.ref)) throw unsupportedIntrinsic("LLVM compiler", exp.ref);
        return null;
      }
      if (isTail && exp.ref === ctx.tailRef) return lowerTailSelfRef(ctx, input);
      return lowerCall(ctx, functionName, input, "call", "ref");
    }
    case "dot": {
      const edgeIndex = patternEdgeIndex(ctx, exp.patterns?.[0], exp.label);
      let value;
      if (edgeIndex >= 0 && ctx.runtimeMode !== "compact") {
        value = lowerProductGetAt(ctx, input, edgeIndex);
      } else {
        const label = ctx.labelRef(exp.label);
        value = ctx.assign("field", edgeIndex >= 0
          ? `call ptr @k_product_get_at(ptr ${input}, i64 ${edgeIndex})`
          : `call ptr @k_product_get_n(ptr ${input}, ptr ${label.pointer}, i64 ${label.length})`);
      }
      ctx.nullCheck(value);
      return value;
    }
    case "div": {
      const label = ctx.labelRef(exp.tag);
      const matchBlock = ctx.blockName("tag_match");
      const mismatchBlock = ctx.blockName("tag_mismatch");
      if (ctx.runtimeMode === "compact") {
        const matches = ctx.tempName("tagmatch");
        const compare = ctx.assign(
          "tagcmp", `call i32 @k_variant_tag_matches(ptr ${input}, ptr ${label.pointer}, i64 ${label.length})`
        );
        ctx.emit(`${matches} = icmp ne i32 ${compare}, 0`);
        ctx.branch(matches, matchBlock, mismatchBlock);
      } else {
        lowerVariantMatchBranch(ctx, input, label, matchBlock, mismatchBlock);
      }
      ctx.startBlock(mismatchBlock);
      ctx.returnResult(1);
      ctx.startBlock(matchBlock);
      const payload = lowerVariantPayload(ctx, input);
      ctx.nullCheck(payload);
      return payload;
    }
    case "vid":
      return lowerRawVariant(ctx, exp.tag, input);
    case "comp": {
      let current = input;
      for (let index = 0; index < exp.items.length; index++) {
        const item = exp.items[index];
        const next = exp.items[index + 1];
        if (item?.op === "product" && item.fields.length === 0 && next?.op === "vid") {
          current = lowerUnitVariantConstant(ctx, next.tag);
          index++;
          continue;
        }
        const rest = exp.items.slice(index + 1);
        if (isTail && item?.op === "product" && isTailSelfCall(rest, ctx)) {
          const tailProduct = lowerTailSelfProduct(ctx, item, current);
          if (tailProduct !== null) return tailProduct;
        }
        current = lowerExpr(ctx, item, current, isTail && rest.every(isTailNeutral));
        if (current === false || current == null) return current;
      }
      return current;
    }
    case "product":
      return exp.fields.length === 0 ? lowerUnit(ctx) : lowerProduct(ctx, exp, input);
    case "union":
      if (!exp.items?.length) return null;
      return lowerCall(ctx, ctx.addUnionFunction(exp.items, isTail), input, "union", "union_value");
    default:
      return null;
  }
}

function emitFunctionBody(symbol, body, ctx, linkage, isTail) {
  let input = "%input";
  if (ctx.catchTail) {
    ctx.emit(`${TAIL_INPUT_SLOT} = alloca ptr`);
    ctx.emit(`store ptr %input, ptr ${TAIL_INPUT_SLOT}`);
    ctx.jump(TAIL_LOOP_BLOCK);
    ctx.startBlock(TAIL_LOOP_BLOCK);
    input = "%tail_input";
    ctx.emit(`${input} = load ptr, ptr ${TAIL_INPUT_SLOT}`);
  }
  const value = lowerExpr(ctx, body, input, isTail);
  if (value == null) ctx.returnResult(1);
  else if (value !== false) ctx.returnResult(0, value);
  return llvmFunctionLines(symbol, ctx, linkage);
}

export function emitLLVMModule(input, options = {}) {
  if (input?.format === "k-vm" || input?.functions) {
    const entry = input.entry || options.relation || "__main__";
    return compileKVMModuleToLLVM(entry, input.functions || input, options);
  }
  if (input && typeof input === "object" && !input.rels && !input.format) {
    if (Array.isArray(Object.values(input)[0]?.body)) {
      return compileKVMModuleToLLVM(options.relation || "__main__", input, options);
    }
  }

  // Legacy KIR-P path for compatibility with raw KIR-P inputs
  const kir = input;
  const relations = Object.entries(kir.rels || {})
    .filter(([name]) => name !== kir.main)
    .sort(([a], [b]) => a.localeCompare(b));
  const module = {
    labels: new Map(),
    functionNames: new Map(relations.map(([name], index) => [name, `@k_rel_${llvmIdentifier(name)}_${index}`])),
    syntheticFunctions: [],
    runtimeMode: options.runtimeMode || "fast"
  };
  const functions = relations.flatMap(([name, rel]) => {
    const ctx = new KIRFunctionBuilder(module, rel.patternGraph, name, true);
    return emitFunctionBody(module.functionNames.get(name), rel.body, ctx, "internal", true);
  });
  const entry = kir.rels?.[kir.main];
  if (!entry) throw new Error(`KIR main relation '${kir.main}' is missing`);
  functions.push(...emitFunctionBody("@k_main", entry.body, new KIRFunctionBuilder(module, entry.patternGraph), "", true));

  return llvmModuleText({
    title: "k-llvm prototype artifact",
    relation: options.relation || kir.main || "main",
    symbol: options.symbol,
    labels: module.labels,
    // Only the kVM lowering compacts the arena between tail calls
    declarations: runtimeDeclarations().filter((line) => !/k_rt_tail_mark|k_rt_compact/.test(line)),
    functions: [...module.syntheticFunctions.flat(), ...functions]
  });
}

export function compileObjectToLLVM(object, options = {}) {
  const relation = options.relation || object.main;
  let targetObject = object;
  let inputPattern = options.inputPattern ? readPattern(options.inputPattern) : null;
  let outputPattern = null;

  if (inputPattern) {
    const retyped = retypeObjectRelationForBackend(object, relation, inputPattern, {
      source: options.source || "<k-llvm>"
    });
    targetObject = retyped.retypedObject;
    inputPattern = retyped.inputPattern;
    outputPattern = retyped.outputPattern;
  }

  const entry = relation || targetObject.main || "__main__";
  const kir = objectToKIRP(targetObject);
  const functions = lowerKIRToKVM(kir);
  return {
    kir,
    kvm: { format: "k-vm", version: 1, entry, functions, inputPattern, outputPattern },
    relation,
    inputPattern,
    outputPattern,
    llvm: compileKVMModuleToLLVM(entry, functions, { ...options, relation })
  };
}

export function compileBufferToLLVM(buffer, options = {}) {
  return compileObjectToLLVM(decodeObject(buffer), options);
}

export function compileLLVMArtifactFromKVM(kvmInput, options = {}) {
  const entry = options.entry || kvmInput.entry || "__main__";
  const functions = kvmInput.functions || kvmInput;
  return compileKVMModuleToLLVM(entry, functions, options);
}

export function compileLLVMArtifactFromObject(object, options = {}) {
  return compileObjectToLLVM(object, options);
}

export {
  ARTIFACT_FORMAT,
  ARTIFACT_VERSION,
  llvmIdentifier
};

export default {
  ARTIFACT_FORMAT,
  ARTIFACT_VERSION,
  compileBufferToLLVM,
  compileObjectToLLVM,
  compileLLVMArtifactFromKVM,
  compileLLVMArtifactFromObject,
  emitLLVMModule,
  llvmIdentifier
};
