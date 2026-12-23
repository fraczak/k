import { isIntrinsic, unsupportedIntrinsic } from "@fraczak/k/backend-api.mjs";

export const ARTIFACT_FORMAT = "k-llvm";
export const ARTIFACT_VERSION = 1;

const K_VALUE_SIZE = 40;
const K_VALUE_ALLOC_SIZE = 48;
const K_VALUE_KIND_PRODUCT = 1;
const K_VALUE_KIND_VARIANT = 2;
const K_VALUE_KIND_OFFSET = 0;
const K_VALUE_RT_OFFSET = 8;
export const K_VALUE_PRODUCT_COUNT_OFFSET = 16;
const K_VALUE_PRODUCT_CAPACITY_OFFSET = 24;
export const K_VALUE_PRODUCT_FIELDS_OFFSET = 32;
const K_VALUE_VARIANT_TAG_OFFSET = 16;
const K_VALUE_VARIANT_TAG_LENGTH_OFFSET = 24;
const K_VALUE_VARIANT_PAYLOAD_OFFSET = 32;
export const K_PRODUCT_HEADER_SIZE = 48;
const K_FIELD_SIZE = 24;
const K_FIELD_LABEL_OFFSET = 0;
const K_FIELD_LABEL_LENGTH_OFFSET = 8;
const K_FIELD_VALUE_OFFSET = 16;

export const K_RT_BLOCKS_OFFSET = 0;
export const K_RT_UNIT_CACHE_OFFSET = 8;
export const K_RT_BIT0_CACHE_OFFSET = 16;
export const K_RT_BIT1_CACHE_OFFSET = 24;
export const K_ARENA_BLOCK_USED_OFFSET = 8;

export function llvmIdentifier(name) {
  return String(name || "main").replace(/[^A-Za-z0-9_$.-]/g, "_");
}

function alignArenaSize(size) {
  return (size + 15) & ~15;
}

export function runtimeDeclarations() {
  return [
    "%k_rt_mark = type { ptr, i64 }",
    "%k_rt_tail_mark = type { %k_rt_mark, %k_rt_mark }",
    "%k_result = type { i32, ptr }",
    "",
    "declare %k_rt_mark @k_rt_mark(ptr)",
    "declare void @k_rt_rewind(ptr, %k_rt_mark)",
    "declare ptr @k_rt_compact(ptr, ptr, ptr)",
    "declare ptr @k_rt_alloc(ptr, i64)",
    "declare ptr @k_unit(ptr)",
    "declare ptr @k_bit0(ptr)",
    "declare ptr @k_bit1(ptr)",
    "declare ptr @k_product(ptr, i64)",
    "declare void @k_product_set(ptr, ptr, ptr)",
    "declare void @k_product_set_n(ptr, ptr, i64, ptr)",
    "declare void @k_product_set_borrowed_n(ptr, ptr, i64, ptr)",
    "declare void @k_product_set_at(ptr, i64, ptr, i64, ptr)",
    "declare ptr @k_product_get(ptr, ptr)",
    "declare ptr @k_product_get_n(ptr, ptr, i64)",
    "declare ptr @k_product_get_at(ptr, i64)",
    "declare ptr @k_variant(ptr, ptr, ptr)",
    "declare ptr @k_variant_n(ptr, ptr, i64, ptr)",
    "declare ptr @k_variant_borrowed_n(ptr, ptr, i64, ptr)",
    "declare ptr @k_variant_borrowed_direct_n(ptr, ptr, i64, ptr)",
    "declare ptr @k_variant_unit_borrowed_n(ptr, ptr, i64)",
    "declare ptr @k_variant_tag(ptr)",
    "declare ptr @k_variant_payload(ptr)",
    "declare i32 @k_equal(ptr, ptr)",
    "declare i32 @k_variant_tag_matches(ptr, ptr, i64)"
  ];
}

// ---------------------------------------------------------------------------
// Shared by this lowering and the KIR-P lowering in llvm.mjs
// ---------------------------------------------------------------------------

/**
 * Collects the text of one LLVM function. `counters` numbers the temporaries and the blocks; the two
 * lowerings number them in a slightly different order, which `isKVM` selects. Each lowering adds
 * `allocate(requestedSize, allocatedSize)` and `nullCheck(value)`, which leaves the function on null.
 */
export class FunctionBuilder {
  constructor({ labels, functionNames, runtimeMode, isKVM = false, counters = { temp: 0, block: 0 } }) {
    this.labels = labels;
    this.functionNames = functionNames;
    this.runtimeMode = runtimeMode;
    this.isKVM = isKVM;
    this.counters = counters;
    this.currentBlock = "entry";
    this.lines = [];
  }

  tempName(prefix) {
    return `%${prefix}${this.counters.temp++}`;
  }

  blockName(prefix) {
    return `bb_${prefix}${this.counters.block++}`;
  }

  emit(instruction) {
    this.lines.push(`  ${instruction}`);
  }

  /** Emit `%<prefix><number> = <expression>` and return the name of the new value. */
  assign(prefix, expression) {
    const value = this.tempName(prefix);
    this.emit(`${value} = ${expression}`);
    return value;
  }

  startBlock(block) {
    this.lines.push(`${block}:`);
    this.currentBlock = block;
  }

