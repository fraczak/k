import { readFileSync } from "node:fs";
import { formatByteArrayWithGuard, getRuntimeHeader } from "./codegen-c.mjs";
import { lowerLiveRelation } from "./live-lower.mjs";

function emitSchemas(nodes) {
  const labels = new Map();
  const types = new Map();
  const intern = (table, value) => {
    if (!table.has(value)) table.set(value, table.size);
    return table.get(value);
  };
  const edges = [];
  const typeIds = [];
  const schemas = nodes.map(node => {
    const offset = edges.length;
    for (const [label, target] of node.edges) edges.push(`  { ${intern(labels, label)}, ${target} }`);
    typeIds.push(node.kind === "opaque" ? intern(types, node.type) : "UINT32_MAX");
    const kind = node.kind === "opaque" ? 2 : node.kind === "closed-union" ? 1 : 0;
    const width = kind === 1 ? Math.ceil(Math.log2(Math.max(1, node.edges.length))) : 0;
    return `  { ${kind}, UREPR_STRUCT, ${width}, 0, 0, 0, 0, 0, ${node.edges.length}, ${offset}, -1 }`;
  });
  return {
    types: [...types.keys()],
    c: [
      `const USchema UVM_SCHEMAS[] = {\n${schemas.join(",\n")}\n};`,
      `const USchemaEdge UVM_SCHEMA_EDGES[] = {\n${edges.join(",\n") || "  { 0, 0 }"}\n};`,
      `const int32_t UVM_NUM_SCHEMAS = ${nodes.length};`,
      `const uint32_t UVM_LIVE_TYPES[] = { ${typeIds.join(", ")} };`
    ].join("\n")
  };
}

function emitNativeManifest(manifest) {
  const encoder = new TextEncoder();
  const data = [];
  function literal(string) {
    const name = `uvm_live_string_${data.length}`;
    data.push(`static const uint8_t ${name}[] = ${formatByteArrayWithGuard(encoder.encode(string), 1)};`);
    return `(const char *)${name}`;
  }
  const json = literal(JSON.stringify(manifest));
  const types = manifest.types.map(literal);
  const contracts = manifest.imports.map(slot => {
    const members = [slot.id, JSON.stringify(slot.input), JSON.stringify(slot.output)].map(literal);
    return `  { ${members.join(", ")}, ${Number(slot.maySuspend)} }`;
  });
  return [
    "#ifndef __wasm__",
    ...data,
    `static const char *const uvm_live_types[] = { ${types.join(", ") || "NULL"} };`,
    `static const UVMLiveContract uvm_live_imports[] = {\n${contracts.join(",\n") || "  { NULL, NULL, NULL, 0 }"}\n};`,
    `const char *uvm_live_manifest(void) { return ${json}; }`,
    `const char *uvm_live_type(uint32_t index) { return index < ${types.length}u ? uvm_live_types[index] : NULL; }`,
    `const UVMLiveContract *uvm_live_contracts(uint32_t *count) { *count = ${contracts.length}u; return uvm_live_imports; }`,
    "#endif"
  ].join("\n");
}

function emitProgram({ nodes, procedures, entry }) {
  const functions = [];
  let nextExpression = 0;
  const routineName = proc => `uvm_live_proc_${proc.index}`;

  function expression(inst) {
    const name = `uvm_live_expr_${nextExpression++}`;
    const children = [];
    const call = (child, arg = "input") => {
      const callee = expression(child);
      children.push(callee);
      return `${callee}(rt, ${arg})`;
    };
    const body = [];
    switch (inst.op) {
      case "identity":
        body.push("return uval_dup(input);");
        break;
      case "fail":
        body.push("return UVAL_FAIL;");
        break;
      case "dot":
        body.push(`return uval_dup(((UHeapNode *)(uintptr_t)input)->fields[${inst.index}]);`);
        break;
      case "div":
        body.push(`return uvm_match(rt, uval_dup(input), ${inst.input}, ${inst.index}u, ${inst.output});`);
        break;
      case "vid":
        body.push(`return uvm_wrap(rt, uval_dup(input), ${inst.output}, 0u);`);
        break;
      case "coerce":
        body.push(`UVal value = ${call(inst.child)};`);
        body.push(inst.child.output == null
          ? "return value;" : `return value ? uvm_coerce(rt, value, ${inst.child.output}, ${inst.output}) : UVAL_FAIL;`);
        break;
      case "call":
      case "foreign": {
        const contract = inst.procedure ?? inst.slot;
        const invoke = inst.op === "call"
          ? `${routineName(contract)}(rt, argument)`
          : `uvm_call_live_import(rt, ${contract.index}u, argument, ${contract.input}, ${contract.output}, 0)`;
        body.push(
          `UVal argument = uvm_coerce(rt, uval_dup(input), ${inst.input}, ${contract.input});`,
          "if (!argument) { rt->live_fault = 1; return UVAL_FAIL; }",
          `UVal result = ${invoke};`,
          "uval_drop(rt, argument);",
          "return result;"
        );
        break;
      }
      case "comp":
        body.push("UVal current = uval_dup(input);");
        for (const [i, step] of inst.steps.entries()) {
          body.push(
            `UVal step_${i} = ${call(step, "current")};`,
            "uval_drop(rt, current);",
            `current = step_${i};`,
            "if (!current || rt->live_fault) { uval_drop(rt, current); return UVAL_FAIL; }"
          );
        }
        body.push("return current;");
        break;
      case "product": {
        const count = inst.fields.length;
        if (!count) {
          body.push("return UVAL_UNIT;");
          break;
        }
        body.push(`UVal fields[${count}] = {0};`);
        for (const [i, { label, value }] of inst.fields.entries()) {
          const index = inst.output == null ? i : nodes[inst.output].edges.findIndex(edge => edge[0] === label);
          body.push(
            `fields[${index}] = ${call(value)};`,
            `if (!fields[${index}] || rt->live_fault) goto failed;`
          );
        }
        if (inst.output != null) body.push(`return uvm_mux(rt, ${inst.output}, ${count}u, fields);`);
        body.push("failed:", `for (uint32_t i = 0; i < ${count}u; i++) uval_drop(rt, fields[i]);`, "return UVAL_FAIL;");
        break;
      }
      case "union":
        for (const [i, arm] of inst.arms.entries()) {
          body.push(
            `UVal arm_${i} = ${call(arm)};`,
            `if (rt->live_fault) { uval_drop(rt, arm_${i}); return UVAL_FAIL; }`,
          );
          if (arm.output != null) {
            body.push(`if (arm_${i}) return uvm_coerce(rt, arm_${i}, ${arm.output}, ${inst.output});`);
          }
        }
        body.push("return UVAL_FAIL;");
        break;
      default:
        throw new TypeError(`Unknown live instruction ${inst.op}`);
    }
    functions.push(`static UVal ${name}(UVMRuntime *rt, UVal input) {\n  ${body.join("\n  ")}\n}`);
    return name;
  }

  const declarations = procedures.map(proc => `static UVal ${routineName(proc)}(UVMRuntime *rt, UVal input);`);
  for (const proc of procedures) {
    const body = expression(proc.body);
    const result = proc.body.output != null && proc.body.output !== proc.output
      ? `return value ? uvm_coerce(rt, value, ${proc.body.output}, ${proc.output}) : UVAL_FAIL;` : "return value;";
    functions.push(
      `static UVal ${routineName(proc)}(UVMRuntime *rt, UVal input) {\n  UVal value = ${body}(rt, input);\n  ${result}\n}`
    );
  }
  const run = expression(entry);
  functions.push(`static UVal uvm_eval_live(UVMRuntime *rt, UVal input) { return ${run}(rt, input); }`);
  return [...declarations, ...functions].join("\n\n");
}

