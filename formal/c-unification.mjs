// The two operands come from the caller. The probe returns the
// outcome, the pointer classes and rows, and the emitted header bits.
import assert from "node:assert/strict";
import { compareLabels } from "../ktvm/schema.mjs";
import { splitWireHeaderOnly } from "../ktvm/wire.mjs";
import { patternShapes, recursiveAlias } from "../tests/helpers/pattern-shapes.mjs";
import { patternFromFilter } from "../codecs/runtime/pattern-k.mjs";

const kinds = ["any", "closed-product", "closed-union", "open-product", "open-union"];
const leanKinds = ["any", "closedProduct", "closedUnion", "openProduct", "openUnion"];
const parse = text => patternFromFilter("?" + text);

export function pairs(args) {
  if (args.length === 1 && args[0] === "--small") {
    const shapes = patternShapes();
    assert.equal(shapes.length, 61);
    return shapes.flatMap((a, i) => shapes.map((b, j) => ["Pair" + i + "_" + j, a, b]));
  }
  if (args.length === 2) return [["Supplied", parse(args[0]), parse(args[1])]];
  if (args.length) throw new Error("Expected two K patterns");
  const samples = [
    ["Independent", "{X a, Y b}", "X", true],
    ["Shared", "{X a, X b}", "{<{} z, ...> a, <{} a, ...> b}", true],
    ["OpenRows", "{X a, {} b, ...}", "{{} b, X c, ...}", true],
    ["ClosedRow", "{X a, ...}", "{{} a, {} z}", true],
    ["Cycle", "<{R x} next, {} stop, ...> = R", "<{L x} next, {} end, {} stop> = L", true],
    ["Occurs", "{X a, X b}", "{Y a, {Y x} b}", true],
    ["Nested", "{X a, X b, X c}", "{{Y x, ...} a, {{} x, ...} b, {{} x, {} y} c}", true],
    ["ClosedLeft", "{}", "{X a, ...}", false],
    ["ClosedRight", "<{} a, ...>", "<{} b>", false],
    ["SharedConflict", "{X a, X b}", "{{} a, <{} c> b}", false],
    ["LateConflict", "{X a, X b, X c}", "{{{} x} a, {Y x, ...} b, {{} y, ...} c}", false],
    ["CycleConflict", "<R next, {} end> = R", "<L next, <{} tag> end> = L", false]
  ].map(([name, a, b, success]) => [name, parse(a), parse(b), success]);
  // Prefixes, a combining sequence, a precomposed letter and a non-BMP scalar.
  const row = labels => [["open-product", labels.map(l => [l, 1])], ["closed-product", []]];
  samples.push(["Unicode", row(["a", "aa", "e\u0301", "λ"]), row(["aa", "é", "λ", "🦉"]), true]);
  // Feed raw graphs so that equivalent nodes have not already been
  // merged by the K parser. A one-node and a two-node cycle coincide.
  const product = (...edges) => ["closed-product", edges];
  const both = product(["a", 1], ["b", 2]);
  const wrap = i => product(["x", i]);
  const variable = ["any", []];
  const open = ["open-union", []];
  for (const [name, nodes] of [
    // Five reachable nodes. ASCII a and f differ by five, so the second
    // a must skip the f representative in the same bucket on every pass.
    ["Collision", [product(["a", 1], ["b", 2], ["c", 3]),
      product(["a", 4]), product(["f", 4]), product(["a", 4]), product()]],
    ["ActiveAlias", recursiveAlias()],
    ["Cycles", [both, wrap(1), wrap(3), wrap(2)]],
    ["SharedLeaf", [both, wrap(3), wrap(3), variable]],
    ["DifferentLeaves", [both, wrap(3), wrap(4), variable, variable]],
    ["DifferentOpen", [both, wrap(3), wrap(4), open, open]],
    ["DepthFirst", [both, wrap(3), variable, product()]],
    ["LateSplit", [both, wrap(3), wrap(4), wrap(5), wrap(6), product(), variable]]
  ]) samples.push([name, nodes, [variable], true]);
  // Cover the tag and field widths of all Unicode scalar alternatives.
  const labels = [0, 127, 128, 2047, 2048, 4096, 32768, 53248, 57344, 61440, 63488,
    63744, 64000, 64512, 65024, 65536, 131072, 262144, 524288, 1114111];
  samples.push(["Scalars", row([String.fromCodePoint(...labels)]), [variable], true]);
  const tags = ["X", "{}", "<>", "{...}", "<...>"];
  for (const [i, a] of tags.entries()) for (const [j, b] of tags.entries()) {
    samples.push(["Kind" + i + j, parse(a), parse(b), !i || !j || i % 2 === j % 2]);
  }
  return samples;
}

