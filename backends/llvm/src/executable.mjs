import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isProduct, isVariant } from "@fraczak/k/Value.mjs";
import { exportPatternGraph } from "@fraczak/k/codecs/runtime/codec.mjs";
import { patternToPropertyList } from "@fraczak/k/codecs/runtime/pattern-json.mjs";
import { specializeKVM } from "@fraczak/k/kvm.mjs";
import { compileProgramInputToObject } from "./cli.mjs";
import { compileObjectToLLVM } from "./llvm.mjs";
import { compileKVMModuleToLLVM } from "./kvm2llvm.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function relationForObject(object, relationName = object.main) {
  if (!relationName) throw new Error("A relation name is required");
  if (object.rels?.[relationName]) return object.rels[relationName];
  const alias = object.relAlias?.[relationName];
  if (alias && object.rels?.[alias]) return object.rels[alias];
  throw new Error(`Relation '${relationName}' not found`);
}

export function inputPatternForObjectValue(object, value, relationName = object.main) {
  if (value.pattern) return value.pattern;
  return inputPatternForObjectRelation(object, relationName);
}

export function inputPatternForObjectRelation(object, relationName = object.main) {
  const rel = relationForObject(object, relationName);
  const inputPatternId = rel.typePatternGraph.find(rel.def.patterns[0]);
  return patternToPropertyList(exportPatternGraph(rel.typePatternGraph, inputPatternId));
}

function cString(text) {
  return JSON.stringify(String(text));
}

function cByteArray(text) {
  const bytes = [...Buffer.from(String(text), "utf8")];
  return bytes.length === 0 ? "{0}" : `{${bytes.map((byte) => `0x${byte.toString(16).padStart(2, "0")}`).join(", ")}}`;
}

const patternKindConstants = {
  "any": "KP_ANY",
  "open-product": "KP_OPEN_PRODUCT",
  "open-union": "KP_OPEN_UNION",
  "closed-product": "KP_CLOSED_PRODUCT",
  "closed-union": "KP_CLOSED_UNION"
};

function emitPattern(name, pattern) {
  if (!Array.isArray(pattern)) throw new Error(`${name} pattern must be a property-list array`);
  const lines = [];
  pattern.forEach((node, nodeIndex) => {
    if (!Array.isArray(node) || node.length !== 2) {
      throw new Error(`${name} pattern node ${nodeIndex} is invalid`);
    }
    const [, edges] = node;
    if (!Array.isArray(edges)) throw new Error(`${name} pattern node ${nodeIndex} edges are invalid`);
    const rows = edges.map((edge, edgeIndex) => {
      if (!Array.isArray(edge) || edge.length !== 2) {
        throw new Error(`${name} pattern node ${nodeIndex} edge is invalid`);
      }
      const [label, target] = edge;
      const labelRef = `${name}_label_${nodeIndex}_${edgeIndex}`;
      lines.push(`static const unsigned char ${labelRef}[] = ${cByteArray(label)};`);
      return `{(const char *)${labelRef}, ${Buffer.byteLength(String(label), "utf8")}, ${Number(target)}}`;
    });
    if (edges.length > 0) {
      lines.push(`static k_pattern_edge ${name}_edges_${nodeIndex}[] = {`, cRows(rows), "};");
    }
  });
  const nodes = pattern.map(([kind, edges], index) => {
    const constant = patternKindConstants[kind];
    if (constant == null) throw new Error(`${name} pattern node ${index} has unsupported kind '${kind}'`);
    const edgeRef = edges.length === 0 ? "NULL" : `${name}_edges_${index}`;
    return `{${constant}, ${edges.length}, ${edgeRef}}`;
  });
  lines.push(`static k_pattern_node ${name}_nodes[] = {`);
  if (nodes.length > 0) lines.push(cRows(nodes));
  lines.push("};", `static k_pattern ${name} = {${pattern.length}, ${name}_nodes};`);
  return lines.join("\n");
}

function cRows(rows) {
  return rows.map((row) => `  ${row}`).join(",\n");
}