function emitContinuationProgram({ entry, nodes, procedures, slots }) {
  // Reserve every procedure's entry before emitting its body, including cycles.
  const instructions = Array(procedures.length + 1);
  const children = [];
  function emit(inst, index = instructions.length) {
    instructions[index] = null;
    let operand = inst.index ?? 0;
    let count = 0;
    switch (inst.op) {
      case "call":
        operand = inst.procedure.index;
        break;
      case "foreign":
        operand = inst.slot.index;
        break;
      case "coerce":
        operand = emit(inst.child);
        break;
      case "comp":
      case "union":
      case "product": {
        const edges = inst.op === "product"
          ? inst.fields.map(({ label, value }, i) => [emit(value), inst.output == null ? i :
            nodes[inst.output].edges.findIndex(edge => edge[0] === label)])
          : (inst.steps ?? inst.arms).map(child => [emit(child), 0]);
        operand = children.length;
        count = edges.length;
        children.push(...edges);
        break;
      }
    }
    instructions[index] = `  { ULIVE_${inst.op.toUpperCase()}, ${inst.input}, ${inst.output ?? -1}, ${operand}u, ${count}u }`;
    return index;
  }

  for (const proc of procedures) {
    const body = proc.body.output == null || proc.body.output === proc.output ? proc.body : {
      op: "coerce", input: proc.input, output: proc.output, child: proc.body
    };
    emit(body, proc.index);
  }
  emit(entry, procedures.length);
  return [
    `const ULiveInstruction UVM_LIVE_CODE[] = {\n${instructions.join(",\n")}\n};`,
    `const ULiveChild UVM_LIVE_CHILDREN[] = {\n${children.map(edge => `  { ${edge.join(", ")} }`).join(",\n") || "  { 0, 0 }"}\n};`,
    `const ULiveTarget UVM_LIVE_TARGETS[] = {\n${slots.map(slot =>
      `  { ${slot.input}, ${Number(slot.maySuspend)} }`).join(",\n")}\n};`,
    `const uint32_t UVM_LIVE_ENTRY = ${procedures.length}u;`
  ].join("\n");
}

export function generateUVMLiveC(source, input, options) {
  const lowered = lowerLiveRelation(source, input, options);
  const schemas = emitSchemas(lowered.nodes);
  const manifest = { ...lowered.manifest, types: schemas.types };
  const suspendable = lowered.slots.some(slot => slot.maySuspend);
  const header = name => readFileSync(new URL(`./runtime/${name}`, import.meta.url), "utf8");
  const cSource = [
    "#define UVM_LIVE_VALUES 1",
    suspendable ? "#define UVM_LIVE_SUSPENDABLE 1" : "",
    header("live-abi.h"),
    getRuntimeHeader(),
    schemas.c,
    `const int32_t UVM_LIVE_IN = ${lowered.entry.input}, UVM_LIVE_OUT = ${lowered.entry.output ?? 0};`,
    emitNativeManifest(manifest),
    header("live-runtime.h"),
    suspendable ? header("live-continuation.h") : "",
    suspendable ? emitContinuationProgram(lowered) : emitProgram(lowered)
  ].join("\n\n");
  return { cSource, manifest };
}