  jump(block) {
    this.emit(`br label %${block}`);
  }

  branch(condition, thenBlock, elseBlock) {
    this.emit(`br i1 ${condition}, label %${thenBlock}, label %${elseBlock}`);
  }

  /** Return a `%k_result` with `status`: 0 is a value, 1 a failure, 2 a tail call with a new input. */
  returnResult(status, value = "null", prefix = "") {
    const partial = this.assign(`${prefix}status`, `insertvalue %k_result undef, i32 ${status}, 0`);
    const result = this.assign(`${prefix}result`, `insertvalue %k_result ${partial}, ptr ${value}, 1`);
    this.emit(`ret %k_result ${result}`);
  }

  labelRef(label) {
    const text = String(label);
    const length = Buffer.byteLength(text, "utf8");
    if (!this.labels.has(text)) this.labels.set(text, `@k_label_${this.labels.size}`);
    const pointer = this.assign(
      "label", `getelementptr inbounds [${length + 1} x i8], ptr ${this.labels.get(text)}, i64 0, i64 0`
    );
    return { pointer, length, text };
  }

  bytePtr(base, offset, prefix = "slot") {
    return this.assign(prefix, `getelementptr inbounds i8, ptr ${base}, i64 ${offset}`);
  }

  store(type, base, offset, value) {
    this.emit(`store ${type} ${value}, ptr ${this.bytePtr(base, offset, `${type}_slot`)}`);
  }

  load(type, base, offset, prefix) {
    const early = this.isKVM ? null : this.tempName(prefix);
    const slot = this.bytePtr(base, offset, `${prefix}_slot`);
    const value = early ?? this.tempName(prefix);
    this.emit(`${value} = load ${type}, ptr ${slot}`);
    return value;
  }
}

function stringGlobal(name, text) {
  const bytes = Array.from(Buffer.from(text, "utf8"), (byte) => {
    const isPlain = byte >= 32 && byte <= 126 && byte !== 34 && byte !== 92;
    return isPlain ? String.fromCharCode(byte) : `\\${byte.toString(16).padStart(2, "0").toUpperCase()}`;
  });
  return `${name} = private unnamed_addr constant [${bytes.length + 1} x i8] c"${bytes.join("")}\\00", align 1`;
}

/** Text of an LLVM module; `labels` maps label texts to the names of their globals. */
export function llvmModuleText({ title, relation, symbol, labels, declarations, functions }) {
  const metadata = JSON.stringify({ format: ARTIFACT_FORMAT, version: ARTIFACT_VERSION, relation });
  return [
    `; ${title}`,
    `; relation: ${relation}`,
    `source_filename = "k-llvm:${llvmIdentifier(symbol || relation)}"`,
    "",
    stringGlobal("@k_llvm_metadata", metadata),
    ...[...labels].map(([text, name]) => stringGlobal(name, text)),
    "",
    ...declarations,
    "",
    ...functions
  ].join("\n");
}

export function llvmFunctionLines(symbol, ctx, linkage = "") {
  return [
    `define ${linkage && `${linkage} `}%k_result ${symbol}(ptr %rt, ptr %input) {`,
    "entry:",
    ...ctx.lines,
    "}",
    ""
  ];
}

/** Fill in the header of the product at `product`, whose `count` fields are stored at `fields`. */
export function storeProductHeader(ctx, product, count, fields) {
  ctx.store("i32", product, K_VALUE_KIND_OFFSET, K_VALUE_KIND_PRODUCT);
  ctx.store("ptr", product, K_VALUE_RT_OFFSET, "%rt");
  ctx.store("i64", product, K_VALUE_PRODUCT_COUNT_OFFSET, count);
  ctx.store("i64", product, K_VALUE_PRODUCT_CAPACITY_OFFSET, count);
  ctx.store("ptr", product, K_VALUE_PRODUCT_FIELDS_OFFSET, fields);
}

export function storeField(ctx, fields, index, label, value) {
  const slot = ctx.bytePtr(fields, index * K_FIELD_SIZE, "field_slot");
  ctx.store("ptr", slot, K_FIELD_LABEL_OFFSET, label.pointer);
  ctx.store("i64", slot, K_FIELD_LABEL_LENGTH_OFFSET, label.length);
  ctx.store("ptr", slot, K_FIELD_VALUE_OFFSET, value);
}

/** Allocate a product for `count` fields and return it with the address of its first field. */
export function lowerRawProduct(ctx, count) {
  const requestedSize = K_PRODUCT_HEADER_SIZE + (K_FIELD_SIZE * count);
  const product = ctx.allocate(requestedSize, alignArenaSize(requestedSize));
  ctx.nullCheck(product);
  const fields = ctx.bytePtr(product, K_PRODUCT_HEADER_SIZE, "product_fields");
  storeProductHeader(ctx, product, count, fields);
  return { product, fields };
}

