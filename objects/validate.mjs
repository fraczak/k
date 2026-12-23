#!/usr/bin/env node

import { argv, stdout } from "node:process";
import { readInput, runCommand, splitOptions } from "../codecs/runtime/cli-entry.mjs";
import { decodeObject } from "../object.mjs";
import { KIR_FORMAT, KIR_VERSION, objectToKIRP } from "../kir.mjs";
import { isIntrinsic } from "../intrinsics.mjs";

const TYPE_DERIVATION_STATUSES = new Set(["converged", "not-converged", "unknown"]);
const KIR_PATTERN_KINDS = new Set([
  "any",
  "open-product",
  "closed-product",
  "open-union",
  "closed-union",
  "type"
]);
const EXPRESSION_OPS = new Set([
  "identity",
  "empty",
  "dot",
  "div",
  "vid",
  "code",
  "filter",
  "ref",
  "comp",
  "union",
  "product"
]);

function fail(message) {
  throw new Error(message);
}

function isObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function assertObject(value, path) {
  if (!isObject(value)) fail(`${path} must be an object`);
}

function assertString(value, path) {
  if (typeof value !== "string") fail(`${path} must be a string`);
}

function assertArray(value, path) {
  if (!Array.isArray(value)) fail(`${path} must be an array`);
}

function assertInteger(value, path) {
  if (!Number.isInteger(value)) fail(`${path} must be an integer`);
}

function validateStatus(status, path) {
  if (!TYPE_DERIVATION_STATUSES.has(status)) {
    fail(`${path} must be one of ${[...TYPE_DERIVATION_STATUSES].join(", ")}`);
  }
}

function assertCodeName(name, path, codeNames) {
  assertString(name, path);
  if (!codeNames.has(name)) fail(`${path} references missing code ${name}`);
}

function assertNodeId(id, path, nodeCount) {
  assertInteger(id, path);
  if (id < 0 || id >= nodeCount) fail(`${path} is out of range`);
}

// The fields that hold the parts of each kind of expression, and the expression of a product field.
const OBJECT_FIELDS = {
  dot: "dot", div: "div", vid: "vid", comp: "comp", union: "union", product: "product", expression: "exp"
};
const KIR_FIELDS = {
  dot: "label", div: "tag", vid: "tag", comp: "items", union: "items", product: "fields", expression: "expr"
};

function validateObjectExp(exp, path, relNames, codeNames) {
  assertObject(exp, path);
  assertString(exp.op, `${path}.op`);
  if (exp.patterns != null) {
    assertArray(exp.patterns, `${path}.patterns`);
    exp.patterns.forEach((id, index) => assertInteger(id, `${path}.patterns[${index}]`));
  }
  if (!EXPRESSION_OPS.has(exp.op)) fail(`${path}.op has unsupported value ${exp.op}`);
  if (exp.op === "filter") validateObjectFilter(exp.filter, `${path}.filter`, codeNames);
  validateParts(exp, path, OBJECT_FIELDS, relNames, codeNames, (child, childPath) =>
    validateObjectExp(child, childPath, relNames, codeNames));
}

function validateParts(exp, path, fields, relNames, codeNames, validateChild) {
  const parts = exp[fields[exp.op]];
  const partsPath = `${path}.${fields[exp.op]}`;
  switch (exp.op) {
    case "dot":
    case "div":
    case "vid":
      assertString(parts, partsPath);
      break;
    case "code":
      assertCodeName(exp.code, `${path}.code`, codeNames);
      break;
    case "ref":
      assertString(exp.ref, `${path}.ref`);
      if (!isIntrinsic(exp.ref) && !relNames.has(exp.ref)) {
        fail(`${path}.ref references missing relation ${exp.ref}`);
      }
      break;
    case "comp":
    case "union":
      assertArray(parts, partsPath);
      parts.forEach((child, index) => validateChild(child, `${partsPath}[${index}]`));
      break;
    case "product":
      assertArray(parts, partsPath);
      parts.forEach((field, index) => {
        assertObject(field, `${partsPath}[${index}]`);
        assertString(field.label, `${partsPath}[${index}].label`);
        validateChild(field[fields.expression], `${partsPath}[${index}].${fields.expression}`);
      });
      break;
  }
}

function validateObjectFilter(filter, path, codeNames) {
  assertObject(filter, path);
  if (filter.type === "code") {
    assertCodeName(filter.code, `${path}.code`, codeNames);
  }
  if (filter.fields != null) {
    assertObject(filter.fields, `${path}.fields`);
    for (const [label, child] of Object.entries(filter.fields)) {
      validateObjectFilter(child, `${path}.fields.${label}`, codeNames);
    }
  }
}