function emitValueBuilder(value, ctx) {
  if (isProduct(value)) {
    const name = `v${ctx.next++}`;
    const fields = Object.entries(value.product);
    ctx.lines.push(`  k_value *${name} = k_product(rt, ${fields.length});`);
    for (const [label, child] of fields) {
      const childName = emitValueBuilder(child, ctx);
      ctx.lines.push(`  k_product_set(${name}, ${cString(label)}, ${childName});`);
    }
    return name;
  }

  if (isVariant(value)) {
    const childName = emitValueBuilder(value.value, ctx);
    const name = `v${ctx.next++}`;
    ctx.lines.push(`  k_value *${name} = k_variant(rt, ${cString(value.tag)}, ${childName});`);
    return name;
  }

  throw new Error(`Unsupported k value: ${JSON.stringify(value)}`);
}

function builderFunction(name, value) {
  const ctx = { next: 0, lines: [] };
  const result = emitValueBuilder(value, ctx);
  return [
    `static k_value *${name}(k_rt *rt) {`,
    ...ctx.lines,
    `  return ${result};`,
    "}",
    ""
  ].join("\n");
}

export function driverSource({ input, expected = null }) {
  const expectedBuilder = expected == null ? "" : builderFunction("build_expected", expected);
  const expectedCheck = expected == null
    ? [
        "  k_print_json(stdout, result.value);",
        "  fputc('\\n', stdout);"
      ]
    : [
        "  k_value *expected = build_expected(rt);",
        "  if (!k_equal(result.value, expected)) return 3;"
      ];

  return [
    '#include "krt.h"',
    "#include <stdio.h>",
    "",
    "extern k_result k_main(k_rt *rt, k_value *input);",
    "",
    builderFunction("build_input", input),
    expectedBuilder,
    "int main(void) {",
    "  k_rt *rt = k_rt_new();",
    "  if (rt == 0) return 1;",
    "  k_value *input = build_input(rt);",
    "  k_result result = k_main(rt, input);",
    "  if (result.status != K_STATUS_OK) return 2;",
    ...expectedCheck,
    "  k_rt_free(rt);",
    "  return 0;",
    "}",
    ""
  ].join("\n");
}

export function runCommand(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    ...options
  });
  if (result.error && result.status !== 0) throw result.error;
  if (result.status !== 0) {
    const detail = [result.stdout, result.stderr].filter(Boolean).join("\n");
    throw new Error(`${command} ${args.join(" ")} failed with status ${result.status}${detail ? `\n${detail}` : ""}`);
  }
  return result;
}