export function lowerRawVariant(ctx, tag, payload) {
  const label = ctx.labelRef(tag);
  const isCompact = ctx.runtimeMode === "compact";
  const variant = isCompact
    ? ctx.assign(
        "variant",
        `call ptr @k_variant_borrowed_direct_n(ptr %rt, ptr ${label.pointer}, i64 ${label.length}, ptr ${payload})`
      )
    : ctx.allocate(K_VALUE_SIZE, K_VALUE_ALLOC_SIZE);
  if (!ctx.isKVM) ctx.nullCheck(variant);
  if (isCompact) return variant;
  ctx.store("i32", variant, K_VALUE_KIND_OFFSET, K_VALUE_KIND_VARIANT);
  ctx.store("ptr", variant, K_VALUE_RT_OFFSET, "%rt");
  ctx.store("ptr", variant, K_VALUE_VARIANT_TAG_OFFSET, label.pointer);
  ctx.store("i64", variant, K_VALUE_VARIANT_TAG_LENGTH_OFFSET, label.length);
  ctx.store("ptr", variant, K_VALUE_VARIANT_PAYLOAD_OFFSET, payload);
  return variant;
}

export function lowerProductGetAt(ctx, input, edgeIndex) {
  const nonNullBlock = ctx.blockName("product_non_null");
  const productBlock = ctx.blockName("product_kind");
  const fieldBlock = ctx.blockName("product_field");
  if (ctx.isKVM) ctx.blockName("product_fallback"); // not emitted, but later blocks keep their numbers
  const missingBlock = ctx.blockName("product_missing");
  const doneBlock = ctx.blockName("product_done");
  const isMissing = ctx.assign("product_is_missing", `icmp eq ptr ${input}, null`);
  ctx.branch(isMissing, missingBlock, nonNullBlock);

  ctx.startBlock(nonNullBlock);
  const kind = ctx.load("i32", input, K_VALUE_KIND_OFFSET, "product_kind");
  const isProduct = ctx.assign("product_kind_ok", `icmp eq i32 ${kind}, ${K_VALUE_KIND_PRODUCT}`);
  ctx.branch(isProduct, productBlock, missingBlock);

  ctx.startBlock(productBlock);
  const count = ctx.load("i64", input, K_VALUE_PRODUCT_COUNT_OFFSET, "product_count");
  const inRange = ctx.assign("product_index_ok", `icmp ugt i64 ${count}, ${edgeIndex}`);
  ctx.branch(inRange, fieldBlock, missingBlock);

  ctx.startBlock(fieldBlock);
  const fields = ctx.load("ptr", input, K_VALUE_PRODUCT_FIELDS_OFFSET, "product_fields_ptr");
  const slot = ctx.bytePtr(fields, edgeIndex * K_FIELD_SIZE, "field_slot");
  const value = ctx.load("ptr", slot, K_FIELD_VALUE_OFFSET, "field");
  ctx.jump(doneBlock);

  ctx.startBlock(missingBlock);
  ctx.jump(doneBlock);

  ctx.startBlock(doneBlock);
  return ctx.assign("field_value", `phi ptr [${value}, %${fieldBlock}], [null, %${missingBlock}]`);
}

/** Jump to `matchBlock` if `input` is a variant with the tag `label`, and to `mismatchBlock` if not. */
export function lowerVariantMatchBranch(ctx, input, label, matchBlock, mismatchBlock) {
  const nonNullBlock = ctx.blockName("tag_non_null");
  const variantBlock = ctx.blockName("tag_variant");
  const lengthBlock = ctx.blockName("tag_length");
  const isMissing = ctx.assign("tag_is_missing", `icmp eq ptr ${input}, null`);
  ctx.branch(isMissing, mismatchBlock, nonNullBlock);

  ctx.startBlock(nonNullBlock);
  const kind = ctx.load("i32", input, K_VALUE_KIND_OFFSET, "tag_kind");
  const isVariant = ctx.assign("tag_kind_ok", `icmp eq i32 ${kind}, ${K_VALUE_KIND_VARIANT}`);
  ctx.branch(isVariant, variantBlock, mismatchBlock);

  ctx.startBlock(variantBlock);
  const tagLength = ctx.load("i64", input, K_VALUE_VARIANT_TAG_LENGTH_OFFSET, "tag_length");
  const lengthMatches = ctx.assign("tag_length_ok", `icmp eq i64 ${tagLength}, ${label.length}`);

  const bytes = Buffer.from(label.text, "utf8");
  if (bytes.length === 0) {
    ctx.branch(lengthMatches, matchBlock, mismatchBlock);
    return;
  }

  ctx.branch(lengthMatches, lengthBlock, mismatchBlock);
  ctx.startBlock(lengthBlock);
  const tagPointer = ctx.load("ptr", input, K_VALUE_VARIANT_TAG_OFFSET, "tag_ptr");

  bytes.forEach((byte, index) => {
    const isLast = index === bytes.length - 1;
    const slot = ctx.bytePtr(tagPointer, index, "tag_byte_ptr");
    const tagByte = ctx.assign("tag_byte", `load i8, ptr ${slot}`);
    const byteMatches = ctx.assign("tag_byte_ok", `icmp eq i8 ${tagByte}, ${byte}`);
    const nextBlock = isLast ? matchBlock : ctx.blockName("tag_byte");
    ctx.branch(byteMatches, nextBlock, mismatchBlock);
    if (!isLast) ctx.startBlock(nextBlock);
  });
}

export function lowerVariantPayload(ctx, input) {
  if (ctx.runtimeMode === "compact") return ctx.assign("payload", `call ptr @k_variant_payload(ptr ${input})`);
  return ctx.load("ptr", input, K_VALUE_VARIANT_PAYLOAD_OFFSET, "payload");
}