function validateTypePatternGraph(graph, path, codeNames) {
  assertObject(graph, path);
  const nodes = graph.patterns?.nodes;
  const parent = graph.patterns?.parent;
  assertArray(nodes, `${path}.patterns.nodes`);
  assertArray(parent, `${path}.patterns.parent`);
  if (parent.length > nodes.length) {
    fail(`${path}.patterns.parent length must not exceed nodes length`);
  }

  nodes.forEach((node, index) => {
    assertObject(node, `${path}.patterns.nodes[${index}]`);
    assertString(node.pattern, `${path}.patterns.nodes[${index}].pattern`);
    if (node.pattern === "type") {
      assertCodeName(node.type, `${path}.patterns.nodes[${index}].type`, codeNames);
    }
  });

  parent.forEach((parentId, index) => {
    if (parentId != null) assertNodeId(parentId, `${path}.patterns.parent[${index}]`, nodes.length);
  });

  assertArray(graph.edges, `${path}.edges`);
  if (graph.edges.length > nodes.length) {
    fail(`${path}.edges length must not exceed nodes length`);
  }
  graph.edges.forEach((edges, source) => {
    if (edges == null) return;
    assertObject(edges, `${path}.edges[${source}]`);
    for (const [label, dests] of Object.entries(edges)) {
      assertArray(dests, `${path}.edges[${source}].${label}`);
      dests.forEach((target, index) =>
        assertNodeId(target, `${path}.edges[${source}].${label}[${index}]`, nodes.length));
    }
  });

  assertObject(graph.codeId || {}, `${path}.codeId`);
  for (const [code, id] of Object.entries(graph.codeId || {})) {
    if (!codeNames.has(code)) fail(`${path}.codeId references missing code ${code}`);
    assertNodeId(id, `${path}.codeId.${code}`, nodes.length);
  }
}

export function validateObjectPayload(object) {
  assertObject(object, "object");
  if (object.format !== "k-object") fail("object.format must be k-object");
  assertObject(object.codes || {}, "object.codes");
  assertObject(object.rels || {}, "object.rels");
  assertObject(object.relAlias || {}, "object.relAlias");
  assertObject(object.patternAlias || {}, "object.patternAlias");
  assertObject(object.meta || {}, "object.meta");
  assertObject(object.compileStats || {}, "object.compileStats");

  if (object.main != null) {
    assertString(object.main, "object.main");
    if (!(object.main in object.rels)) fail(`object.main references missing relation ${object.main}`);
  }

  const codeNames = new Set(Object.keys(object.codes || {}));
  const relNames = new Set(Object.keys(object.rels || {}));

  for (const [name, hash] of Object.entries(object.relAlias || {})) {
    assertString(hash, `object.relAlias.${name}`);
    if (!relNames.has(hash) && !relNames.has(name) && !hash.startsWith("@")) {
      fail(`object.relAlias.${name} references missing relation ${hash}`);
    }
  }

  for (const [name, hash] of Object.entries(object.patternAlias || {})) {
    assertString(hash, `object.patternAlias.${name}`);
  }

  for (const [name, rel] of Object.entries(object.rels || {})) {
    assertObject(rel, `object.rels.${name}`);
    validateObjectExp(rel.def, `object.rels.${name}.def`, relNames, codeNames);
    assertObject(rel.typeDerivation || {}, `object.rels.${name}.typeDerivation`);
    validateStatus(rel.typeDerivation?.status || "unknown", `object.rels.${name}.typeDerivation.status`);
    validateTypePatternGraph(rel.typePatternGraph, `object.rels.${name}.typePatternGraph`, codeNames);
  }

  for (const [hash, entry] of Object.entries(object.meta || {})) {
    assertObject(entry, `object.meta.${hash}`);
    if (!["code", "rel", "pattern"].includes(entry.type)) {
      fail(`object.meta.${hash}.type must be code, rel, or pattern`);
    }
    assertArray(entry.origins || [], `object.meta.${hash}.origins`);
  }

  return object;
}

function validateKIRExp(exp, path, nodeCount, relNames, codeNames) {
  assertObject(exp, path);
  assertString(exp.op, `${path}.op`);
  if (!EXPRESSION_OPS.has(exp.op)) fail(`${path}.op has unsupported value ${exp.op}`);
  if (exp.patterns != null) {
    assertArray(exp.patterns, `${path}.patterns`);
    exp.patterns.forEach((id, index) => assertNodeId(id, `${path}.patterns[${index}]`, nodeCount));
  }
  if (exp.op === "filter") assertObject(exp.filter, `${path}.filter`);
  validateParts(exp, path, KIR_FIELDS, relNames, codeNames, (child, childPath) =>
    validateKIRExp(child, childPath, nodeCount, relNames, codeNames));
}

