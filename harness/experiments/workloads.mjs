import { readFileSync } from "node:fs";
import { Value } from "../../Value.mjs";
import codes from "../../codes.mjs";
import { compileLibrary, loadLibrary, compileObjectBuffer, decodeObject } from "../../object.mjs";
import { relationPatternPropertyList } from "../../kir.mjs";
import { useSpecsFor } from "../../tests/helpers/cli.mjs";
import { parse as integer } from "../../codecs/int.mjs";
import { fromJsonValue } from "../../codecs/djson.mjs";
import { textToStringValue } from "../../codecs/string-codec.mjs";
import { parseModule, compileSchemaExprToPlist } from "../../ktvm/index.mjs";

const unit = Value.product({});

function library(source, dependencies = []) {
  const text = readFileSync(new URL("../../" + source, import.meta.url), "utf8");
  return loadLibrary(compileLibrary(text, { source, libraries: dependencies, use: useSpecsFor(source) }));
}

function bitsLSB(value) {
  let result = Value.variant("_", unit);
  for (const digit of value.toString(2)) result = Value.variant(digit, result);
  return result;
}

function list(elements) {
  return elements.reduceRight((cdr, car) => Value.variant("cons", Value.product({ car, cdr })),
    Value.variant("nil", unit));
}

function operands(size) {
  // Two full-width operands with mixed digits and a carry out of the high bit.
  const high = 1n << BigInt(size - 1);
  const low = high - 1n;
  return [high | (low / 3n), high | (low / 5n)];
}

function arithmeticCases(sizes, operation, asValue) {
  return sizes.map(size => {
    const [x, y] = operands(size);
    return {
      size: String(size),
      input: Value.product({ x: asValue(x), y: asValue(y) }),
      expected: asValue(operation(x, y))
    };
  });
}

export function makeWorkloads() {
  const core = library("core.k");
  const generic = library("lib/generic.k", [core]);
  const integers = library("lib/integer.k", [core]);
  const stream = library("ktvm/fixtures/integer-streaming.k", [core]);
  const ieee = library("lib/ieee.k", [core]);
  const json = library("lib/djson.k", [core, generic, ieee]);

  const listTypes = parseModule(`ktvm 0.1 mono;
    schema $digits = union { 0: $digits, 1: $digits, _: unit };
    schema $list = union { cons: product { car: $digits, cdr: $list }, nil: unit };`);
  const listSchema = compileSchemaExprToPlist(listTypes.schemas[1].expr, listTypes.schemas);
  const listInputs = [[32, 8], [128, 8], [128, 64]].map(([length, width]) => {
    const high = 1n << BigInt(width - 1);
    const elements = Array.from({ length }, (_, i) => bitsLSB(high | BigInt(i)));
    return { size: length + "x" + width, input: list(elements), expected: list(elements.toReversed()) };
  });
  const parses = [[1, 1], [8, 1], [8, 0], [8, 7]].map(([n, digit]) => {
    const text = JSON.stringify(Array.from({ length: n }, () => ({ x: digit, y: "é" })));
    return { size: n + "@" + digit, input: textToStringValue(text), expected: fromJsonValue(JSON.parse(text)) };
  });
  const workloads = [
    { name: "add", lib: stream, entry: "lsb_add", variants: ["default", "4KiB", "noTables", "unfused"],
      cases: arithmeticCases([64, 512], (x, y) => x + y, bitsLSB) },
    { name: "multiply", lib: integers, entry: "times", variants: ["default", "noTables"],
      cases: arithmeticCases([64, 128], (x, y) => x * y, n => integer(String(n))) },
    { name: "identity", lib: decodeObject(compileObjectBuffer("()")), entry: "__main__", schema: listSchema,
      variants: ["default"], cases: listInputs.map(c => ({ ...c, expected: c.input })) },
    { name: "reverse", lib: generic, entry: "reverse", schema: listSchema, variants: ["default", "noUnfold"],
      cases: listInputs },
    { name: "json", lib: json, entry: "parse_json", variants: ["default", "noUnfold"], cases: parses,
      failure: textToStringValue('[{"x":1}') }
  ];
  for (const w of workloads) {
    codes.load(w.lib.codes);
    w.outputSchema = w.schema ?? relationPatternPropertyList(w.lib.rels[w.lib.relAlias[w.entry]], 1);
    w.schema ??= relationPatternPropertyList(w.lib.rels[w.lib.relAlias[w.entry]], 0);
  }
  return workloads;
}
