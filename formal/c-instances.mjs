// Emit only the input bytes for the C probe. On the return trip import
// its tables verbatim, independently of the JavaScript grammar compiler.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Value } from "../Value.mjs";
import { patternFromFilter } from "../codecs/runtime/pattern-k.mjs";
import { encodeToWire } from "../codecs/runtime/prefix-codec.mjs";
import { compileObject, hydrateObject } from "../object.mjs";
import { readFactorArtifacts } from "../factorization/artifacts.mjs";
import { bind, ports } from "../factorization/patterns.mjs";
import { compileFactor, factorize } from "../factorization/index.mjs";
import { BitDeque } from "../ktvm/bit-deque.mjs";
import { frameEnvelopedWire, splitWireHeaderOnly } from "../ktvm/wire.mjs";
import { recursiveAlias } from "../tests/helpers/pattern-shapes.mjs";
import { certificate, pairs, visitCertificate } from "./c-unification.mjs";

const planFor = text => factorize(hydrateObject(compileObject(text)));
const unit = Value.product({});
const tag = (l, v = unit) => Value.variant(l, v);
const product = Value.product;
const pattern = text => patternFromFilter("?" + text);
const wire = (v, text) => encodeToWire(v, text && pattern(text), { preserveOpenProducts: true });

function header(graph, payload = "") {
  const bits = new BitDeque(-1);
  try {
    for (const b of payload) bits.pushBits(Number(b), 1);
    return Buffer.from(frameEnvelopedWire(graph, bits));
  } finally { bits.release(); }
}

function sample(name, text, input, mapping) {
  const plan = planFor(text);
  const program = compileFactor(plan);
  const prepared = program.prepare(input);
  const result = program.run(prepared.wire);
  assert.equal(result.status, "OK");
  const restored = program.restore(prepared, result.wire);
  return { name, signature: plan.signature, input, binding: prepared.binding, mapping,
    closed: prepared.wire, result: result.wire, restored };
}

function cases(args) {
  if (args.length === 2) {
    if (args[0] === "--artifacts") {
      const read = name => readFileSync(join(args[1], name), "utf8");
      const { plan, binding } = readFactorArtifacts({
        factor: read("factor.kir.json"), input: read("input.cfg"), output: read("output.cfg")
      });
      return [{ name: "SavedPair", signature: plan.signature, input: header(binding.input), binding }];
    }
    const { signature } = planFor(args[0]);
    const actual = pattern(args[1]);
    return [{ name: "UserPair", signature, input: header(actual), binding: bind(signature, actual) }];
  }
  if (args.length) throw new Error("Expected K source and effective input pattern, or --artifacts directory");
  const node = (item, next) => tag("node", product({ a: unit, item: tag(item), next }));
  return [
    sample("Closed", "?<{} a, {} b> ()", wire(tag("b"), "<{} b, ...>"), [0, 1]),
    sample("RecursiveRow", "?<{X item, R next, ...} node, {} stop, ...> = R ()",
      wire(node("x", node("y", tag("z"))),
        "<{{} a, <{} x, {} y> item, L next} node, {} stop, {} z, ...> = L"), [0, 1, 2, 3]),
    sample("WiderTags", "?{X left, X right} ()", wire(product({ left: tag("z"), right: tag("y") }),
      "{<{} b, {} z, ...> left, <{} a, {} y, ...> right}"), [0, 1, 2, 1]),
    sample("Projection", "?{X x, ...} .x", wire(product({ a: unit, x: tag("c"), z: unit }),
      "{{} a, <{} c> x, {} z}")),
    sample("Repeated", "?{X x, ...} {() left, () right}",
      wire(product({ a: unit, x: tag("one"), "λ": tag("two") }))),
    sample("Singleton", "?<...> ()", wire(tag("new"), "<{} new>"), [0, 1]),
    sample("DeadArm", "()", encodeToWire(tag("ok"), [
      ["closed-union", [["bad", 1], ["ok", 3]]],
      ["closed-product", [["x", 2]]],
      ["closed-union", [["loop", 1]]],
      ["closed-product", []]
    ]), [0, 1, 2, 3]),
    sample("ActiveAlias", "()", header(recursiveAlias(), "1"), [0, 1, 0, 3, 2]),
    sample("Visit", "()", wire(unit, "{...}"), [0]),
    // "a" and "z" reach the same zero-bit subtree on opposite sides of "m".
    sample("VisitShared", "()", header([
      ["open-product", [["a", 1], ["m", 3], ["z", 1]]],
      ["open-product", [["x", 2]]],
      ["open-product", []],
      ["closed-union", [["a", 2], ["b", 2]]]
    ], "1")),
    sample("VisitChoice", "()", header([
      ["open-union", [["a", 1], ["b", 2], ["z", 3]]],
      ["open-product", []],
      ["open-product", [["x", 1]]],
      ["open-product", [["dead", 3]]]
    ], "01")),
    sample("VisitUnused", "()", header([
      ["closed-union", [["a", 1], ["b", 2], ["c", 3]]],
      ["any", []],
      ["open-product", []],
      ["open-union", [["leaf", 4]]],
      ["closed-product", []]
    ], "10")),
    // A full 16-entry index must rehash on the second call to field a.
    // The last field then needs a new rule. Both vectors grow in flight.
    sample("VisitGrowth", "()", header([
      ["open-product", Array.from({ length: 17 }, (_, k) =>
        [String.fromCharCode(97 + k), k === 15 ? 1 : k === 16 ? 16 : k + 1])],
      ...Array.from({ length: 16 }, () => ["open-product", []])
    ])),
    sample("VisitRecursive", "()", header([
      ["closed-union", [["next", 1], ["stop", 2]]],
      ["open-product", [["tail", 0]]],
      ["open-product", []]
    ], "001"))
  ];
}

