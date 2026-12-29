// Feed both the source grammars and the actual numeric blocks to Lean.
// The rank and address tables are witnesses. SimpleImage checks them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compileObject, hydrateObject } from "../object.mjs";
import { patternFromFilter } from "../codecs/runtime/pattern-k.mjs";
import { readFactorArtifacts } from "../factorization/artifacts.mjs";
import { compileTransformations, factorize } from "../factorization/index.mjs";
import { bind, ports } from "../factorization/patterns.mjs";
import { lowerGrammars } from "../factorization/simple-c.mjs";
import { simpleGrammar, wordOrder } from "../factorization/simple.mjs";

const list = xs => "[" + xs.join(", ") + "]";
const arm = (xs, render) => xs ? "some " + render(xs) : "none";
const instruction = op => {
  if (op.push) return ".push " + list(op.push);
  if (op.emit !== undefined) return ".emit " + op.emit;
  if (op.reject !== undefined) return ".reject " + op.reject;
  return `.read (${arm(op.read[0], list)}) (${arm(op.read[1], list)})`;
};

function certificate(grammars) {
  const { starts, instructions, actions, errors } = lowerGrammars(grammars);
  // Each dead rule owns a slot, even if its diagnostic repeats.
  const diagnostics = ["Truncated wire payload", "Invalid union ordinal in wire payload"];
  const names = [];
  const ranks = [];
  const words = [];
  const rules = [];
  let maxArm = 0n;
  const entries = [];
  for (const grammar of grammars) {
    const w = words.length;
    const r = rules.length;
    const body = xs => list(xs.map(s => {
      if (s.word !== undefined) return ".word " + (w + s.word);
      if (s.read !== undefined) return ".read " + (r + s.read);
      return ".letter " + actions.indexOf(s);
    }));
    const cost = xs => xs.reduce((n, s) =>
      n + 1n + (s.word === undefined ? 0n : ranks[w + s.word]), 0n);
    for (const i of wordOrder(grammar.words).ready) ranks[w + i] = cost(grammar.words[i]);
    grammar.words.forEach((xs, i) => {
      names.push(".word " + (w + i));
      words.push(body(xs));
    });
    grammar.rules.forEach((rule, i) => {
      names.push(".read " + (r + i));
      if (rule.error) {
        rules.push(".dead " + (diagnostics.push(rule.error) - 1));
      } else {
        for (const xs of [rule[0], rule[1]]) {
          if (xs && cost(xs) > maxArm) maxArm = cost(xs);
        }
        rules.push(`.choice (fun b => if b then ${arm(rule[1], body)} else ${arm(rule[0], body)})`);
      }
    });
    while (names.length < instructions.length && instructions[names.length].emit !== undefined) {
      names.push(".letter " + instructions[names.length].emit);
    }
    entries.push(body(grammar.start));
  }

  assert.deepEqual(diagnostics, errors);
  console.log(`def source : Tables := ⟨${list(words)}, ${list(rules)}⟩
def ranks : List Nat := ${list(ranks)}
def rank (i : Nat) := ranks[i]?.getD 0
def names := numbering ${list(names)}
def image : Image := ${list(instructions.map(instruction))}
theorem boundOK : source.checkBound rank ${maxArm} = true := by decide +kernel`);
  for (const [i, entry] of entries.entries()) {
    console.log(`
def start${i} : Body := ${entry}
theorem checked${i} : check (source.grammar start${i}) names image ${list(starts[i])} = true :=
  by decide +kernel
def instance${i} := @validated _ _ _ _ (Tables.bound boundOK start${i}) checked${i}
#print axioms instance${i}`);
  }
  return actions;
}

