import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { compileObjectBuffer, decodeObject } from "@fraczak/k/object.mjs";
import { intrinsicDefinitions } from "@fraczak/k/intrinsics.mjs";
import {
  compileObjectToLLVM,
  compileLLVMArtifactFromKVM,
  emitLLVMModule,
  llvmIdentifier
} from "../src/llvm.mjs";
import { objectToKVMArtifact } from "@fraczak/k/kvm.mjs";

function kirP(body, { patternGraph = null } = {}) {
  return {
    format: "k-ir",
    version: 1,
    layer: "KIR-P",
    sourceFormat: "test",
    kind: "executable",
    main: "__main__",
    codes: {},
    rels: {
      __main__: {
        inputPattern: 0,
        outputPattern: 1,
        typeDerivation: { status: "converged" },
        ...(patternGraph ? { patternGraph } : {}),
        body
      }
    },
    relAlias: {},
    compileStats: {},
    meta: {}
  };
}

const object = decodeObject(compileObjectBuffer("()", { source: "llvm-test.k" }));
const { kir, relation, inputPattern, outputPattern, llvm } = compileObjectToLLVM(object, {
  inputPattern: [["open-product", []]]
});

assert.equal(kir.layer, "KIR-P");
assert.equal(kir.kind, "executable");
assert.equal(kir.main, "__main__");
assert.equal(relation, "__main__");
assert.deepEqual(inputPattern, [["open-product", []]]);
assert.deepEqual(outputPattern, [["open-product", []]]);
assert(!("instanceKey" in kir));
assert(!("callSites" in kir));
assert.match(llvm, /^; k-llvm prototype artifact/m);
assert.match(llvm, /@k_llvm_metadata = private unnamed_addr constant/);
assert.match(llvm, /%k_rt_mark = type \{ ptr, i64 \}/);
assert.match(llvm, /%k_result = type \{ i32, ptr \}/);
assert.match(llvm, /declare %k_rt_mark @k_rt_mark\(ptr\)/);
assert.match(llvm, /declare void @k_rt_rewind\(ptr, %k_rt_mark\)/);
assert.match(llvm, /declare ptr @k_rt_alloc\(ptr, i64\)/);
assert.match(llvm, /declare ptr @k_bit0\(ptr\)/);
assert.match(llvm, /declare ptr @k_bit1\(ptr\)/);
assert.match(llvm, /declare ptr @k_variant_borrowed_direct_n\(ptr, ptr, i64, ptr\)/);
assert.match(llvm, /declare ptr @k_variant_unit_borrowed_n\(ptr, ptr, i64\)/);
assert.match(llvm, /declare ptr @k_product_get_n\(ptr, ptr, i64\)/);
assert.match(llvm, /declare ptr @k_product_get_at\(ptr, i64\)/);
assert.match(llvm, /declare void @k_product_set_borrowed_n\(ptr, ptr, i64, ptr\)/);
assert.match(llvm, /declare void @k_product_set_at\(ptr, i64, ptr, i64, ptr\)/);
assert.match(llvm, /define %k_result @k_main\(ptr %rt, ptr %input\)/);
assert.match(llvm, /insertvalue %k_result undef, i32 0, 0/);
assert.match(llvm, /insertvalue %k_result %status\d+, ptr %input, 1/);

const custom = emitLLVMModule(kir, { symbol: "rel name!" });
assert.match(custom, /source_filename = "k-llvm:rel_name_"/);
assert.equal(llvmIdentifier("a b/c"), "a_b_c");

const filterLLVM = emitLLVMModule(kirP({
  op: "comp",
  items: [
    {
      op: "filter",
      filter: ["closed-product", []],
      patterns: [0, 0]
    },
    {
      op: "code",
      code: "@code",
      patterns: [0, 0]
    }
  ],
  patterns: [0, 0]
}));
assert.match(filterLLVM, /insertvalue %k_result %status\d+, ptr %input, 1/);
assert.doesNotMatch(filterLLVM, /k_filter/);
assert.doesNotMatch(filterLLVM, /k_code/);