function index(i) {
  assert.ok(Number.isSafeInteger(i) && i >= 0);
  return `⟨${i},by decide⟩`;
}
function table(name, type, xs, show) {
  return `def ${name} : Fin ${xs.length} → ${type} := fun i =>
  ([${xs.map(show).join(", ")}] : List (${type})).get i`;
}
function string(codes) {
  const chars = codes.map(c => {
    assert.ok(Number.isInteger(c) && c >= 0 && c <= 0x10ffff && (c < 0xd800 || c > 0xdfff));
    return "Char.ofNat " + c;
  });
  return `String.mk [${chars.join(",")}]`;
}
function showRow([k, edges]) {
  const kind = leanKinds[k];
  assert.ok(kind);
  const fields = edges.map(([l, target]) => `(${string(l)}, ${index(target)})`);
  return `⟨.${kind}, [${fields.join(", ")}]⟩`;
}
const codes = l => Array.from(l, c => c.codePointAt(0));
function original(graph, offset) {
  return graph.map(([kind, edges]) => [kinds.indexOf(kind), edges.map(([l, i]) =>
    [codes(l), i + offset])]);
}

// The decoder and the traversal only propose witnesses. Lean checks the
// partial map, the unmodified rows and the entire original bit string.
function headerProof(a, b, root, { binding: { rows, projection }, header }) {
  assert.match(header, /^[01]+$/);
  const bytes = Buffer.from(header.match(/.{1,8}/g).map(s => parseInt(s.padEnd(8, "0"), 2)));
  const { rawPlist, headerBitLen } = splitWireHeaderOnly(bytes);
  assert.equal(headerBitLen, header.length);
  const alphabet = [...new Set([...a, ...b].flatMap(([, edges]) => edges.map(([l]) => l)))];
  alphabet.sort(compareLabels);
  const wire = original(rawPlist, 0);
  const image = rows.map(() => null);
  const todo = [[projection[root], 0]];
  for (const [i, j] of todo) {
    if (image[i] !== null) continue;
    image[i] = j;
    rows[i][1].forEach(([, target], e) => todo.push([target, wire[j][1][e][1]]));
  }
  const k = wire.length;
  const picks = wire.map((_, j) => image.indexOf(j));
  const pops = 1 + wire.reduce((n, [, edges]) => n + edges.length, 0);
  return `open Pattern.CBind.Header
def alphabet : List String := [${alphabet.map(l => string(codes(l))).join(", ")}]
def port : Fin ${projection.length} := ${index(root)}
${table("wireRows", `Row (Fin ${k})`, wire, showRow)}
${table("image", `Option (Fin ${k})`, image, j => j === null ? "none" : "some " + index(j))}
${table("witness", `Fin ${rows.length}`, picks, index)}
def rawBits : List Bool := [${Array.from(header, bit => bit === "1").join(",")}]
theorem sorted : alphabetOK src alphabet := by decide +kernel
theorem verified : valid out wireRows alphabet (proj port) ${index(0)} image witness ${pops} :=
  by decide +kernel
theorem normalForm : Pattern.bind (enumerate src) (covers sorted) equations port =
    some (rows wireRows) := header_eq principal sorted verified
theorem emitted : (Pattern.bind (enumerate src) (covers sorted) equations port).map Header.encode =
    some rawBits := bit_header principal sorted verified (by decide +kernel)
#print axioms emitted`;
}