// Graphs and letters are exported separately. One label dictionary across
// all three graphs preserves equality, and list order fixes each ordinal.
function boundary(name, signature, actual, { mapping, extra = [], saved } = {}) {
  const binding = bind(signature, actual);
  const witness = { input: [], output: [] };
  const generated = compileTransformations(signature, binding, witness);
  console.log("namespace " + name);
  // Reconstruct the word keys and elimination mask, then check the
  // productions read from disk when a saved pair was supplied.
  const pair = saved ?? compileTransformations(signature, binding);
  assert.deepEqual(pair, generated);
  const actions = certificate([pair.input, pair.output, ...extra]);
  const labels = new Map();
  function label(l) {
    if (!labels.has(l)) labels.set(l, labels.size);
    return labels.get(l);
  }
  function graph(nodes) {
    const table = nodes.map(([kind, edges]) => {
      if (kind === "any") return ".any";
      const shape = kind.endsWith("product") ? ".prod" : ".sum";
      const children = edges.map(([l, i]) => `(${label(l)}, ${i})`);
      return `${shape} ${kind.startsWith("open-")} ${list(children)}`;
    });
    return list(table);
  }
  function letter(a) {
    switch (a.op) {
      case "advance": return ".advance";
      case "emit": case "copy":
        assert.ok(a.bit === 0 || a.bit === 1);
        return `.${a.op} ${Boolean(a.bit)}`;
      case "begin": return `.beginSpan ${a.role} ${a.source}`;
      case "end": return ".endSpan";
      case "open": return `.startRow ${a.role}`;
      case "close": return `.closeRow ${a.role}`;
      case "fbegin": return `.field ${label(a.label)} ${a.source}`;
      case "fend": return `.endField ${label(a.label)}`;
      case "lookup": case "popen": return `.${a.op} ${a.role} ${a.dest}`;
      case "end_lookup": return ".endLookup";
      case "gap": return `.gap ${label(a.label)} ${a.dest}`;
      case "pclose": return `.pclose ${a.role}`;
      case "end_prod": return ".endProd";
      default: throw new Error("Unknown proof letter " + a.op);
    }
  }
  const keys = [], dead = [];
  for (const side of ["input", "output"]) {
    for (const { key, dead: eliminated } of witness[side]) {
      const symbol = key === "handle" ? ".handle" : key.startsWith("scan:")
        ? ".scan " + key.slice(5) : `.${side} ${key.replace(":", " ")}`;
      keys.push(symbol);
      if (eliminated) dead.push(symbol);
    }
  }
  const { input, output } = ports(signature);
  console.log(`
def actual : List Node := ${graph(actual)}
def layout : Layout := ⟨graph actual, graph ${graph(signature)}, graph ${graph(binding.output)}⟩
def rulesFor (start : Body) : Rules :=
  ⟨source.grammar start, ${list(keys)}, ${list(actions.map(letter))}, ${list(dead)}⟩
theorem links : (rulesFor start0).keys.all (aligned (rulesFor start0).keys layout) = true :=
  by decide +kernel
theorem verifiedIn : (rulesFor start0).valid layout = true := by decide +kernel
theorem verifiedOut : (rulesFor start1).valid layout = true := by decide +kernel
theorem inputEntry : (rulesFor start0).entry (.input 0 ${input}) = true := by decide +kernel
theorem outputEntry : (rulesFor start1).entry (.output ${output} 0) = true := by decide +kernel
def pre := @checked_input layout (rulesFor start0) _ _ links verifiedIn inputEntry _ _ _ checked0
def post := @Rules.output_correct (rulesFor start1) _ _ _ _ _ _ verifiedOut outputEntry checked1
#print axioms pre
#print axioms post`);
  if (mapping) {
    console.log(`
def portMap (i : Nat) := (${list(mapping)} : List Nat)[i]?.getD 0
theorem preserves : ImageOf layout portMap :=
  image_ok (src := actual) (by decide +kernel)
def roundtrip := @checked_roundtrip layout (rulesFor start0) (rulesFor start1)
  portMap 0 ${input} links preserves verifiedIn verifiedOut inputEntry outputEntry
  _ _ _ _ checked0 checked1
#print axioms roundtrip`);
  }
  if (name === "RecursiveRow") {
    // Both changes leave control flow and numeric addresses untouched.
    // Checking the instruction table alone would miss them.
    console.log(`
example : ({ rulesFor start0 with letters := (rulesFor start0).letters.map (
    fun | .advance => .emit false | a => a) } : Rules).valid layout = false :=
  by decide +kernel
example : ({ rulesFor start1 with letters := (rulesFor start1).letters.map (
    fun | .gap l t => .gap l (t + 1) | a => a) } : Rules).valid layout = false :=
  by decide +kernel
example : ({ rulesFor start0 with dead := [.input 0 ${input}] } : Rules).valid layout = false :=
  by decide +kernel`);
  }
  console.log("end " + name);
}

console.log(`import formal.BoundaryInstance
open SimpleGrammar Boundary
set_option maxRecDepth 8192
set_option maxHeartbeats 4000000`);

const signature = source => factorize(hydrateObject(compileObject(source))).signature;
const args = process.argv.slice(2);
if (args[0] === "--artifacts" && args.length === 2) {
  const read = name => readFileSync(join(args[1], name), "utf8");
  const { plan, binding, grammars } = readFactorArtifacts({
    factor: read("factor.kir.json"), input: read("input.cfg"), output: read("output.cfg")
  });
  boundary("SavedPair", plan.signature, binding.input, { saved: grammars });
} else if (args.length === 2) {
  const [program, pattern] = args;
  boundary("UserPair", signature(program), patternFromFilter("?" + pattern));
} else if (args.length) {
  throw new Error("Expected K source and effective input pattern, or --artifacts directory");
} else {
  const partial = simpleGrammar(({ choice, dead }) => choice([[], dead("dead"), [{ op: "advance" }]]));
  boundary("RecursiveRow", signature("?<{X item, R next, ...} node, {} stop, ...> = R ()"),
    patternFromFilter("?<{{} a, <{} x, {} y> item, L next} node, {} stop, {} z, ...> = L"),
    { mapping: [0, 1, 2, 3], extra: [partial] });
  boundary("WiderTags", signature("?{X left, X right} ()"),
    patternFromFilter("?{<{} b, {} z, ...> left, <{} a, {} y, ...> right}"),
    { mapping: [0, 1, 2, 1] });
  boundary("Projection", signature("?{X x, ...} .x"),
    patternFromFilter("?{{} a, <{} c> x, {} z}"));
  boundary("DeadArm", signature("()"), [
    ["closed-union", [["bad", 1], ["ok", 3]]],
    ["closed-product", [["x", 2]]],
    ["closed-union", [["loop", 1]]],
    ["closed-product", []]
  ], { mapping: [0, 1, 2, 3] });
}