const projectionObject = decodeObject(compileObjectBuffer(".x", { source: "llvm-projection.k" }));
const { llvm: projectionLLVM } = compileObjectToLLVM(projectionObject, {
  inputPattern: [
    ["closed-product", [["x", 1]]],
    ["closed-product", []]
  ]
});
assert.match(projectionLLVM, /load i32, ptr %product_kind_slot\d+/);
assert.match(projectionLLVM, /load ptr, ptr %product_fields_ptr_slot\d+/);
assert.doesNotMatch(projectionLLVM, /call ptr @k_product_get_at\(ptr %(?:input|tail_input), i64 0\)/);

const productObject = decodeObject(compileObjectBuffer("{ .x fieldA, .y fieldB }", { source: "llvm-product.k" }));
const { llvm: productLLVM } = compileObjectToLLVM(productObject, {
  inputPattern: [
    ["closed-product", [["x", 1], ["y", 2]]],
    ["closed-product", [["valA", 1]]],
    ["closed-product", [["valB", 2]]]
  ]
});
assert.match(productLLVM, /store i32 1, ptr %i32_slot\d+/);
assert.match(productLLVM, /store i64 2, ptr %i64_slot\d+/);
assert.match(productLLVM, /store ptr %product_fields\d+, ptr %ptr_slot\d+/);
assert.doesNotMatch(productLLVM, /call ptr @k_product\(ptr %rt/);
assert.doesNotMatch(productLLVM, /call void @k_product_set_at\(ptr %product\d+/);

const variantObject = decodeObject(compileObjectBuffer("|tag", { source: "llvm-variant.k" }));
const { llvm: variantLLVM } = compileObjectToLLVM(variantObject, {
  inputPattern: [["closed-product", []]]
});
assert.match(variantLLVM, /call ptr @k_rt_alloc\(ptr %rt, i64 40\)/);
assert.match(variantLLVM, /store i32 2, ptr %i32_slot\d+/);
assert.match(variantLLVM, /store ptr %(?:input|tail_input), ptr %ptr_slot\d+/);
assert.doesNotMatch(variantLLVM, /call ptr @k_variant_borrowed_direct_n\(ptr %rt/);

const variantProjectionObject = decodeObject(compileObjectBuffer("/tag", { source: "llvm-variant-projection.k" }));
const { llvm: variantProjectionLLVM } = compileObjectToLLVM(variantProjectionObject, {
  inputPattern: [
    ["closed-union", [["tag", 1]]],
    ["closed-product", []]
  ]
});
assert.match(variantProjectionLLVM, /load i32, ptr %tag_kind_slot\d+/);
assert.match(variantProjectionLLVM, /icmp eq i64 %tag_length\d+, 3/);
assert.match(variantProjectionLLVM, /load i8, ptr %tag_byte_ptr\d+/);
assert.match(variantProjectionLLVM, /load ptr, ptr %payload_slot\d+/);
assert.doesNotMatch(variantProjectionLLVM, /call i32 @k_variant_tag_matches\(ptr %(?:input|tail_input)/);
assert.doesNotMatch(variantProjectionLLVM, /call ptr @k_variant_payload\(ptr %(?:input|tail_input)\)/);

const bitLLVM = emitLLVMModule(kirP({
  op: "comp",
  items: [
    { op: "product", fields: [], patterns: [0, 1] },
    { op: "vid", tag: "1", patterns: [1, 2] }
  ],
  patterns: [0, 2]
}, {
  patternGraph: {
    nodes: [
      { id: 0, kind: "closed-product", edges: [] },
      { id: 1, kind: "closed-product", edges: [] },
      { id: 2, kind: "closed-union", edges: [{ label: "1", target: 1 }] }
    ]
  }
}));
assert.match(bitLLVM, /load ptr, ptr %rt_bit1_slot\d+/);
assert.match(bitLLVM, /store ptr %raw_alloc\d+, ptr %rt_bit1_slot\d+/);
assert.doesNotMatch(bitLLVM, /call ptr @k_bit1\(ptr %rt\)/);
assert.doesNotMatch(bitLLVM, /call ptr @k_unit\(ptr %rt\)/);
assert.doesNotMatch(bitLLVM, /call ptr @k_variant_borrowed_n\(ptr %rt/);

const unitVariantLLVM = emitLLVMModule(kirP({
  op: "comp",
  items: [
    { op: "product", fields: [], patterns: [0, 1] },
    { op: "vid", tag: "nil", patterns: [1, 2] }
  ],
  patterns: [0, 2]
}, {
  patternGraph: {
    nodes: [
      { id: 0, kind: "closed-product", edges: [] },
      { id: 1, kind: "closed-product", edges: [] },
      { id: 2, kind: "closed-union", edges: [{ label: "nil", target: 1 }] }
    ]
  }
}));
assert.match(unitVariantLLVM, /load ptr, ptr %rt_unit_slot\d+/);
assert.match(unitVariantLLVM, /store ptr %raw_alloc\d+, ptr %rt_unit_slot\d+/);
assert.doesNotMatch(unitVariantLLVM, /call ptr @k_unit\(ptr %rt\)/);
assert.match(unitVariantLLVM, /call ptr @k_rt_alloc\(ptr %rt, i64 40\)/);
assert.doesNotMatch(unitVariantLLVM, /call ptr @k_variant_unit_borrowed_n\(ptr %rt/);

const compositionObject = decodeObject(compileObjectBuffer("(.x .y)", { source: "llvm-composition.k" }));
const { llvm: compositionLLVM } = compileObjectToLLVM(compositionObject, {
  inputPattern: [
    ["closed-product", [["x", 1]]],
    ["closed-product", [["y", 2]]],
    ["closed-product", []]
  ]
});
assert.match(compositionLLVM, /load ptr, ptr %product_fields_ptr_slot\d+/);
assert.doesNotMatch(compositionLLVM, /call ptr @k_product_get_at\(ptr %(?:input|tail_input), i64 0\)/);
assert.doesNotMatch(compositionLLVM, /call ptr @k_product_get_at\(ptr %field\d+, i64 0\)/);

const relationObject = decodeObject(compileObjectBuffer("pick = .x; {.a pick left, .b pick right}", { source: "llvm-relation.k" }));
const { llvm: relationLLVM } = compileObjectToLLVM(relationObject, {
  inputPattern: [
    ["open-product", [["a", 1], ["b", 2]]],
    ["open-product", [["x", 3]]],
    ["open-product", [["x", 4]]],
    ["closed-product", []],
    ["closed-product", []]
  ]
});
assert.match(relationLLVM, /define internal %k_result @k_rel_pick_\d+\(ptr %rt, ptr %input\)/);
assert.match(relationLLVM, /call %k_result @k_rel_pick_\d+\(ptr %rt, ptr %field_value\d+\)/);
assert.match(relationLLVM, /extractvalue %k_result %call\d+, 0/);
assert.match(relationLLVM, /extractvalue %k_result %call\d+, 1/);

const emptyLLVM = emitLLVMModule(kirP({
  op: "empty",
  patterns: [0, 1]
}));
assert.match(emptyLLVM, /insertvalue %k_result undef, i32 1, 0/);

const unionObject = decodeObject(compileObjectBuffer("< /x |left, /y |right >", { source: "llvm-union.k" }));
const { llvm: unionLLVM } = compileObjectToLLVM(unionObject, {
  inputPattern: [
    ["closed-union", [["x", 1], ["y", 2]]],
    ["closed-product", []],
    ["closed-product", []]
  ]
});
assert.match(unionLLVM, /define internal %k_result @k_union_arm_0\(ptr %rt, ptr %input\)/);
assert.match(unionLLVM, /define internal %k_result @k_union_arm_1\(ptr %rt, ptr %input\)/);
assert.match(unionLLVM, /call %k_result @k_union_arm_0\(ptr %rt, ptr %input\)/);
assert.match(unionLLVM, /call %k_result @k_union_arm_1\(ptr %rt, ptr %input\)/);
assert.match(unionLLVM, /load ptr, ptr %mark_block_slot\d+/);
assert.match(unionLLVM, /%rewind_fast_ok\d+ = and i1 %rewind_has_mark\d+, %rewind_same_block\d+/);
assert.match(unionLLVM, /call void @k_rt_rewind\(ptr %rt, %k_rt_mark %mark\d+\)/);
// A fast rewind keeps older free blocks available for subsequent allocations.
assert.doesNotMatch(unionLLVM, /getelementptr i8, ptr %rt, i64 32/);

const nestedUnionObject = decodeObject(compileObjectBuffer("{ < /x |left, /y |right > z }", { source: "llvm-nested-union.k" }));
const { llvm: nestedUnionLLVM } = compileObjectToLLVM(nestedUnionObject, {
  inputPattern: [
    ["closed-union", [["x", 1], ["y", 2]]],
    ["closed-product", []],
    ["closed-product", []]
  ]
});
assert.match(nestedUnionLLVM, /define internal %k_result @k_union_expr_\d+\(ptr %rt, ptr %input\)/);
assert.match(nestedUnionLLVM, /call %k_result @k_union_expr_\d+\(ptr %rt, ptr %(?:input|tail_input)\)/);
assert.match(nestedUnionLLVM, /store ptr %union_value\d+, ptr %ptr_slot\d+/);
assert.doesNotMatch(nestedUnionLLVM, /call void @k_product_set_at\(ptr %product\d+/);
assert.doesNotMatch(nestedUnionLLVM, /ptr false/);

const productRecurseObject = decodeObject(compileObjectBuffer(`
  list? = ?< {} nil, { {} car, list? cdr } cons >;
  foo = list? <
    /nil |nil,
    /cons { .car car, .cdr foo cdr } |cons
  > list?;
  foo
`, { source: "llvm-product-recurse.k" }));
const { llvm: productRecurseLLVM } = compileObjectToLLVM(productRecurseObject, {
  relation: "foo",
  inputPattern: [
    ["closed-union", [["nil", 1], ["cons", 2]]],
    ["closed-product", []],
    ["closed-product", [["car", 1], ["cdr", 0]]]
  ]
});
// Calls inside product fields must not return tail status (i32 2)
assert.doesNotMatch(productRecurseLLVM, /insertvalue %k_result undef, i32 2, 0/);

const unionNonFinalRecurseObject = decodeObject(compileObjectBuffer(`
  t[] = < {} a, { T x } b > = T;
  f = ?t[] <
    /b .x f,
    /b {} |a
  > ?t[];
  f
`, { source: "llvm-union-nonfinal-recurse.k" }));
const { llvm: unionNonFinalRecurseLLVM } = compileObjectToLLVM(unionNonFinalRecurseObject, {
  relation: "f",
  inputPattern: [
    ["closed-union", [["a", 1], ["b", 2]]],
    ["closed-product", []],
    ["closed-product", [["x", 0]]]
  ]
});
// Self-calls in non-final union branches must not be lowered as tail calls (status 2 or tail_loop)
assert.doesNotMatch(unionNonFinalRecurseLLVM, /insertvalue %k_result undef, i32 2, 0/);
assert.doesNotMatch(unionNonFinalRecurseLLVM, /tail_loop:/);

const kvmArtifact = objectToKVMArtifact(productObject, "__main__");
assert.equal(kvmArtifact.format, "k-vm");
const kvmLLVM = compileLLVMArtifactFromKVM(kvmArtifact, {
  inputPattern: [
    ["closed-product", [["x", 1], ["y", 2]]],
    ["closed-product", [["valA", 1]]],
    ["closed-product", [["valB", 2]]]
  ]
});
assert.match(kvmLLVM, /source_filename = "k-llvm:__main__"/);
assert.match(kvmLLVM, /define %k_result @k_main/);
assert.match(kvmLLVM, /store ptr %product_fields\d+, ptr %ptr_slot\d+/);

// Tail self-product optimization must validate all field edge indices BEFORE lowering any child expressions,
// so falling back to normal product lowering never duplicates IR from earlier fields.
for (const secondLabel of ["unexpected", "a"]) {
  const graph = {
    nodes: [
      { id: 0, kind: "closed-product", edges: [{ label: "a", target: 1 }, { label: "b", target: 1 }] },
      { id: 1, kind: "open-union", edges: [{ label: "unique_first_field_tag", target: 0 }, { label: "second_field_tag", target: 0 }] }
    ]
  };
  const fallbackKir = kirP({ op: "ref", ref: "loop", patterns: [0, 0] }, { patternGraph: graph });
  fallbackKir.rels.loop = {
    inputPattern: 0,
    outputPattern: 0,
    typeDerivation: { status: "converged" },
    patternGraph: graph,
    body: {
      op: "comp",
      items: [
        {
          op: "product",
          patterns: [0, 0],
          fields: [
            { label: "a", expr: { op: "vid", tag: "unique_first_field_tag", patterns: [0, 1] } },
            { label: secondLabel, expr: { op: "vid", tag: "second_field_tag", patterns: [0, 1] } }
          ]
        },
        { op: "ref", ref: "loop", patterns: [0, 0] }
      ],
      patterns: [0, 0]
    }
  };
  const fallbackLLVM = emitLLVMModule(fallbackKir);
  const labelDef = fallbackLLVM.match(/(@k_label_\d+) = private unnamed_addr constant \[\d+ x i8\] c"unique_first_field_tag\\00"/);
  assert.ok(labelDef, `expected label global for first field (${secondLabel})`);
  const labelUses = fallbackLLVM.match(new RegExp(`ptr ${labelDef[1]}\\b`, "g")) || [];
  assert.equal(
    labelUses.length,
    1,
    `failed lowerTailSelfProduct (${secondLabel}) must not duplicate first field lowering (found ${labelUses.length} uses)`
  );
  const asCheck = spawnSync("llvm-as", ["-o", "/dev/null"], { input: fallbackLLVM, encoding: "utf8" });
  if (!asCheck.error) assert.equal(asCheck.status, 0, asCheck.stderr);
}

// kVM LLVM intrinsic lowering:
// - Binary float64_* intrinsics take a 2-field product and must not unbox %input as a unary Float64 variant.
// - Binary int32_* intrinsics must dereference each Int32 variant's payload pointer before loading i32.
{
  const testIntrinsics = ["float64_neg", "float64_add", "float64_sub", "float64_mul", "float64_div", "int32_add", "int32_eq"];
  const added = [];
  for (const name of testIntrinsics) {
    if (!intrinsicDefinitions.has(name)) {
      intrinsicDefinitions.set(name, { type: "custom", targets: new Set(["llvm"]) });
      added.push(name);
    }
  }
  try {
    const compileIntrinsic = (intrinsic) => compileLLVMArtifactFromKVM({
      entry: "__main__",
      functions: {
        __main__: {
          body: [
            { op: "call_intrinsic", dest: "%out", src: "%in", intrinsic },
            { op: "return", src: "%out" }
          ]
        }
      }
    });

    const negLLVM = compileIntrinsic("float64_neg");
    assert.match(negLLVM, /%f64_payload\d+ = load ptr, ptr %f64_payload_slot\d+/);
    assert.match(negLLVM, /fneg double %f64\d+/);

    for (const op of ["float64_add", "float64_sub", "float64_mul", "float64_div"]) {
      const binLLVM = compileIntrinsic(op);
      assert.doesNotMatch(
        binLLVM,
        /%f64_payload\d+ = load ptr/,
        `${op} must not unbox product %input at K_VALUE_VARIANT_PAYLOAD_OFFSET`
      );
      assert.match(binLLVM, /%f64_lpayload\d+ = load ptr/);
      assert.match(binLLVM, /%f64_rpayload\d+ = load ptr/);
      const asCheck = spawnSync("llvm-as", ["-o", "/dev/null"], { input: binLLVM, encoding: "utf8" });
      if (!asCheck.error) assert.equal(asCheck.status, 0, asCheck.stderr);
    }

    for (const op of ["int32_add", "int32_eq"]) {
      const i32LLVM = compileIntrinsic(op);
      assert.match(
        i32LLVM,
        /%i32_lpayload\d+ = load ptr/,
        `${op} must load Int32 variant payload pointer before loading i32`
      );
      assert.match(
        i32LLVM,
        /%i32_rpayload\d+ = load ptr/,
        `${op} must load Int32 variant payload pointer before loading i32`
      );
      assert.match(i32LLVM, /load i32, ptr %i32_lpayload\d+/);
      assert.match(i32LLVM, /load i32, ptr %i32_rpayload\d+/);
      const asCheck = spawnSync("llvm-as", ["-o", "/dev/null"], { input: i32LLVM, encoding: "utf8" });
      if (!asCheck.error) assert.equal(asCheck.status, 0, asCheck.stderr);
    }
  } finally {
    for (const name of added) intrinsicDefinitions.delete(name);
  }
}

console.log("OK");