export function certificate(name, a, b, port, obs, expected, root = 0) {
  const result = obs.binding;
  if (expected !== undefined) assert.equal(result !== null, expected, name);
  const nodes = [...original(a, 0), ...original(b, a.length)];
  assert.deepEqual(obs.operands, nodes, name + " decoded operands");
  const n = nodes.length;
  // Each common-label equation consumes one edge from the active rows.
  // The checker treats exhaustion as inconclusive for either outcome.
  const fuel = 1 + nodes.reduce((cost, [, edges]) => cost + edges.length, 0);
  const proof = [];
  proof.push(`namespace ${name}Binding
open Pattern.CBind
${table("src", `Row (Fin ${n})`, nodes, showRow)}
${table("operands", `Row (Fin ${n})`, obs.operands, showRow)}
theorem inputRows : ∀ i, operands i = src i := by decide +kernel
#print axioms inputRows
def equations : Jobs (Fin ${n}) := [(${index(0)},${index(a.length + port)})]`);
  if (result === null) {
    proof.push(`theorem checked : reject ${fuel} src equations := by decide +kernel
theorem impossible {T : Type} (U : ProductEnvelope.Graph T) (f : Fin ${n} → T) :
    ¬Pattern.Solves (graph src) equations U f := rejected checked U f
#print axioms impossible`);
  } else {
    const { projection, rows } = result;
    assert.equal(projection.length, n);
    const m = rows.length;
    const picks = rows.map((_, i) => projection.indexOf(i));
    proof.push(`${table("out", `Row (Fin ${m})`, rows, showRow)}
${table("proj", `Fin ${m}`, projection, index)}
${table("pick", `Fin ${n}`, picks, index)}
theorem checked : accept ${fuel} src equations out proj pick := by decide +kernel
theorem principal : Principal (graph src) equations (graph out) proj := accepted checked
def exactClasses := principal.classes
def sameValues := principal.fits
#print axioms sameValues
#print axioms principal
#print axioms exactClasses`);
    proof.push(headerProof(a, b, root, obs));
    if (name === "Independent") {
      // This strictly more specific graph solves the input equation.
      // Its two independent variables have been accidentally identified.
      proof.push(`def collapsed : Fin 2 → Row (Fin 2) := fun i =>
  if i = 0 then ⟨.closedProduct,[("a",1),("b",1)]⟩ else ⟨.any,[]⟩
def share : Fin 4 → Fin 2 := fun i => ([0,1,1,0] : List (Fin 2)).get i
def choose : Fin 2 → Fin 4 := fun j => ([0,1] : List (Fin 4)).get j
example : accept ${fuel} src equations collapsed share choose = false := by decide +kernel
example : accept 0 src equations out proj pick = false := by decide +kernel
example : reject ${fuel} src equations = false := by decide +kernel`);
    }
  }
  proof.push("end " + name + "Binding");
  return proof.join("\n");
}

// The observer reports the arena cursor before k_build and each
// allocation and publication afterwards. Lean computes all new addresses.
function storeCertificate(name, n, [base, used, ops, heads, data, count, cap], nodes) {
  const addresses = Array(n).fill(null);
  for (const [i, addr] of nodes) {
    assert.equal(addresses[i], null);
    addresses[i] = addr;
    assert.ok(addr >= base + 16 + 65536 - used && addr + 40 <= base + 16 + 65536);
  }
  assert.equal(count, n);
  const ptr = [];
  const commands = ops.map(([op, ...args]) => {
    assert.match(op, /^[a-zA-Z]+$/);
    assert.ok(args.every(x => Number.isSafeInteger(x) && x >= 0));
    if (op === "rule") {
      assert.equal(args[0], ptr.length);
      ptr.push(args[1]);
    }
    if (op === "call") assert.ok(args[2] < ptr.length);
    return "." + [op, ...args].join(" ");
  });
  assert.equal(ptr.length, n);
  const negative = [];
  if (name === "VisitGrowth") {
    assert.equal(ops.filter(([op]) => op === "relink").length, 16);
    assert.equal(ops.filter(([op]) => op === "buckets").length, 2);
    const grow = ops.findIndex(([op, mask]) => op === "buckets" && mask === 31);
    // One relink and head publication per old rule, then a hit.
    const hit = grow + 1 + 2 * 16;
    assert.deepEqual(ops[hit].slice(0, 4), ["call", 0, 0, 1]);
    function reject(pos, change) {
      assert.ok(pos >= 0);
      const bad = [...ops[pos]];
      change(bad);
      negative.push(`example : verify (edits.set ${pos} (.${bad.join(" ")})) = false := by decide +kernel`);
    }
    // This next pointer would be overwritten by the later rehash.
    reject(ops.findIndex(([op]) => op === "rule"), e => e[4] = ptr[0]);
    reject(ops.findIndex(([op]) => op === "array"), e => e[2] = ptr[0]);
    reject(ops.findIndex(([op, , , , , size]) => op === "call" && size === 5), e => e[6] = 4);
    reject(hit, e => e[3] = 0);
  }
  return `open Pattern.CBind.Arena Pattern.CBind.Arena.Frames.Store.Replay
${table("sources", "Nat", addresses, x => x)}
def inputNodes : Nodes (Fin ${n}) where
  obj := fun i => ⟨sources i,40⟩
  off := 24
  injective := by decide +kernel
  fits := by decide +kernel
def locations (i : Nat) := (${JSON.stringify(ptr)} : List Nat)[i]?.getD 0
def edits : List Op := [${commands.join(",\n  ")}]
def vector : Vec.Desc := ⟨⟨${data},${cap}*8⟩,${count},${cap}⟩
def verify (xs : List Op) := accepts (initial_valid ${base} ${used} (by decide)) locations xs
    built inputNodes ${heads} vector
theorem editCheck : accepts (initial_valid ${base} ${used} (by decide)) locations edits
    built inputNodes ${heads} vector = true := by decide +kernel
def projected := sound editCheck
#print axioms projected
${negative.join("\n")}`;
}