export function lowerRtMark(ctx) {
  const block = ctx.load("ptr", "%rt", K_RT_BLOCKS_OFFSET, "mark_block");
  const hasBlock = ctx.assign("mark_has_block", `icmp ne ptr ${block}, null`);
  const loadBlock = ctx.blockName("mark_load");
  const emptyBlock = ctx.blockName("mark_empty");
  const doneBlock = ctx.blockName("mark_done");
  ctx.branch(hasBlock, loadBlock, emptyBlock);

  ctx.startBlock(loadBlock);
  const usedValue = ctx.load("i64", block, K_ARENA_BLOCK_USED_OFFSET, "mark_used_value");
  ctx.jump(doneBlock);

  ctx.startBlock(emptyBlock);
  ctx.jump(doneBlock);

  ctx.startBlock(doneBlock);
  const used = ctx.assign("mark_used", `phi i64 [${usedValue}, %${loadBlock}], [0, %${emptyBlock}]`);
  const partial = ctx.assign("mark", `insertvalue %k_rt_mark undef, ptr ${block}, 0`);
  const aggregate = ctx.assign("mark", `insertvalue %k_rt_mark ${partial}, i64 ${used}, 1`);
  return { aggregate, block, used };
}

export function lowerRtRewind(ctx, mark) {
  const currentBlock = ctx.load("ptr", "%rt", K_RT_BLOCKS_OFFSET, "rewind_block");
  const hasMark = ctx.assign("rewind_has_mark", `icmp ne ptr ${mark.block}, null`);
  const sameBlock = ctx.assign("rewind_same_block", `icmp eq ptr ${currentBlock}, ${mark.block}`);
  const isFast = ctx.assign("rewind_fast_ok", `and i1 ${hasMark}, ${sameBlock}`);
  const fastBlock = ctx.blockName("rewind_fast");
  const slowBlock = ctx.blockName("rewind_slow");
  const doneBlock = ctx.blockName("rewind_done");
  ctx.branch(isFast, fastBlock, slowBlock);

  ctx.startBlock(fastBlock);
  ctx.store("i64", currentBlock, K_ARENA_BLOCK_USED_OFFSET, mark.used);
  ctx.store("ptr", "%rt", K_RT_UNIT_CACHE_OFFSET, "null");
  ctx.store("ptr", "%rt", K_RT_BIT0_CACHE_OFFSET, "null");
  ctx.store("ptr", "%rt", K_RT_BIT1_CACHE_OFFSET, "null");
  ctx.jump(doneBlock);

  ctx.startBlock(slowBlock);
  ctx.emit(`call void @k_rt_rewind(ptr %rt, %k_rt_mark ${mark.aggregate})`);
  ctx.jump(doneBlock);

  ctx.startBlock(doneBlock);
}

// ---------------------------------------------------------------------------
// Lowering of kVM functions
// ---------------------------------------------------------------------------

const FAIL_BLOCK = "func_fail";
const TAIL_LOOP_BLOCK = "tail_loop";
const TAIL_INPUT_SLOT = "%tail_input_slot";
const TAIL_MARK_SLOT = "%tail_mark_slot";

const FLOAT64_OPS = { float64_add: "fadd", float64_sub: "fsub", float64_mul: "fmul", float64_div: "fdiv" };
const INT32_OPS = {
  int32_add: "add",
  int32_sub: "sub",
  int32_mul: "mul",
  int32_div: "sdiv",
  int32_mod: "srem",
  int32_bit_and: "and",
  int32_bit_or: "or",
  int32_bit_xor: "xor",
  int32_bit_shl: "shl",
  int32_bit_shr: "ashr"
};
const INT32_CONDITIONS = { int32_eq: "eq", int32_lt: "slt", int32_gt: "sgt" };

function cleanReg(r) {
  if (!r) return "";
  return String(r).replace(/^[%$]/, "");
}

class KVMFunctionBuilder extends FunctionBuilder {
  allocate(size) {
    return this.assign("alloc", `call ptr @k_rt_alloc(ptr %rt, i64 ${size})`);
  }

  nullCheck(value) {
    const isMissing = this.assign("missing", `icmp eq ptr ${value}, null`);
    const okBlock = this.blockName("nonnull");
    this.branch(isMissing, FAIL_BLOCK, okBlock);
    this.startBlock(okBlock);
  }
}