const binary = bytes => Array.from(bytes, x => x.toString(2).padStart(8, "0")).join("");
const headLength = bytes => splitWireHeaderOnly(bytes).headerBitLen;
const cRead = bytes => bytes ? `(KRead){(uint8_t[]){${bytes.join(",")}},0,${bytes.length*8},0}` : "(KRead){0}";
const list = xs => "[" + xs.join(", ") + "]";
const nat = n => { assert.ok(Number.isSafeInteger(n) && n >= 0); return n; };
const bits = s => { assert.match(s, /^[01]*$/); return list(Array.from(s, b => b === "1")); };
const span = s => "⟨" + s.map(nat).join(", ") + "⟩";

function check({ name, signature, binding, mapping, input: wire, closed, result, restored }, obs) {
  const { input, output } = ports(signature);
  console.log(certificate(name, binding.input, signature, input, obs, true, binding.input.length + output));
  if (result) {
    const { rawPlist } = splitWireHeaderOnly(wire);
    const open = rawPlist.some(([kind]) => kind === "open-product");
    assert.equal(!!obs.visit, open, name + " visit enabled");
    if (open) console.log(visitCertificate(name, rawPlist, binary(wire), obs));
  }
  const dst = header(binding.output);
  assert.equal(obs.header, binary(dst).slice(0, headLength(dst)), name + " output pattern");
  const names = new Map();
  function label(l) {
    if (Array.isArray(l)) l = l.map(n => String.fromCodePoint(nat(n))).join("");
    if (!names.has(l)) names.set(l, names.size);
    return names.get(l);
  }
  function graph(nodes) {
    return list(nodes.map(([kind, edges]) => {
      if (kind === "any") return ".any";
      const shape = kind.endsWith("product") ? ".prod" : ".sum";
      return `${shape} ${kind.startsWith("open-")} ${list(edges.map(([l, i]) => `(${label(l)}, ${nat(i)})`))}`;
    }));
  }
  function op([name, ...args]) {
    assert.match(name, /^[a-zA-Z]+$/);
    return "." + [name, ...args.map(x => Array.isArray(x) ? label(x) : nat(x))].join(" ");
  }
  function code(t) {
    return list(t.map(([key, width, arms]) =>
      `⟨${op(key)}, ${nat(width)}, ${list(arms.map(xs => list(xs.map(op))))}⟩`));
  }
  console.log(`namespace ${name}
def source : List Node := ${graph(binding.input)}
def layout : Layout := ⟨graph source, graph ${graph(signature)}, graph ${graph(binding.output)}⟩
def pre : Code := ${code(obs.pre)}
def post : Code := ${code(obs.post)}
def copies : Code := ${code(obs.copies)}
theorem preOK : valid pre layout = true := by decide +kernel
theorem postOK : valid post layout = true := by decide +kernel
theorem links : (keys pre).all (aligned (keys pre) layout) = true := by decide +kernel
theorem first : entry pre 0 (.input 0 ${input}) = true := by decide +kernel
theorem second : entry post 0 (.output ${output} 0) = true := by decide +kernel
def checkedPre := @Boundary.C.input_correct _ _ _ _ _ links preOK first
def checkedPost := @Boundary.C.output_correct _ _ _ _ _ postOK second
#print axioms checkedPre
#print axioms checkedPost`);
  if (mapping) console.log(`def portMap (i : Nat) := (${list(mapping)} : List Nat)[i]?.getD 0
theorem preserves : ImageOf layout portMap := image_ok (src := source) (by decide +kernel)
theorem copiesOK : allCopies copies portMap source layout.dst = true := by decide +kernel
def sufficient := copy_faithful preserves copiesOK
noncomputable def recover (wire : Bits) :=
  @Boundary.C.roundtrip _ _ _ _ _ portMap _ _ links preserves preOK postOK first second
    wire _ ((sufficient wire).choose_spec _ (Nat.le_refl _))
#print axioms recover`);
  if (result) {
    const tail = (buf, start, stop) => {
      assert.equal(start, headLength(buf));
      assert.ok(stop >= start && stop <= buf.length * 8);
      const pad = binary(buf).slice(stop);
      assert.match(pad, /^0{0,7}$/);
      return bits(pad);
    };
    const expect = (buf, payload) => {
      const start = headLength(buf);
      assert.equal(binary(buf).slice(start, start + payload.length), payload);
      tail(buf, start, start + payload.length);
    };
    expect(closed, obs.closed);
    expect(restored, obs.restored);
    const entries = obs.entries.map(([d, kind, x]) => {
      assert.ok(kind === 0 || kind === 1);
      const value = kind ? ".row " + list(x.map(([l, s]) => `(${label(l)}, ${span(s)})`)) : ".single " + span(x);
      return `⟨${nat(d)}, ${value}⟩`;
    });
    const slices = obs.slices.map(([s, d, b]) =>
      `example : recode ${span(s)} ${nat(d)} = some ${bits(b)} := by decide +kernel`);
    console.log(`def saved : Table := ${list(entries)}
def recode := recodeAt copies 2048 ${bits(binary(wire))}
${slices.join("\n")}
theorem inputRun : observePre pre ${input} 2048 ${nat(obs.start)} ${bits(binary(wire).slice(obs.start))} =
  some (${tail(wire, obs.start, obs.stop)}, ⟨${nat(obs.stop)}, saved, ${bits(obs.closed)}, [], [], none⟩) :=
  by unfold observePre; rw [← allocLoop_eq]; decide +kernel
theorem outputRun : observePost post ${output} 2048 ${bits(binary(result).slice(obs.outStart))} saved recode =
  some (${tail(result, obs.outStart, obs.outStop)}, ${bits(obs.restored)}) := by decide +kernel
#print axioms inputRun
#print axioms outputRun`);
  }
  if (name === "RecursiveRow") {
    for (const [table, which, change] of [
      [obs.pre, "beginSpan", a => a[3]--],
      [obs.pre, "call", a => a[1] = obs.pre.length],
      [obs.pre, "emit", a => a[1] ^= 1],
      [obs.post, "gap", a => a[2]++]
    ]) {
      const bad = structuredClone(table);
      const step = bad.flatMap(r => r[2].flat()).find(a => a[0] === which && (which !== "beginSpan" || a[3]));
      change(step);
      console.log(`example : valid ${code(bad)} layout = false := by decide +kernel`);
    }
  }
  console.log("end " + name);
}