// Keep the original slot numbers for the build check. Use source nodes
// for execution over the input header, before any product closes.
export function visitCertificate(name, raw, tape, observation) {
  const { visit, visitHeads, operands, start, stop, visitStop, stores, visitNodes } = observation;
  const n = raw.length;
  assert.equal(visit.length, n);
  assert.equal(visit[0][0][1], 0);
  assert.equal(visitStop, stop);
  assert.ok(start <= stop && stop <= tape.length);
  const rules = Array(n).fill(null);
  const order = [], links = [];
  assert.ok(visitHeads.every(j => Number.isInteger(j) && j >= 0 && j <= n));
  for (const [[mode, i, empty, hash, link], width, arms] of visit) {
    assert.equal(mode, "visit");
    assert.equal(rules[i], null);
    assert.ok(Number.isInteger(hash) && hash >= 0 && hash <= 0xffffffff);
    assert.ok(Number.isInteger(link) && link >= 0 && link <= order.length);
    order.push(i);
    links.push(link);
    assert.ok(Number.isSafeInteger(width) && width >= 0);
    assert.ok(empty === 0 || empty === 1);
    const words = arms.map(word => word.map(([op, pointer]) => {
      assert.equal(op, "call");
      return visit[pointer][0][1];
    }));
    rules[i] = { width, empty, hash, words, slots: arms.map(word => word.map(([, j]) => j)) };
  }
  const showWords = ({ words }) => "[" + words.map(word =>
    "[" + word.map(index).join(", ") + "]").join(", ") + "]";
  const bits = pos => "[" + Array.from(tape.slice(pos), bit => bit === "1").join(",") + "]";
  return `namespace ${name}Check
open Pattern.CBind Pattern.CBind.Arena.Visit
${table("raw", `Row (Fin ${n})`, original(raw, 0), showRow)}
${table("observed", `Row (Fin ${n})`, operands.slice(0, n), showRow)}
${table("rules", `List (List (Fin ${n}))`, rules, showWords)}
${table("widths", "Nat", rules, r => r.width)}
${table("cached", "Bool", rules, r => !!r.empty)}
${table("hashes", "Nat", rules, r => r.hash)}
${table("slots", "List (List Nat)", rules, r => JSON.stringify(r.slots))}
def built := Intern.build hashes (compile raw) ${index(0)} ${n}
theorem visitBuild :
    built.built = ${n} ∧ built.pool.mask + 1 = ${visitHeads.length} ∧
    built.pool.keys = [${order.map(index).join(", ")}] ∧
    (List.range ${visitHeads.length}).map built.pool.table.head = ${JSON.stringify(visitHeads)} ∧
    (List.range ${n}).map built.pool.table.link = ${JSON.stringify(links)} ∧
    (∀ i, built.calls i = slots i) := by decide +kernel
theorem visitTable : ∀ i, rules i = compile raw i ∧
    widths i = levels (rules i).length (rules i).length := by decide +kernel
def agrees : Bool :=
  match exec rules 128 [${index(0)}] ${bits(start)} {} with
  | none => false
  | some (tail, s) => decide (tail = ${bits(stop)} ∧ s.active = [] ∧
      ∀ i, (i ∈ s.empty ↔ cached i) ∧ adjusted raw s.log i = observed i)
theorem visitRun : agrees = true := by decide +kernel
${storeCertificate(name, n, stores, visitNodes)}
#print axioms visitBuild
#print axioms visitTable
#print axioms visitRun
end ${name}Check`;
}