/** Compact the arena before a tail call when it has grown past the mark of the last compaction. */
function lowerRtCompact(ctx, value) {
  const markField = (prefix, index) =>
    ctx.assign(prefix, `getelementptr inbounds %k_rt_tail_mark, ptr ${TAIL_MARK_SLOT}, i32 0, i32 1, i32 ${index}`);
  const curBlock = ctx.load("ptr", "%rt", K_RT_BLOCKS_OFFSET, "cur_block");
  const hasBlock = ctx.assign("has_block", `icmp ne ptr ${curBlock}, null`);
  const markBlock = ctx.assign("mark_block", `load ptr, ptr ${markField("mark_block_ptr", 0)}`);
  const isOtherBlock = ctx.assign("diff_block", `icmp ne ptr ${curBlock}, ${markBlock}`);
  const needCheck = ctx.assign("need_growth_check", `and i1 ${hasBlock}, ${isOtherBlock}`);

  const checkGrowthBlock = ctx.blockName("check_growth");
  const doCompactBlock = ctx.blockName("do_compact");
  const doneBlock = ctx.blockName("compact_done");
  ctx.branch(needCheck, doCompactBlock, checkGrowthBlock);

  ctx.startBlock(checkGrowthBlock);
  const stillHasBlock = ctx.assign("check_has_block", `icmp ne ptr ${curBlock}, null`);
  const loadGrowthBlock = ctx.blockName("load_growth");
  ctx.branch(stillHasBlock, loadGrowthBlock, doneBlock);

  ctx.startBlock(loadGrowthBlock);
  const curUsed = ctx.load("i64", curBlock, K_ARENA_BLOCK_USED_OFFSET, "cur_used");
  const markUsed = ctx.assign("mark_used", `load i64, ptr ${markField("mark_used_ptr", 1)}`);
  const growth = ctx.assign("arena_growth", `sub i64 ${curUsed}, ${markUsed}`);
  const isTooLarge = ctx.assign("thresh_exceeded", `icmp ugt i64 ${growth}, 4194304`);
  ctx.branch(isTooLarge, doCompactBlock, doneBlock);

  ctx.startBlock(doCompactBlock);
  const compacted = ctx.assign("compacted", `call ptr @k_rt_compact(ptr %rt, ptr ${value}, ptr ${TAIL_MARK_SLOT})`);
  ctx.jump(doneBlock);

  ctx.startBlock(doneBlock);
  return ctx.assign(
    "compact_res",
    `phi ptr [${value}, %${checkGrowthBlock}], [${value}, %${loadGrowthBlock}], [${compacted}, %${doCompactBlock}]`
  );
}

function enterTailLoop(ctx) {
  ctx.emit(`${TAIL_INPUT_SLOT} = alloca ptr`);
  ctx.emit(`${TAIL_MARK_SLOT} = alloca %k_rt_tail_mark`);
  ctx.emit(`store ptr %input, ptr ${TAIL_INPUT_SLOT}`);
  const mark = ctx.assign("init_mark", "call %k_rt_mark @k_rt_mark(ptr %rt)");
  const baseMarkPtr = ctx.tempName("base_mark_ptr");
  const lastMarkPtr = ctx.tempName("last_mark_ptr");
  [baseMarkPtr, lastMarkPtr].forEach((pointer, index) => {
    ctx.emit(`${pointer} = getelementptr inbounds %k_rt_tail_mark, ptr ${TAIL_MARK_SLOT}, i32 0, i32 ${index}`);
    ctx.emit(`store %k_rt_mark ${mark}, ptr ${pointer}`);
  });
  ctx.jump(TAIL_LOOP_BLOCK);
  ctx.startBlock(TAIL_LOOP_BLOCK);
  ctx.emit(`%tail_input = load ptr, ptr ${TAIL_INPUT_SLOT}`);
}

function repeatTailLoop(ctx, value) {
  const compacted = lowerRtCompact(ctx, value);
  ctx.emit(`store ptr ${compacted}, ptr ${TAIL_INPUT_SLOT}`);
  ctx.jump(TAIL_LOOP_BLOCK);
}

/** Handle a callee that asks for a tail call: start over with its value, or hand it on to the caller. */
function lowerCalleeTail(ctx, callResult, prefix) {
  if (ctx.catchTail) {
    repeatTailLoop(ctx, ctx.assign(prefix, `extractvalue %k_result ${callResult}, 1`));
  } else {
    ctx.emit(`ret %k_result ${callResult}`);
  }
}

/** Call `symbol` and return its value, unless it fails. */
function lowerCall(ctx, symbol, input, prefix) {
  const callResult = ctx.assign("call", `call %k_result ${symbol}(ptr %rt, ptr ${input})`);
  const status = ctx.assign("status", `extractvalue %k_result ${callResult}, 0`);
  const isFailed = ctx.assign("failed", `icmp ne i32 ${status}, 0`);
  const okBlock = ctx.blockName("ok");
  const failedBlock = ctx.blockName("failed");
  ctx.branch(isFailed, failedBlock, okBlock);

  ctx.startBlock(failedBlock);
  const isTail = ctx.assign("is_tail", `icmp eq i32 ${status}, 2`);
  const tailBlock = ctx.blockName("tail_return");
  const reallyFailedBlock = ctx.blockName("really_failed");
  ctx.branch(isTail, tailBlock, reallyFailedBlock);

  ctx.startBlock(tailBlock);
  lowerCalleeTail(ctx, callResult, "tail_arg");

  ctx.startBlock(reallyFailedBlock);
  ctx.jump(FAIL_BLOCK);

  ctx.startBlock(okBlock);
  return ctx.assign(prefix, `extractvalue %k_result ${callResult}, 1`);
}

function sameFuncName(a, b) {
  if (!a || !b) return false;
  const baseName = (name) => cleanReg(name).replace(/^@/, "");
  return a === b || baseName(a) === baseName(b);
}

/** Whether the instructions from `startIndex` on do nothing but return the value of `valueReg`. */
function tailValueAfter(insts, startIndex, valueReg) {
  let current = cleanReg(valueReg);
  for (const inst of insts.slice(startIndex)) {
    if (cleanReg(inst.src) !== current) return false;
    if (inst.op === "return") return true;
    if (inst.op !== "guard_pattern" && inst.op !== "guard_code" && inst.op !== "id") return false;
    current = cleanReg(inst.dest);
  }
  return false;
}

