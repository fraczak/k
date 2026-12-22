// Specification oracle for the small catalog in foreign/examples. No loading,
// fetching, linking or changes to the compiler's name resolution.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { compileLibrary, loadLibrary } from "../../object.mjs";
import { hash, isFullHash } from "../../hash.mjs";
import { parseValue } from "../../valueIO.mjs";
import { patternFromFilter } from "../../codecs/runtime/pattern-k.mjs";
import { refinePatternForValue } from "../../codecs/runtime/codec.mjs";
import { propertyListToPattern } from "../../codecs/runtime/pattern-json.mjs";
import { STRING_PATTERN_PROPERTY_LIST, stringValueToText } from "../../codecs/string-codec.mjs";
import { schemasEquivalent } from "../../ktvm/schema.mjs";
import { closedPatternToCodeHash } from "../../repl-codecs.mjs";
import { IEEE_MUL_HASH, ieeeMulPatterns } from "../../uvm/ieee-mul-provider.mjs";

export const read = name => readFileSync(new URL("../../foreign/" + name, import.meta.url), "utf8");
export const digest = text => createHash("sha256").update(text).digest("hex");
const source = read("context.k");
const core = loadLibrary(compileLibrary(read("../core.k")));
const imports = { libraries: [core], useSpecs: ["list[] string[]"] };
export const shape = patternFromFilter(source, imports);
const contextPattern = propertyListToPattern(shape);
export const contextName = compileLibrary(source, imports).patternAlias.context;
const catalog = compileLibrary(read("examples/contracts.k"));
const { list } = core.patternAlias;
const { vectors, images, result } = catalog.patternAlias;
const { left } = catalog.relAlias;
const { input, output } = ieeeMulPatterns();
const mul = [input, output].map(closedPatternToCodeHash);
const arities = new Map(Object.entries(catalog.patternAlias).map(([, name]) =>
  [name, catalog.patterns[name].params.length]));
arities.set(list, core.patterns[list].params.length);
for (const name of mul) arities.set(name, 0);
const relations = new Set([left, IEEE_MUL_HASH]);

function requireCase(condition, code) {
  if (!condition) throw new Error(code);
}

function sequence(value) {
  const items = [];
  while (value !== "nil") {
    items.push(value.cons.car);
    value = value.cons.cdr;
  }
  return items;
}

// Only the declared string[] positions contain text. Other lists
// (bindings, arguments and write paths) retain their cons/nil structure.
function unpack(value, node = 0) {
  const [kind, edges] = shape[node];
  if (schemasEquivalent(shape, node, STRING_PATTERN_PROPERTY_LIST, 0)) {
    const text = stringValueToText(value, { canonical: true });
    requireCase(text, "TEXT");
    return text;
  }
  if (kind === "closed-product") {
    return Object.fromEntries(edges.map(([name, child]) => [name, unpack(value.product[name], child)]));
  }
  const target = edges.find(([tag]) => tag === value.tag)[1];
  return shape[target][0] === "closed-product" && !shape[target][1].length
    ? value.tag : { [value.tag]: unpack(value.value, target) };
}

function reference(name, expected, other) {
  requireCase(isFullHash(name), "NAME");
  requireCase(expected.has(name), other.has(name) ? "KIND" : "UNRESOLVED");
}

function term(t, variables) {
  if (t.variable !== undefined) {
    if (!variables.has(t.variable)) {
      requireCase(t.variable === String(variables.size), "VARIABLE");
      variables.add(t.variable);
    }
    return t;
  }
  if (t.resource !== undefined) {
    requireCase(["example.org/Image@1", "example.org/Vector@1"].includes(t.resource), "RESOURCE");
    return t;
  }
  const { name, args } = t.pattern;
  reference(name, arities, relations);
  const children = sequence(args);
  requireCase(children.length === arities.get(name), "ARITY");
  return { name, args: children.map(child => term(child, variables)) };
}

function token(text) {
  return Buffer.byteLength(text, "utf8") + "#" + text;
}

function encodeTerm(t) {
  if (t.variable !== undefined) return "V" + token(t.variable);
  if (t.resource !== undefined) return "R" + token(t.resource);
  return "P" + token(t.name) + token(String(t.args.length)) + t.args.map(encodeTerm).join("");
}

export function preimage({ relation: { define } }) {
  const { input, output } = define.signature;
  return "K.foreign.v1;" + token(define.operation) + token(define.spec) +
    encodeTerm(input) + encodeTerm(output);
}

export function identity(binding) {
  return binding.relation.substitute?.name ?? hash(preimage(binding));
}

const variable = { variable: "0" };
const vector = { resource: "example.org/Vector@1" };
const image = { resource: "example.org/Image@1" };
const resultOf = type => ({ name: result, args: [type] });
const operations = new Map([
  ["example.org/first@1", [{ name: list, args: [variable] }, resultOf(variable), "first.txt"]],
  ["example.org/add@1", [{ name: vectors, args: [vector, vector] }, resultOf(vector), "add.txt"]]
]);
const bodies = new Map([
  [left, [{ name: images, args: [image, image] }, image]],
  [IEEE_MUL_HASH, mul.map(name => ({ name, args: [] }))]
]);

function checkPath(type, path) {
  // Only these two fixture skeletons have resource-bearing fields.
  for (const step of path) {
    const labels = type?.name === vectors ? ["dst", "src"] :
      type?.name === images ? ["left", "right"] : [];
    const index = labels.indexOf(step.field);
    requireCase(index >= 0, "WRITE");
    type = type.args[index];
  }
  requireCase(type.resource, "WRITE");
}

function provider(p, input) {
  if (p.artifact.git) {
    const { commit, path } = p.artifact.git;
    requireCase(/^(sha1:[0-9a-f]{40}|sha256:[0-9a-f]{64})$/.test(commit) &&
      path.split("/").every(part => part && part !== ".." && part !== "."), "PIN");
  } else {
    requireCase(/^[0-9a-f]{64}$/.test(p.artifact.sha256), "PIN");
  }
  if (p.writes === "unknown") return p;
  const paths = sequence(p.writes.only).map(sequence);
  for (const path of paths) checkPath(input, path);
  requireCase(new Set(paths.map(path => JSON.stringify(path))).size === paths.length, "WRITE");
  return { ...p, writes: paths };
}

export function readContext(text) {
  let value;
  try {
    value = parseValue(text);
    // The closed wire encoder emits only declared fields. Check the entire
    // tree, including extra fields and the payloads of unit variants.
    refinePatternForValue(contextPattern, value);
  } catch (cause) {
    throw new Error("SHAPE", { cause });
  }
  const seen = new Set();
  return sequence(unpack(value)).map(({ relation, when, provider: implementation }) => {
    const { define, substitute } = relation;
    const declaration = define ?? substitute;
    const { signature } = declaration;
    const variables = new Set();
    const input = term(signature.input, variables);
    const output = term(signature.output, variables);
    if (substitute) reference(substitute.name, relations, arities);
    const contract = define ? operations.get(define.operation) : bodies.get(substitute.name);
    requireCase(contract, "UNRESOLVED");
    if (define) requireCase(define.spec === digest(read("examples/" + contract[2])), "SPEC");
    requireCase(encodeTerm(input) === encodeTerm(contract[0]) &&
      encodeTerm(output) === encodeTerm(contract[1]), "SIGNATURE");
    declaration.signature = { input, output };
    const binding = { relation, when, provider: provider(implementation, input) };
    const name = identity(binding);
    requireCase(!seen.has(name), "DUPLICATE");
    seen.add(name);
    return binding;
  });
}