const [mode, ...args] = process.argv.slice(2);
const file = mode === "emit" ? undefined : args.shift();
const output = mode === "batches" ? args.shift() : undefined;
const onlyBind = args[0] === "--bind";
const inputs = onlyBind ? pairs(args.slice(1)) : cases(args);
if (mode === "emit") {
  const indices = new Map();
  function operand(graph) {
    if (!indices.has(graph)) {
      const id = "g" + indices.size;
      indices.set(graph, id);
      console.log(`const KRead ${id} = ${cRead(header(graph))};`);
    }
    return indices.get(graph);
  }
  for (const c of inputs) {
    if (onlyBind) {
      console.log(`pair(${operand(c[1])}, ${operand(c[2])});`);
      continue;
    }
    console.log(`observe(${cRead(header(c.signature))}, ${cRead(c.input)}, ${cRead(c.result)});`);
  }
} else if (mode === "check" || mode === "batches") {
  const rows = readFileSync(file, "utf8").trim().split("\n").map(s => JSON.parse(s));
  assert.equal(rows.length, inputs.length);
  const preamble = `import formal.CHeaderWire
${onlyBind ? "" : "import formal.CObservation\nimport formal.CRuleTransfer\nopen Boundary Boundary.C FactorHandles"}
set_option maxRecDepth 8192
set_option maxHeartbeats 4000000`;
  if (onlyBind) {
    const proofs = inputs.map(([name, a, b, expected], i) =>
      certificate(name, a, b, 0, rows[i], expected));
    if (output) {
      // Bound Lean's elaboration state for the exhaustive pair suite.
      for (let i = 0; i < proofs.length; i += 122) {
        writeFileSync(join(output, "Batch" + i + ".lean"),
          [preamble, ...proofs.slice(i, i + 122)].join("\n") + "\n", { flag: "wx" });
      }
    } else console.log([preamble, ...proofs].join("\n"));
  } else {
    console.log(preamble);
    inputs.forEach((c, i) => check(c, rows[i]));
  }
} else throw new Error("Expected emit, check or batches");