function isSelfTailCall(insts, index, funcName) {
  const inst = insts[index];
  return inst.op === "call" && sameFuncName(inst.func, funcName) && tailValueAfter(insts, index + 1, inst.dest);
}

function hasSelfTailCall(insts, funcName) {
  if (!Array.isArray(insts) || !funcName) return false;
  return insts.some((inst, i) =>
    isSelfTailCall(insts, i, funcName) ||
    (inst.op === "union" && inst.branches?.length > 0 && tailValueAfter(insts, i + 1, inst.dest) &&
      hasSelfTailCall(inst.branches.at(-1).body, funcName))
  );
}

/** Edges of the root of `pattern` if it is a product. */
function productEdges(pattern) {
  const [kind, edges] = (Array.isArray(pattern) && pattern[0]) || [];
  return (kind === "open-product" || kind === "closed-product") && Array.isArray(edges) ? edges : [];
}

/** Names of the functions that `insts` calls. */
function calledFunctions(insts) {
  if (!Array.isArray(insts)) return [];
  return insts.flatMap((inst) => [
    ...(inst.op === "call" ? [inst.func] : []),
    ...(inst.branches || []).flatMap((branch) => calledFunctions(branch.body))
  ]);
}

export function compileKVMModuleToLLVM(entryName, kvmProgram, options = {}) {
  const functions = kvmProgram.functions || (typeof kvmProgram === "object" && !Array.isArray(kvmProgram) ? kvmProgram : null);
  if (!functions) throw new Error("Expected .kvm input to contain functions");

  const entry = entryName || kvmProgram.entry || "__main__";
  if (!functions[entry]) throw new Error(`kVM entry function '${entry}' not found in program`);

  // The set grows while it is walked: every function that the entry can reach, breadth first
  const reached = new Set([entry]);
  const functionNames = new Map();
  for (const name of reached) {
    functionNames.set(name, name === entry ? "@k_main" : `@k_rel_${llvmIdentifier(name)}_${functionNames.size - 1}`);
    for (const callee of calledFunctions(functions[name]?.body)) reached.add(callee);
  }

  const moduleCtx = {
    labels: new Map(),
    functionNames,
    runtimeMode: options.runtimeMode || "fast",
    isKVM: true,
    counters: { temp: 0, block: 0 },
    armIndex: 0,
    unionExprIndex: 0,
    syntheticFunctions: []
  };
  const functionBodies = [...functionNames].flatMap(([name, symbol]) =>
    lowerKVMFunction(functions[name], symbol, name, moduleCtx, name === entry ? "" : "internal", name)
  );

  return llvmModuleText({
    title: "k-llvm prototype artifact (via kVM)",
    relation: options.relation || kvmProgram.relation || entry,
    symbol: options.symbol,
    labels: moduleCtx.labels,
    declarations: runtimeDeclarations(),
    functions: [...moduleCtx.syntheticFunctions, ...functionBodies]
  });
}

