import {
  exportPatternGraph,
  lowerToKVM,
  patternToPropertyList
} from "@fraczak/k/backend-api.mjs";

// Ids count from 1, in order of first use.
const tagIds = new Map();
const funcIds = new Map();

function idOf(ids, name) {
  if (!ids.has(name)) ids.set(name, ids.size + 1);
  return ids.get(name);
}

function nameOf(ids, wanted) {
  return [...ids].find(([, id]) => id === wanted)?.[0] ?? null;
}

function getTagId(tag) {
  return idOf(tagIds, tag);
}
function getTagFromId(tagId) {
  return nameOf(tagIds, tagId);
}
function getTagEntries() {
  return [...tagIds].map(([tag, id]) => ({ tag, id }));
}
function resetTagIds() {
  tagIds.clear();
}
function getFuncNameFromId(id) {
  return nameOf(funcIds, id);
}

const COPY_OPS = new Set(["guard_pattern", "guard_code", "id"]);
const TAIL_LOOP = "$tail_loop";

function cleanReg(reg) {
  return reg.replace("%", "").replace("$", "");
}

// A copy of `insts` in which the registers of every branch have names of their own.
function renameRegisters(insts, prefix = "") {
  const rename = (reg) => reg && reg !== "%in" ? reg.replace(/^[%$]/, `$&${prefix}`) : reg;
  return insts.map((inst) => ({
    ...inst,
    dest: rename(inst.dest),
    src: rename(inst.src),
    branches: inst.branches?.map(({ label, body }, i) => ({
      label,
      body: renameRegisters(body, `${prefix}b${i}_`)
    }))
  }));
}

function productEdges(pattern) {
  const [kind, edges] = pattern?.[0] ?? [];
  return (kind === "open-product" || kind === "closed-product") && Array.isArray(edges) ? edges : null;
}

// Allocates an object of `size` bytes in `dest`. `words` lists the offset and the value of each word after the size.
function allocObject(dest, size, words) {
  return [
    `i32.const ${size}`,
    "call $alloc",
    `local.set $${dest}`,
    ...[[0, `i32.const ${size}`], ...words].flatMap(([offset, value]) => [
      `local.get $${dest}`,
      value,
      `i32.store offset=${offset}`
    ])
  ];
}

// Allocates a product in `dest` from the locals that hold its fields.
function allocProduct(dest, fields) {
  const values = 8 + 4 * fields.length;
  return allocObject(dest, 8 + 8 * fields.length, [
    [4, `i32.const ${fields.length}`],
    ...fields.flatMap(({ label, local }, i) => [
      [8 + 4 * i, `i32.const ${getTagId(label)}`],
      [values + 4 * i, `local.get $${local}`]
    ])
  ]);
}

// Frees what the loop allocated, except the values in `locals`, when it is more than 1MB.
function compactArena(locals) {
  return [
    ";; compact if arena growth exceeds 1MB",
    "global.get $arena_free",
    "local.get $tail_loop_mark",
    "i32.sub",
    "i32.const 1048576",
    "i32.gt_u",
    "if",
    "  call $compact_start",
    ...locals.flatMap((local) => [
      `  local.get $${local}`,
      "  local.get $tail_loop_mark",
      "  call $compact_obj",
      `  local.set $${local}`
    ]),
    "  local.get $tail_loop_mark",
    "  call $compact_finish",
    "  global.get $arena_free",
    "  local.set $tail_loop_mark",
    "end"
  ];
}