export function compileAndRunLLVM(llvm, { input, expected = null, tmpPrefix = "k-llvm-run-" }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), tmpPrefix));
  try {
    const exePath = path.join(tmpDir, "program");
    compileLLVMToExecutable(llvm, exePath, { driver: driverSource({ input, expected }), tmpPrefix });
    return runCommand(exePath, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const wireDiagnostics = [
  "static int wire_error(int code, const char *message) {",
  "  fprintf(stderr, \"kVM: %s\\n\", message);",
  "  return code;",
  "}",
  "static int evaluation_error(k_result result) {",
  "  fprintf(stderr, \"kVM: evaluation failed before producing a k-wire result (runtime status %d)\\n\", result.status);",
  "  return 3;",
  "}",
  ""
].join("\n");

export function stdioDriverSource({ inputPattern = null, outputPattern = null } = {}) {
  if (inputPattern == null || outputPattern == null) {
    return [
      '#include "krt.h"',
      "#include <string.h>",
      "",
      "extern k_result k_main(k_rt *rt, k_value *input);",
      "",
      wireDiagnostics,
      "int main(int argc, char **argv) {",
      "  int trusted = 0;",
      "  for (int i = 1; i < argc; i++) {",
      "    if (strcmp(argv[i], \"--trusted\") == 0) trusted = 1;",
      "    else return wire_error(2, \"unknown command-line option\");",
      "  }",
      "  k_rt *rt = k_rt_new();",
      "  if (rt == 0) return wire_error(1, \"could not allocate runtime\");",
      "  k_value *input = k_read_wire_ex(stdin, rt, trusted);",
      "  if (input == 0) return wire_error(2, \"could not decode k-wire input\");",
      "  k_result result = k_main(rt, input);",
      "  if (result.status != K_STATUS_OK) return evaluation_error(result);",
      "  if (!k_write_wire(stdout, result.value)) return wire_error(4, \"could not write k-wire output\");",
      "  k_rt_free(rt);",
      "  return 0;",
      "}",
      ""
    ].join("\n");
  }

  return [
    '#include "krt.h"',
    "#include <stdint.h>",
    "#include <stdio.h>",
    "#include <stdlib.h>",
    "#include <string.h>",
    "#include <time.h>",
    "",
    emitPattern("compiled_input_pattern", inputPattern),
    "",
    emitPattern("compiled_output_pattern", outputPattern),
    "",
    "extern k_result k_main(k_rt *rt, k_value *input);",
    "",
    wireDiagnostics,
    "static int read_exact(FILE *in, unsigned char *buffer, size_t length) {",
    "  size_t offset = 0;",
    "  while (offset < length) {",
    "    size_t n = fread(buffer + offset, 1, length - offset, in);",
    "    if (n == 0) {",
    "      if (ferror(in)) return -1;",
    "      return offset == 0 ? 0 : -1;",
    "    }",
    "    offset += n;",
    "  }",
    "  return 1;",
    "}",
    "",
    "static uint64_t monotonic_ns(void) {",
    "  struct timespec ts;",
    "  if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;",
    "  return ((uint64_t)ts.tv_sec * 1000000000ull) + (uint64_t)ts.tv_nsec;",
    "}",
    "",
    "static int is_trace_enabled(void) {",
    "  static int cached = -1;",
    "  if (cached < 0) {",
    "    const char *e1 = getenv(\"K_TRACE\");",
    "    const char *e2 = getenv(\"TRACE\");",
    "    cached = ((e1 && *e1 && strcmp(e1, \"0\") != 0) || (e2 && *e2 && strcmp(e2, \"0\") != 0)) ? 1 : 0;",
    "  }",
    "  return cached;",
    "}",
    "",
    "static int write_frame(k_wire_prefix *prefix, k_pattern *pattern, k_value *value) {",
    "  size_t length = 0;",
    "  unsigned char *payload = k_encode_wire_as_with_prefix(prefix, pattern, value, &length);",
    "  if (payload == NULL) {",
    "    payload = k_encode_wire(value, &length);",
    "  }",
    "  if (payload == NULL || length > UINT32_MAX) {",
    "    free(payload);",
    "    return 0;",
    "  }",
    "  unsigned char header[4] = {",
    "    (unsigned char)((length >> 24) & 0xff),",
    "    (unsigned char)((length >> 16) & 0xff),",
    "    (unsigned char)((length >> 8) & 0xff),",
    "    (unsigned char)(length & 0xff)",
    "  };",
    "  int ok = fwrite(header, 1, 4, stdout) == 4 && fwrite(payload, 1, length, stdout) == length && fflush(stdout) == 0;",
    "  free(payload);",
    "  return ok;",
    "}",
    "",
    "static int run_value(k_rt *rt, k_wire_prefix *output_prefix, k_value *input_value) {",
    "  k_result result = k_main(rt, input_value);",
    "  if (result.status != K_STATUS_OK) return evaluation_error(result);",
    "  return write_frame(output_prefix, &compiled_output_pattern, result.value) ? 0 : 4;",
    "}",
    "",
    "static int run_payload(k_rt *rt, k_wire_prefix *input_prefix, k_wire_prefix *output_prefix, const unsigned char *payload, size_t length) {",
    "  k_value *fast_input = k_decode_wire_value_with_prefix(payload, length, input_prefix, &compiled_input_pattern, rt);",
    "  if (fast_input != 0) return run_value(rt, output_prefix, fast_input);",
    "  k_wire_input input = k_decode_wire_envelope(payload, length, rt);",
    "  if (input.value == 0 || input.pattern == 0) {",
    "    k_wire_input_free(input);",
    "    return 2;",
    "  }",
    "  if (!k_pattern_compatible(input.pattern, &compiled_input_pattern)) {",
    "    k_wire_input_free(input);",
    "    return 5;",
    "  }",
    "  int status = run_value(rt, output_prefix, input.value);",
    "  k_wire_input_free(input);",
    "  return status;",
    "}",
    "",
    "static int run_server(int trusted) {",
    "  k_rt *rt = k_rt_new();",
    "  if (rt == 0) return wire_error(1, \"could not allocate runtime\");",
    "  k_wire_prefix input_prefix = k_wire_prefix_for_pattern(&compiled_input_pattern);",
    "  k_wire_prefix output_prefix = k_wire_prefix_for_pattern(&compiled_output_pattern);",
    "  if (!input_prefix.ok || !output_prefix.ok) {",
    "    k_wire_prefix_free(input_prefix);",
    "    k_wire_prefix_free(output_prefix);",
    "    k_rt_free(rt);",
    "    return wire_error(8, \"could not prepare k-wire schemas\");",
    "  }",
    "  for (;;) {",
    "    uint64_t t0 = 0, t1 = 0, t2 = 0, t3 = 0, t4 = 0, t5 = 0;",
    "    int tracing = is_trace_enabled();",
    "    if (tracing) t0 = monotonic_ns();",
    "    unsigned char header[4];",
    "    int header_status = read_exact(stdin, header, 4);",
    "    if (header_status == 0) {",
    "      k_wire_prefix_free(input_prefix);",
    "      k_wire_prefix_free(output_prefix);",
    "      k_rt_free(rt);",
    "      return 0;",
    "    }",
    "    if (header_status < 0) {",
    "      k_wire_prefix_free(input_prefix);",
    "      k_wire_prefix_free(output_prefix);",
    "      k_rt_free(rt);",
    "      return wire_error(6, \"could not read server frame header\");",
    "    }",
    "    uint32_t length = ((uint32_t)header[0] << 24) | ((uint32_t)header[1] << 16) | ((uint32_t)header[2] << 8) | (uint32_t)header[3];",
    "    unsigned char *payload = malloc(length == 0 ? 1 : length);",
    "    if (payload == NULL) {",
    "      k_wire_prefix_free(input_prefix);",
    "      k_wire_prefix_free(output_prefix);",
    "      k_rt_free(rt);",
    "      return wire_error(7, \"could not allocate server input buffer\");",
    "    }",
    "    int payload_status = read_exact(stdin, payload, length);",
    "    if (payload_status != 1) {",
    "      free(payload);",
    "      k_wire_prefix_free(input_prefix);",
    "      k_wire_prefix_free(output_prefix);",
    "      k_rt_free(rt);",
    "      return wire_error(6, \"could not read server frame payload\");",
    "    }",
    "    if (tracing) t1 = monotonic_ns();",
    "    k_value *in_val = k_decode_wire_value_with_prefix_ex(payload, length, &input_prefix, &compiled_input_pattern, rt, trusted);",
    "    if (in_val == 0) {",
    "      k_wire_input envelope = k_decode_wire_envelope_ex(payload, length, rt, trusted);",
    "      if (envelope.value != 0 && envelope.pattern != 0 && k_pattern_compatible(envelope.pattern, &compiled_input_pattern)) {",
    "        in_val = envelope.value;",
    "      } else {",
    "        k_wire_input_free(envelope);",
    "      }",
    "    }",
    "    free(payload);",
    "    if (in_val == 0) {",
    "      k_rt_reset(rt);",
    "      k_wire_prefix_free(input_prefix);",
    "      k_wire_prefix_free(output_prefix);",
    "      k_rt_free(rt);",
    "      return wire_error(2, \"invalid or incompatible k-wire input\");",
    "    }",
    "    if (tracing) t2 = monotonic_ns();",
    "    k_result result = k_main(rt, in_val);",
    "    if (tracing) t3 = monotonic_ns();",
    "    if (result.status != K_STATUS_OK) {",
    "      k_rt_reset(rt);",
    "      k_wire_prefix_free(input_prefix);",
    "      k_wire_prefix_free(output_prefix);",
    "      k_rt_free(rt);",
    "      return evaluation_error(result);",
    "    }",
    "    size_t out_len = 0;",
    "    unsigned char *out_payload = k_encode_wire_as_with_prefix(&output_prefix, &compiled_output_pattern, result.value, &out_len);",
    "    if (out_payload == NULL) {",
    "      out_payload = k_encode_wire(result.value, &out_len);",
    "    }",
    "    if (tracing) t4 = monotonic_ns();",
    "    int ok = 0;",
    "    uint64_t write_start = t4;",
    "    if (out_payload != NULL && out_len <= UINT32_MAX) {",
    "      unsigned char out_hdr[4] = {",
    "        (unsigned char)((out_len >> 24) & 0xff),",
    "        (unsigned char)((out_len >> 16) & 0xff),",
    "        (unsigned char)((out_len >> 8) & 0xff),",
    "        (unsigned char)(out_len & 0xff)",
    "      };",
    "      ok = (fwrite(out_hdr, 1, 4, stdout) == 4 && fwrite(out_payload, 1, out_len, stdout) == out_len && fflush(stdout) == 0);",
    "    }",
    "    free(out_payload);",
    "    if (tracing) {",
    "      t5 = monotonic_ns();",
    "      fprintf(stderr, \"K_TRACE_PHASES backend=llvm ipc_read_ns=%llu decode_ns=%llu flat_in_ns=0 eval_ns=%llu flat_out_ns=0 encode_ns=%llu ipc_write_ns=%llu total_ns=%llu\\n\",",
    "        (unsigned long long)(t1 >= t0 ? t1 - t0 : 0),",
    "        (unsigned long long)(t2 >= t1 ? t2 - t1 : 0),",
    "        (unsigned long long)(t3 >= t2 ? t3 - t2 : 0),",
    "        (unsigned long long)(t4 >= t3 ? t4 - t3 : 0),",
    "        (unsigned long long)(t5 >= write_start ? t5 - write_start : 0),",
    "        (unsigned long long)(t5 >= t0 ? t5 - t0 : 0));",
    "      fflush(stderr);",
    "    }",
    "    k_rt_reset(rt);",
    "    if (!ok) {",
    "      k_wire_prefix_free(input_prefix);",
    "      k_wire_prefix_free(output_prefix);",
    "      k_rt_free(rt);",
    "      return wire_error(4, \"could not encode or write k-wire output\");",
    "    }",
    "  }",
    "}",
    "",
    "static int parse_size_arg(const char *text, size_t *out) {",
    "  if (text == NULL || *text == 0) return 0;",
    "  size_t value = 0;",
    "  for (const char *p = text; *p != 0; p++) {",
    "    if (*p < '0' || *p > '9') return 0;",
    "    size_t digit = (size_t)(*p - '0');",
    "    if (value > (((size_t)-1) - digit) / 10) return 0;",
    "    value = value * 10 + digit;",
    "  }",
    "  if (value == 0) return 0;",
    "  *out = value;",
    "  return 1;",
    "}",
    "",
    "static int run_bench_main(const char *count_text) {",
    "  size_t count = 0;",
    "  if (!parse_size_arg(count_text, &count)) return 9;",
    "  k_rt *input_rt = k_rt_new();",
    "  k_rt *run_rt = k_rt_new();",
    "  if (input_rt == 0 || run_rt == 0) return 1;",
    "  k_wire_input input = k_read_wire_envelope(stdin, input_rt);",
    "  if (input.value == 0 || input.pattern == 0) {",
    "    k_wire_input_free(input);",
    "    k_rt_free(run_rt);",
    "    k_rt_free(input_rt);",
    "    return 2;",
    "  }",
    "  if (!k_pattern_compatible(input.pattern, &compiled_input_pattern)) {",
    "    k_wire_input_free(input);",
    "    k_rt_free(run_rt);",
    "    k_rt_free(input_rt);",
    "    return 5;",
    "  }",
    "  uint64_t started_at = monotonic_ns();",
    "  for (size_t i = 0; i < count; i++) {",
    "    k_result result = k_main(run_rt, input.value);",
    "    if (result.status != K_STATUS_OK) {",
    "      k_wire_input_free(input);",
    "      k_rt_free(run_rt);",
    "      k_rt_free(input_rt);",
    "      return evaluation_error(result);",
    "    }",
    "    k_rt_reset(run_rt);",
    "  }",
    "  uint64_t ended_at = monotonic_ns();",
    "  uint64_t elapsed = ended_at >= started_at ? ended_at - started_at : 0;",
    "  fprintf(stderr, \"K_LLVM_BENCH_MAIN calls=%zu total_ns=%llu per_call_ns=%.2f\\n\", count, (unsigned long long)elapsed, count == 0 ? 0.0 : (double)elapsed / (double)count);",
    "  k_wire_input_free(input);",
    "  k_rt_free(run_rt);",
    "  k_rt_free(input_rt);",
    "  return 0;",
    "}",
    "",
    "int main(int argc, char **argv) {",
    "  int trusted = 0;",
    "  int server_mode = 0;",
    "  const char *bench_count = NULL;",
    "  for (int i = 1; i < argc; i++) {",
    "    if (strcmp(argv[i], \"--trusted\") == 0) trusted = 1;",
    "    else if (strcmp(argv[i], \"--server\") == 0) server_mode = 1;",
    "    else if (strcmp(argv[i], \"--bench-main\") == 0 && i + 1 < argc) bench_count = argv[++i];",
    "    else return wire_error(2, \"unknown command-line option\");",
    "  }",
    "  if (server_mode) return run_server(trusted);",
    "  if (bench_count != NULL) return run_bench_main(bench_count);",
    "  uint64_t t0 = 0, t1 = 0, t2 = 0, t3 = 0, t4 = 0;",
    "  int tracing = is_trace_enabled();",
    "  if (tracing) t0 = monotonic_ns();",
    "  k_rt *rt = k_rt_new();",
    "  if (rt == 0) return wire_error(1, \"could not allocate runtime\");",
    "  k_wire_prefix output_prefix = k_wire_prefix_for_pattern(&compiled_output_pattern);",
    "  k_wire_input input = k_read_wire_envelope_ex(stdin, rt, trusted);",
    "  if (input.value == 0 || input.pattern == 0) {",
    "    k_wire_prefix_free(output_prefix);",
    "    k_rt_free(rt);",
    "    return wire_error(2, \"could not decode k-wire input\");",
    "  }",
    "  if (!k_pattern_compatible(input.pattern, &compiled_input_pattern)) {",
    "    k_wire_input_free(input);",
    "    k_wire_prefix_free(output_prefix);",
    "    k_rt_free(rt);",
    "    return wire_error(5, \"k-wire input schema does not match the compiled input\");",
    "  }",
    "  if (tracing) t1 = monotonic_ns();",
    "  k_result result = k_main(rt, input.value);",
    "  if (tracing) t2 = monotonic_ns();",
    "  if (result.status != K_STATUS_OK) {",
    "    k_wire_input_free(input);",
    "    k_wire_prefix_free(output_prefix);",
    "    k_rt_free(rt);",
    "    return evaluation_error(result);",
    "  }",
    "  size_t output_length = 0;",
    "  unsigned char *output_payload = k_encode_wire_as_with_prefix(&output_prefix, &compiled_output_pattern, result.value, &output_length);",
    "  if (output_payload == NULL) {",
    "    output_payload = k_encode_wire(result.value, &output_length);",
    "  }",
    "  if (tracing) t3 = monotonic_ns();",
    "  int ok = output_payload != NULL && fwrite(output_payload, 1, output_length, stdout) == output_length && fflush(stdout) == 0;",
    "  if (tracing) {",
    "    t4 = monotonic_ns();",
    "    fprintf(stderr, \"K_TRACE_PHASES backend=llvm ipc_read_ns=%llu decode_ns=0 flat_in_ns=0 eval_ns=%llu flat_out_ns=0 encode_ns=%llu ipc_write_ns=0 total_ns=%llu\\n\",",
    "      (unsigned long long)(t1 >= t0 ? t1 - t0 : 0),",
    "      (unsigned long long)(t2 >= t1 ? t2 - t1 : 0),",
    "      (unsigned long long)(t3 >= t2 ? t3 - t2 : 0),",
    "      (unsigned long long)(t4 >= t3 ? t4 - t3 : 0),",
    "      (unsigned long long)(t4 >= t0 ? t4 - t0 : 0));",
    "    fflush(stderr);",
    "  }",
    "  free(output_payload);",
    "  k_wire_input_free(input);",
    "  k_wire_prefix_free(output_prefix);",
    "  k_rt_free(rt);",
    "  if (!ok) return wire_error(4, \"could not encode or write k-wire output\");",
    "  return 0;",
    "}",
    ""
  ].join("\n");
}

export function compileLLVMToExecutable(llvm, outputPath, { driver = stdioDriverSource(), tmpPrefix = "k-llvm-build-", clangOpt = "-O3" } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), tmpPrefix));
  try {
    const llPath = path.join(tmpDir, "program.ll");
    const driverPath = path.join(tmpDir, "driver.c");
    fs.writeFileSync(llPath, llvm);
    fs.writeFileSync(driverPath, driver);
    runCommand("clang", [
      ...(Array.isArray(clangOpt) ? clangOpt : String(clangOpt).split(/\s+/).filter(Boolean)),
      "-Wno-override-module",
      "-Iruntime",
      "runtime/krt.c",
      driverPath,
      llPath,
      "-o",
      path.resolve(outputPath)
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function compileObjectToExecutable(
  object,
  outputPath,
  {
    relation = object.main,
    inputPattern = null,
    runtimeMode = "fast",
    clangOpt = "-O3"
  } = {}
) {
  const { inputPattern: compiledInputPattern, outputPattern, llvm } =
    compileObjectToLLVM(object, {
      relation,
      inputPattern:
        inputPattern || inputPatternForObjectRelation(object, relation),
      runtimeMode
    });
  compileLLVMToExecutable(llvm, outputPath, {
    driver: stdioDriverSource({
      inputPattern: compiledInputPattern,
      outputPattern
    }),
    clangOpt
  });
}

export function compileKVMToExecutable(kvmInput, outputPath, {
  entry = null,
  inputPattern = null,
  runtimeMode = "fast",
  clangOpt = "-O3"
} = {}) {
  let kvm = kvmInput;
  if (kvm?.format === "k-vm") {
    if (kvm.layer === "KVM-P" && inputPattern) {
      kvm = specializeKVM(kvm, inputPattern);
    }
  }
  const functions = kvm.functions || (typeof kvm === "object" && !Array.isArray(kvm) ? kvm : null);
  if (!functions) throw new Error("Expected .kvm input to contain a functions object");
  const entryFunc = entry || kvm.entry || kvm.relation || "__main__";
  const mainFunc = functions[entryFunc];
  if (!mainFunc) throw new Error(`No kVM entry function '${entryFunc}' found`);
  const compiledInputPattern = inputPattern || mainFunc?.inputPattern || kvm.inputPattern;
  const outputPattern = mainFunc?.outputPattern || kvm.outputPattern;
  const llvm = compileKVMModuleToLLVM(entryFunc, functions, {
    relation: entryFunc,
    inputPattern: compiledInputPattern,
    outputPattern,
    runtimeMode
  });
  compileLLVMToExecutable(llvm, outputPath, {
    driver: stdioDriverSource({
      inputPattern: compiledInputPattern,
      outputPattern
    }),
    clangOpt
  });
}

/** Builds the program argument of a command: a `.kvm` file, an object file or K source. */
export async function compileInputToExecutable(
  input,
  outputPath,
  { libraries, useSpecs, stdin, relation, entry, ...options }
) {
  if (input.kind === "kvm") {
    const kvm = JSON.parse(fs.readFileSync(input.path, "utf8"));
    compileKVMToExecutable(kvm, outputPath, { entry, ...options });
    return;
  }
  const object = await compileProgramInputToObject(input, { libraries, useSpecs, stdin });
  compileObjectToExecutable(object, outputPath, { relation: relation || object.main, ...options });
}

export function compileObjectAndRun(
  object,
  {
    relation = object.main,
    input,
    expected = null,
    inputPattern = null
  }
) {
  const { llvm } = compileObjectToLLVM(object, {
    relation,
    inputPattern:
      inputPattern || inputPatternForObjectValue(object, input, relation)
  });
  return compileAndRunLLVM(llvm, { input, expected });
}