/** Lines of the LLVM function for `kvmFunc`; a tail call of `tailRef` becomes a loop or a tail result. */
function lowerKVMFunction(kvmFunc, symbol, funcName, moduleCtx, linkage, tailRef) {
  const ctx = new KVMFunctionBuilder(moduleCtx);
  ctx.catchTail = hasSelfTailCall(kvmFunc.body, tailRef) && sameFuncName(funcName, tailRef);
  if (ctx.catchTail) enterTailLoop(ctx);

  const lowerSynthetic = (name, inputPattern, body, bodyTailRef) => {
    const lines = lowerKVMFunction({ inputPattern, body }, `@k_${name}`, name, moduleCtx, "internal", bodyTailRef);
    moduleCtx.syntheticFunctions.push(...lines);
    return `@k_${name}`;
  };

  function lowerProduct(inst, regs, patterns) {
    const src = cleanReg(inst.src);
    const fieldValues = [];
    for (const [index, branch] of inst.branches.entries()) {
      const branchResult = cleanReg(ctx.tempName(`f${index}_val`));
      const branchBlock = ctx.blockName(`field_${index}`);
      const branchDone = ctx.blockName(`field_${index}_done`);
      ctx.jump(branchBlock);
      ctx.startBlock(branchBlock);

      const branchRegs = new Map(regs).set("in", regs.get(src) || regs.get("in"));
      const branchPatterns = new Map(patterns).set("in", patterns.get(src));
      compileInstList(branch.body, branchRegs, branchPatterns, { result: branchResult, nextBlock: branchDone });
      if (!branchRegs.has(branchResult)) return null;

      ctx.startBlock(branchDone);
      fieldValues.push({ label: branch.label, value: branchRegs.get(branchResult) });
    }

    const { product, fields } = lowerRawProduct(ctx, fieldValues.length);
    const order = new Map(productEdges(inst.pattern).map(([label], index) => [label, index]));
    const rank = ({ label }) => order.get(label) ?? 999999;
    fieldValues.sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));
    fieldValues.forEach(({ label, value }, index) => storeField(ctx, fields, index, ctx.labelRef(label), value));
    return product;
  }

  /** Try the branches of a top-level union in turn, each in a function of its own. */
  function lowerUnionArms(inst, input, inputPattern, isTail) {
    const mark = lowerRtMark(ctx);
    const unionDone = ctx.blockName("union_done");
    const phiSources = inst.branches.map((branch, index) => {
      const isLast = index === inst.branches.length - 1;
      const armName = `union_arm_${moduleCtx.armIndex++}`;
      const armSymbol = lowerSynthetic(armName, inputPattern, branch.body, isLast && isTail ? tailRef : null);

      const armCall = ctx.assign("call", `call %k_result ${armSymbol}(ptr %rt, ptr ${input})`);
      const status = ctx.tempName("status");
      const isOk = ctx.tempName("ok");
      const isTailStatus = ctx.tempName("is_tail");
      const tailBlock = ctx.blockName("arm_tail");
      const nonTailBlock = ctx.blockName("arm_nontail");
      const okBlock = ctx.blockName("arm_ok");
      const failBlock = isLast ? FAIL_BLOCK : ctx.blockName("arm_fail");
      ctx.emit(`${status} = extractvalue %k_result ${armCall}, 0`);
      ctx.emit(`${isTailStatus} = icmp eq i32 ${status}, 2`);
      ctx.branch(isTailStatus, tailBlock, nonTailBlock);

      ctx.startBlock(tailBlock);
      lowerCalleeTail(ctx, armCall, "arm_tail_arg");

      ctx.startBlock(nonTailBlock);
      ctx.emit(`${isOk} = icmp eq i32 ${status}, 0`);
      ctx.branch(isOk, okBlock, failBlock);

      ctx.startBlock(okBlock);
      const armValue = ctx.assign("arm_val", `extractvalue %k_result ${armCall}, 1`);
      ctx.jump(unionDone);

      if (!isLast) {
        ctx.startBlock(failBlock);
        lowerRtRewind(ctx, mark);
      }
      return `[${armValue}, %${okBlock}]`;
    });

    ctx.startBlock(unionDone);
    return ctx.assign("union_res", `phi ptr ${phiSources.join(", ")}`);
  }

  /**
   * Compile `insts` with the values and patterns of the registers in `regs` and `patterns`. The body of
   * a product field has a `field`: its value goes to the register `field.result`, then to `field.nextBlock`.
   */
  function compileInstList(insts, regs, patterns, field = null) {
    const getReg = (r) => regs.get(cleanReg(r)) || regs.get("in");

    for (let i = 0; i < insts.length; i++) {
      const inst = insts[i];
      const src = cleanReg(inst.src);
      const dest = cleanReg(inst.dest);
      switch (inst.op) {
        case "guard_pattern":
        case "guard_code":
        case "id": {
          regs.set(dest, getReg(src));
          const pattern = inst.pattern || patterns.get(src);
          if (pattern) patterns.set(dest, pattern);
          break;
        }
        case "fail":
          ctx.jump(FAIL_BLOCK);
          return;
        case "return":
          if (field) {
            regs.set(field.result, getReg(src));
            ctx.jump(field.nextBlock);
          } else {
            ctx.returnResult(0, getReg(src));
          }
          return;
        case "project_field": {
          const input = getReg(src);
          ctx.nullCheck(input);
          const srcPattern = patterns.get(src) || (src === "in" ? kvmFunc.inputPattern : null);
          const edgeIndex = productEdges(srcPattern).findIndex(([label]) => label === inst.label);
          const label = ctx.labelRef(inst.label);
          const value = edgeIndex >= 0 && ctx.runtimeMode !== "compact"
            ? lowerProductGetAt(ctx, input, edgeIndex)
            : ctx.assign("field", `call ptr @k_product_get_n(ptr ${input}, ptr ${label.pointer}, i64 ${label.length})`);
          ctx.nullCheck(value);
          regs.set(dest, value);
          if (inst.pattern) patterns.set(dest, inst.pattern);
          break;
        }
        case "project_variant": {
          const input = getReg(src);
          ctx.nullCheck(input);
          const label = ctx.labelRef(inst.tag);
          const matchBlock = ctx.blockName("tag_match");
          const mismatchBlock = ctx.blockName("tag_mismatch");
          if (ctx.runtimeMode === "compact") {
            const compare = ctx.assign(
              "tagcmp", `call i32 @k_variant_tag_matches(ptr ${input}, ptr ${label.pointer}, i64 ${label.length})`
            );
            ctx.branch(ctx.assign("tagmatch", `icmp ne i32 ${compare}, 0`), matchBlock, mismatchBlock);
          } else {
            lowerVariantMatchBranch(ctx, input, label, matchBlock, mismatchBlock);
          }
          ctx.startBlock(mismatchBlock);
          ctx.jump(FAIL_BLOCK);
          ctx.startBlock(matchBlock);
          const payload = lowerVariantPayload(ctx, input);
          ctx.nullCheck(payload);
          regs.set(dest, payload);
          if (inst.pattern) patterns.set(dest, inst.pattern);
          break;
        }
        case "make_variant":
          regs.set(dest, lowerRawVariant(ctx, inst.tag, getReg(src)));
          break;
        case "call":
          if (!field && isSelfTailCall(insts, i, tailRef)) {
            if (ctx.catchTail) repeatTailLoop(ctx, getReg(src));
            else ctx.returnResult(2, getReg(src), "tail_");
            return;
          }
          regs.set(dest, lowerCall(ctx, ctx.functionNames.get(inst.func), getReg(src), "call_val"));
          break;
        case "call_intrinsic":
          regs.set(dest, lowerIntrinsicCall(ctx, inst.intrinsic || inst.name, getReg(src)));
          break;
        case "product": {
          const product = lowerProduct(inst, regs, patterns);
          if (product === null) break;
          regs.set(dest, product);
          if (inst.pattern) patterns.set(dest, inst.pattern);
          break;
        }
        case "union": {
          const input = getReg(src);
          const inputPattern = patterns.get(src) || null;
          if (field) {
            const body = [
              { op: "id", dest: "%v0", src: "%in" },
              { ...inst, dest: "%v1", src: "%v0" },
              { op: "return", src: "%v1" }
            ];
            const helper = lowerSynthetic(`union_expr_${moduleCtx.unionExprIndex++}`, inputPattern, body, null);
            regs.set(dest, lowerCall(ctx, helper, input, "union_value"));
          } else {
            regs.set(dest, lowerUnionArms(inst, input, inputPattern, tailValueAfter(insts, i + 1, inst.dest)));
          }
          break;
        }
        default:
          throw new Error(`Unsupported kVM instruction in LLVM backend: ${inst.op}`);
      }
    }
  }

  const rootPatterns = new Map(Array.isArray(kvmFunc.inputPattern) ? [["in", kvmFunc.inputPattern]] : []);
  compileInstList(kvmFunc.body, new Map([["in", ctx.catchTail ? "%tail_input" : "%input"]]), rootPatterns);

  ctx.startBlock(FAIL_BLOCK);
  ctx.returnResult(1, "null", "fail_");
  return llvmFunctionLines(symbol, ctx, linkage);
}