export function lowerToWasm(relDef, name, options = {}) {
  const kvmFunc = relDef.body ? relDef : lowerToKVM(relDef, name, options);
  const body = renameRegisters(kvmFunc.body);
  const typePatternGraph = relDef.typePatternGraph || kvmFunc.typePatternGraph;
  const kvmProgram = options.kvmProgram || {};

  const registerPatterns = new Map();
  const setPattern = (reg, pattern) => {
    if (Array.isArray(pattern)) registerPatterns.set(reg, pattern);
  };
  setPattern("in", kvmFunc.inputPattern);

  const inputFields = (productEdges(kvmFunc.inputPattern) || [])
    .map(([label], index) => ({ label, index, local: `tail_in_${index}` }));
  const inputFieldByLabel = new Map(inputFields.map((field) => [field.label, field]));

  const registers = new Set(["call_val", "call_ok"]);
  const collectRegisters = (insts) => {
    for (const { dest, src, branches = [] } of insts) {
      for (const reg of [dest, src]) {
        if (reg?.startsWith("%")) registers.add(cleanReg(reg));
      }
      for (const branch of branches) collectRegisters(branch.body);
    }
  };
  collectRegisters(body);
  for (const { local } of inputFields) registers.add(local);
  registers.add("tail_loop_mark");

  let nextUnionId = 0;

  // `%in` of a branch is register `input` of the function.
  function sourceReg(inst, input) {
    const reg = cleanReg(inst.src);
    return reg === "in" ? input : reg;
  }

  // The position of a field in its product type, or -1 when that is not known.
  function fieldHint(inst, src) {
    try {
      let edges = productEdges(registerPatterns.get(src));
      const patternId = inst.exp?.patterns?.[0];
      if (!edges && typePatternGraph && patternId != null) {
        const root = typePatternGraph.find(patternId);
        edges = patternToPropertyList(exportPatternGraph(typePatternGraph, root))[0][1];
      }
      return edges.findIndex(([label]) => label === inst.label);
    } catch {
      return -1;
    }
  }

  // The index of the instruction that uses the value of `reg`, after any copies of it, or -1.
  function findUse(insts, index, reg, input) {
    for (; index < insts.length; index++) {
      const inst = insts[index];
      if (!inst.src || sourceReg(inst, input) !== reg) return -1;
      if (!COPY_OPS.has(inst.op)) return index;
      reg = cleanReg(inst.dest);
    }
    return -1;
  }

  // Whether the function returns the value of `reg` as it is.
  function isTailValue(insts, index, reg, { input, isTail }) {
    return isTail && insts[findUse(insts, index, reg, input)]?.op === "return";
  }

  // Whether the value of `reg` becomes the input of a tail call of the function itself.
  function feedsSelfTailCall(insts, index, reg, scope) {
    if (options.trace || inputFields.length === 0) return false;
    const use = findUse(insts, index, reg, scope.input);
    const inst = insts[use];
    if (inst?.op === "call" && inst.func === name) {
      return isTailValue(insts, use + 1, cleanReg(inst.dest), scope);
    }
    return inst?.op === "return" && scope.feedsTailCall;
  }

  function initInputProductLocals() {
    return inputFields.flatMap(({ label, index, local }) => [
      `    ;; cache input field ${label} in $${local}`,
      "    local.get $in",
      `    i32.const ${getTagId(label)}`,
      `    i32.const ${index}`,
      "    call $product_get",
      `    local.set $${local}`
    ]).join("\n");
  }

  // `scope` tells what `%in`, a return and a failure mean here, which registers hold the input of the function,
  // and whether the returned value is the result of the function or the input of its next tail call.
  function compileInstructions(insts, scope) {
    const { input, returnTarget, failTarget, inputAliases } = scope;
    const lines = [];
    const emit = (...code) => {
      for (const line of code) lines.push(`    ${line}`);
    };
    const failure = failTarget ? [`br ${failTarget}`] : ["i32.const 0", "i32.const 0", "return"];
    const failIf = (...condition) => {
      emit(...condition, "if", ...failure.map((line) => `  ${line}`), "end");
    };
    const compileBranch = (branch, target, changes) => {
      lines.push(compileInstructions(branch.body, {
        ...scope,
        returnTarget: target,
        inputAliases: new Set(inputAliases),
        isTail: false,
        feedsTailCall: false,
        ...changes
      }));
    };
    // The register that holds the value of `src`; the input product is built from its cached fields.
    const materialize = (src) => {
      if (!inputAliases.has(src) || inputFields.length === 0) return src;
      const dest = `${src}_materialized`;
      registers.add(dest);
      emit(`;; materialize cached input product into $${dest}`, ...allocProduct(dest, inputFields));
      return dest;
    };

    for (let index = 0; index < insts.length; index++) {
      const inst = insts[index];
      switch (inst.op) {
        case "guard_pattern":
        case "guard_code":
        case "id": {
          const dest = cleanReg(inst.dest);
          const src = sourceReg(inst, input);
          emit(`local.get $${src}`, `local.set $${dest}`);
          setPattern(dest, inst.pattern || registerPatterns.get(src));
          if (inputAliases.has(src)) {
            inputAliases.add(dest);
          } else {
            inputAliases.delete(dest);
          }
          break;
        }
        case "fail": {
          emit(...failure);
          break;
        }
        case "return": {
          const src = sourceReg(inst, input);
          emit(`local.get $${materialize(src)}`);
          if (returnTarget) {
            emit(`local.set $${returnTarget}`);
            setPattern(returnTarget, registerPatterns.get(src));
          } else {
            emit("i32.const 1", "return");
          }
          break;
        }
        case "project_field": {
          const dest = cleanReg(inst.dest);
          const src = sourceReg(inst, input);
          const inputField = inputAliases.has(src) ? inputFieldByLabel.get(inst.label) : null;

          if (inputField) {
            emit(
              `;; project cached input field ${inst.label} from $${inputField.local} to $${dest}`,
              `local.get $${inputField.local}`,
              `local.set $${dest}`
            );
          } else {
            const hint = fieldHint(inst, src);
            const tagId = getTagId(inst.label);
            emit(
              `;; project_field ${inst.label} (tagId ${tagId}, hint ${hint}) from $${src} to $${dest}`,
              `local.get $${src}`,
              `i32.const ${tagId}`,
              `i32.const ${hint}`,
              "call $product_get",
              `local.set $${dest}`
            );
            failIf(`local.get $${dest}`, "i32.eqz");
          }
          setPattern(dest, inst.pattern);
          break;
        }
        case "product": {
          const dest = cleanReg(inst.dest);
          const src = sourceReg(inst, input);
          const tailCall = feedsSelfTailCall(insts, index + 1, dest, scope);
          const branches = [...inst.branches].sort((a, b) => {
            if (a.label < b.label) return -1;
            if (a.label > b.label) return 1;
            return 0;
          });

          emit(`;; product creation for $${dest}`);
          if (tailCall && branches.length !== inputFields.length) {
            throw new Error(`Wasm compiler: tail-call ${name} input product field count mismatch`);
          }
          const fields = branches.map((branch, i) => {
            const { label } = branch;
            if (tailCall && !inputFieldByLabel.has(label)) {
              throw new Error(`Wasm compiler: tail-call ${name} input product is missing field '${label}'`);
            }
            const local = `${dest}_f${i}`;
            registers.add(local);
            emit(tailCall ? `;; tail-call field ${label}` : `;; branch ${i} for field ${label || i}`);
            compileBranch(branch, local, { input: src });
            return { label, local };
          });

          if (tailCall) {
            emit(...compactArena(fields.map(({ local }) => local)));
            for (const { label, local } of fields) {
              emit(`local.get $${local}`, `local.set $${inputFieldByLabel.get(label).local}`);
            }
            emit(`br ${TAIL_LOOP}`);
            return lines.join("\n");
          }

          emit(...allocProduct(dest, fields));
          setPattern(dest, inst.pattern);
          break;
        }
        case "make_variant": {
          const dest = cleanReg(inst.dest);
          const src = sourceReg(inst, input);
          const tagId = getTagId(inst.tag);
          emit(
            `;; make_variant ${inst.tag} (tagId ${tagId})`,
            ...allocObject(dest, 12, [[4, `i32.const ${tagId}`], [8, `local.get $${src}`]])
          );
          setPattern(dest, inst.pattern);
          break;
        }
        case "project_variant": {
          const dest = cleanReg(inst.dest);
          const src = sourceReg(inst, input);
          const tagId = getTagId(inst.tag);
          emit(`;; project_variant ${inst.tag} (tagId ${tagId}) from $${src} to $${dest}`);
          failIf(`local.get $${src}`, "i32.eqz");
          failIf(`local.get $${src}`, "i32.load offset=0", "i32.const 12", "i32.ne");
          failIf(`local.get $${src}`, "i32.load offset=4", `i32.const ${tagId}`, "i32.ne");
          emit(`local.get $${src}`, "i32.load offset=8", `local.set $${dest}`);
          setPattern(dest, inst.pattern);
          break;
        }
        case "union": {
          const dest = cleanReg(inst.dest);
          const src = sourceReg(inst, input);
          const isTail = isTailValue(insts, index + 1, dest, scope);
          const feedsTailCall = feedsSelfTailCall(insts, index + 1, dest, scope);
          const unionId = nextUnionId++;
          const arenaMark = `union_mark_${unionId}`;
          registers.add(arenaMark);

          emit(
            `;; union choice for $${dest}`,
            `(block $union_done_${unionId}`,
            ...inst.branches.map((_, i) => `  (block $b${i}_try_${unionId}`).reverse()
          );
          inst.branches.forEach((branch, i) => {
            const tryLabel = `$b${i}_try_${unionId}`;
            emit("  global.get $arena_free", `  local.set $${arenaMark}`);
            compileBranch(branch, dest, {
              input: src,
              failTarget: tryLabel,
              isTail: isTail && i === inst.branches.length - 1,
              feedsTailCall
            });
            emit(
              `  br $union_done_${unionId}`,
              `  ) ;; end ${tryLabel}`,
              `  local.get $${arenaMark}`,
              "  global.set $arena_free"
            );
          });

          // If we reach here, all branches failed
          emit(...failure.map((line) => `  ${line}`), `) ;; end $union_done_${unionId}`);
          setPattern(dest, inst.pattern);
          break;
        }
        case "call": {
          const dest = cleanReg(inst.dest);
          const src = sourceReg(inst, input);

          if (!options.trace && inst.func === name && isTailValue(insts, index + 1, dest, scope)) {
            emit(`;; tail-call ${inst.func}`);
            const callSrc = materialize(src);
            emit(...compactArena([callSrc]), `local.get $${callSrc}`, "local.set $in");
            lines.push(initInputProductLocals());
            emit(`br ${TAIL_LOOP}`);
            setPattern("in", kvmFunc.inputPattern);
            setPattern(dest, kvmFunc.outputPattern || inst.pattern);
            break;
          }

          emit(`;; call ${inst.func}`);
          if (options.trace) emit(`i32.const ${idOf(funcIds, inst.func)}`);
          const callSrc = materialize(src);
          if (options.trace) emit(`local.get $${callSrc}`, "call $log_call");
          emit(
            `local.get $${callSrc}`,
            `call $${inst.func}`,
            "local.set $call_ok",
            "local.set $call_val"
          );
          if (options.trace) {
            emit(
              `i32.const ${idOf(funcIds, inst.func)}`,
              "local.get $call_val",
              "local.get $call_ok",
              "call $log_ret"
            );
          }
          failIf("local.get $call_ok", "i32.eqz");
          emit("local.get $call_val", `local.set $${dest}`);
          setPattern(dest, kvmProgram[inst.func]?.outputPattern || inst.pattern);
          break;
        }
        case "call_intrinsic": {
          throw new Error(`Wasm compiler: unsupported intrinsic '${inst.symbol}'`);
        }
        default:
          throw new Error(`Wasm compiler: unsupported instruction op '${inst.op}'`);
      }
    }
    return lines.join("\n");
  }

  const bodyWat = compileInstructions(body, {
    input: "in",
    returnTarget: null,
    failTarget: null,
    inputAliases: new Set(["in"]),
    isTail: true,
    feedsTailCall: false
  });
  const inputProductLocalInit = initInputProductLocals();

  const localDecls = Array.from(registers)
    .filter(r => r !== "in")
    .map(r => `    (local $${r} i32)`)
    .join("\n");

  const profWat = options.profile
    ? `      global.get $prof_${name}\n      i64.const 1\n      i64.add\n      global.set $prof_${name}\n`
    : "";

  return `(func $${name} (export "${name}") (param $in i32) (result i32 i32)
${localDecls}
${inputProductLocalInit}
    global.get $arena_free
    local.set $tail_loop_mark
    (loop ${TAIL_LOOP}
${profWat}${bodyWat}
    )
    unreachable
  )`;
}

export { getTagId, getTagFromId, getTagEntries, resetTagIds, getFuncNameFromId };
export default {
  lowerToWasm,
  getTagId,
  getTagFromId,
  getTagEntries,
  resetTagIds,
  getFuncNameFromId
};