function validateKIRPatternGraph(patternGraph, path, codeNames) {
  assertObject(patternGraph, path);
  assertArray(patternGraph.nodes, `${path}.nodes`);
  const nodeCount = patternGraph.nodes.length;
  patternGraph.nodes.forEach((node, index) => {
    const nodePath = `${path}.nodes[${index}]`;
    assertObject(node, nodePath);
    if (node.id !== index) fail(`${nodePath}.id must be ${index}`);
    if (!KIR_PATTERN_KINDS.has(node.kind)) fail(`${nodePath}.kind is unsupported`);
    if (node.kind === "type") assertCodeName(node.code, `${nodePath}.code`, codeNames);
    if (node.edges == null) return;
    assertArray(node.edges, `${nodePath}.edges`);
    node.edges.forEach((edge, edgeIndex) => {
      assertObject(edge, `${nodePath}.edges[${edgeIndex}]`);
      assertString(edge.label, `${nodePath}.edges[${edgeIndex}].label`);
      assertNodeId(edge.target, `${nodePath}.edges[${edgeIndex}].target`, nodeCount);
    });
  });

  assertObject(patternGraph.sourceNodeMap || {}, `${path}.sourceNodeMap`);
  for (const [sourceId, kirId] of Object.entries(patternGraph.sourceNodeMap || {})) {
    if (!/^\d+$/.test(sourceId)) fail(`${path}.sourceNodeMap key ${sourceId} must be an integer string`);
    assertNodeId(kirId, `${path}.sourceNodeMap.${sourceId}`, nodeCount);
  }
}

export function validateKIRP(kir) {
  assertObject(kir, "kir");
  if (kir.format !== KIR_FORMAT) fail(`kir.format must be ${KIR_FORMAT}`);
  if (kir.version !== KIR_VERSION) fail(`kir.version must be ${KIR_VERSION}`);
  if (kir.layer !== "KIR-P") fail("kir.layer must be KIR-P");
  if (kir.kind !== "executable" && kir.kind !== "library") fail("kir.kind must be executable or library");
  assertObject(kir.codes || {}, "kir.codes");
  assertObject(kir.rels || {}, "kir.rels");
  assertObject(kir.relAlias || {}, "kir.relAlias");
  assertObject(kir.compileStats || {}, "kir.compileStats");
  assertObject(kir.meta || {}, "kir.meta");

  if (kir.kind === "executable") {
    assertString(kir.main, "kir.main");
    if (!(kir.main in kir.rels)) fail(`kir.main references missing relation ${kir.main}`);
  } else if (kir.main !== null) {
    fail("library KIR must have main: null");
  }

  const codeNames = new Set(Object.keys(kir.codes || {}));
  const relNames = new Set(Object.keys(kir.rels || {}));

  for (const [name, rel] of Object.entries(kir.rels || {})) {
    assertObject(rel, `kir.rels.${name}`);
    validateStatus(rel.typeDerivation?.status || "unknown", `kir.rels.${name}.typeDerivation.status`);
    validateKIRPatternGraph(rel.patternGraph, `kir.rels.${name}.patternGraph`, codeNames);
    const nodeCount = rel.patternGraph.nodes.length;
    for (const field of ["inputPattern", "outputPattern"]) {
      if (rel[field] != null) assertNodeId(rel[field], `kir.rels.${name}.${field}`, nodeCount);
    }
    validateKIRExp(rel.body, `kir.rels.${name}.body`, nodeCount, relNames, codeNames);
  }

  return kir;
}

function helpText() {
  const prog = argv[1] || "validate.mjs";
  return [
    "Validate a k .ko/.klib object or KIR-P JSON file.",
    "",
    `Usage: ${prog} [options] [input-file]`,
    "",
    "Arguments:",
    "  input-file     Input .ko/.klib file, or KIR JSON with --kir.",
    "                 Reads stdin when omitted.",
    "",
    "Options:",
    "  --kir          Validate input as KIR-P JSON instead of an object.",
    "  -h, --help     Show this help.",
    "",
    "Object validation also validates the derived KIR-P export view.",
    "",
    "Examples:",
    `  ${prog} program.ko`,
    `  ${prog} --kir program.kir.json`
  ].join("\n");
}

async function main(args) {
  const { values, rest: [inputPath] } = splitOptions(args, { "--kir": null }, { strict: true, maxRest: 1 });
  const input = await readInput(inputPath);
  if (values["--kir"]) {
    validateKIRP(JSON.parse(input.toString("utf8")));
    stdout.write("OK KIR-P\n");
    return;
  }

  const object = validateObjectPayload(decodeObject(input));
  validateKIRP(objectToKIRP(object));
  stdout.write(`OK ${object.main == null ? "library" : "object"}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runCommand(helpText, main, { stack: false, helpOnError: true });
}