function lowerIntrinsicCall(ctx, name, input) {
  if (!isIntrinsic(name)) {
    throw unsupportedIntrinsic("LLVM kVM compiler", name);
  }

  const lowerOperands = () => [lowerProductGetAt(ctx, input, 0), lowerProductGetAt(ctx, input, 1)];
  /** Store `value` in a new cell and wrap it in the variant `tag`. */
  const box = (type, size, tag, value) => {
    const payload = ctx.allocate(size);
    ctx.emit(`store ${type} ${value}, ptr ${payload}`);
    return lowerRawVariant(ctx, tag, payload);
  };

  if (name.startsWith("float64_")) {
    const payload = ctx.load("ptr", input, K_VALUE_VARIANT_PAYLOAD_OFFSET, "f64_payload");
    const value = ctx.assign("f64", `load double, ptr ${payload}`);
    if (name === "float64_neg") return box("double", 8, "Float64", ctx.assign("f64_neg", `fneg double ${value}`));
    if (FLOAT64_OPS[name]) {
      const [left, right] = lowerOperands();
      const leftRaw = ctx.load("ptr", left, K_VALUE_VARIANT_PAYLOAD_OFFSET, "f64_lpayload");
      const rightRaw = ctx.load("ptr", right, K_VALUE_VARIANT_PAYLOAD_OFFSET, "f64_rpayload");
      const leftValue = ctx.assign("f64_l", `load double, ptr ${leftRaw}`);
      const rightValue = ctx.assign("f64_r", `load double, ptr ${rightRaw}`);
      const result = ctx.assign("f64_res", `${FLOAT64_OPS[name]} double ${leftValue}, ${rightValue}`);
      return box("double", 8, "Float64", result);
    }
  }

  if (INT32_OPS[name] || INT32_CONDITIONS[name]) {
    const [left, right] = lowerOperands();
    const leftValue = ctx.load("i32", left, K_VALUE_VARIANT_PAYLOAD_OFFSET, "i32_l");
    const rightValue = ctx.load("i32", right, K_VALUE_VARIANT_PAYLOAD_OFFSET, "i32_r");
    if (INT32_OPS[name]) {
      return box("i32", 4, "Int32", ctx.assign("i32_res", `${INT32_OPS[name]} i32 ${leftValue}, ${rightValue}`));
    }
    return lowerBoxBool(ctx, ctx.assign("i32_cmp", `icmp ${INT32_CONDITIONS[name]} i32 ${leftValue}, ${rightValue}`));
  }

  throw unsupportedIntrinsic("LLVM kVM compiler", name);
}

function lowerBoxBool(ctx, condition) {
  const trueBlock = ctx.blockName("bool_true");
  const falseBlock = ctx.blockName("bool_false");
  const doneBlock = ctx.blockName("bool_done");

  ctx.branch(condition, trueBlock, falseBlock);
  ctx.startBlock(trueBlock);
  const trueValue = ctx.assign("true_val", "call ptr @k_bit1(ptr %rt)");
  ctx.jump(doneBlock);

  ctx.startBlock(falseBlock);
  const falseValue = ctx.assign("false_val", "call ptr @k_bit0(ptr %rt)");
  ctx.jump(doneBlock);

  ctx.startBlock(doneBlock);
  return ctx.assign("bool_res", `phi ptr [${trueValue}, %${trueBlock}], [${falseValue}, %${falseBlock}]`);
}
