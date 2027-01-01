import assert from "node:assert/strict";
import { Value } from "../Value.mjs";
import { compileObject, hydrateObject, objectToConvergedFunction, objectToFunction } from "../object.mjs";
import { objectToKIRP, relationBoundaryPropertyList } from "../kir.mjs";
import { evaluateKIR } from "../factorization/interpret.mjs";
import { patternFromFilter } from "../codecs/runtime/pattern-k.mjs";
import { decodeWire, encodeToWire, readBitsAt } from "../codecs/runtime/prefix-codec.mjs";
import { BitDeque } from "../ktvm/bit-deque.mjs";
import { encodePayloadToDeque, frameEnvelopedWire, splitWireHeaderOnly } from "../ktvm/wire.mjs";
import { isClosedPlist } from "../ktvm/schema.mjs";
import { compileFactor, compileKVMFactor, factorize, interpretFactor } from "../factorization/index.mjs";

const unit = Value.product({});
const variant = Value.variant;
const product = Value.product;
const bit = i => variant(String(i), unit);
const defs = `
  bit[] = <{} 0, {} 1>;
  index[] = <{} here, I next> = I;
  list[X] = <{X car, L cdr} cons, {} nil> = L;
`;
const compile = s => hydrateObject(compileObject(defs + s));
const pattern = s => patternFromFilter(defs + "?" + s);
const quota = { maxSteps: 10000 };

// Preserve the chosen header even when no value visits some of its nodes.
function frame(value, schema) {
  const bits = new BitDeque(-1);
  try {
    const layout = schema.map(([kind, edges]) => [kind.replace("open-", "closed-"), edges]);
    encodePayloadToDeque(value, layout, bits);
    return Buffer.from(frameEnvelopedWire(schema, bits));
  } finally {
    bits.release();
  }
}

function fixture(source) {
  const object = compile(source);
  const original = relationBoundaryPropertyList(object.rels[object.main]);
  const plan = factorize(object);
  const program = compileFactor(plan);
  const kvm = compileKVMFactor(plan);
  assert.deepEqual(program.signature, original);
  assert.deepEqual(relationBoundaryPropertyList(object.rels[object.main]), original);
  assert.ok(isClosedPlist(program.inputPattern) && isClosedPlist(program.outputPattern));
  assert.equal(program.module.layer, "mono");
  const direct = interpretFactor(plan, { depth: 64 });
  const interpret = objectToFunction(object);
  function check(input, expected) {
    const before = Buffer.from(input);
    const prepared = direct.prepare(input);
    const closed = direct.run(prepared.wire);
    assert.deepEqual(kvm.run(prepared.wire), closed);
    assert.deepEqual(program.run(prepared.wire, { quota }), closed);
    const result = program.execute(input, { quota });
    assert.deepEqual(result, direct.execute(input));
    const y = interpret(decodeWire(input, { eager: true }).value);
    assert.deepEqual(y === undefined ? null : encodeToWire(y, y.pattern), expected);
    assert.equal(result.status, expected === null ? "FAILED" : "OK");
    assert.deepEqual(result.wire, expected);
    assert.deepEqual(input, before);
  }
  return { plan, program, check };
}

// Shared X constrains the layout of both x fields. Their values can differ,
// and the y fields have distinct closed layouts even after registration.
{
  const identity = fixture("?{{X x, {} y} a, {X x, <{} tag, {} z> y} b}");
  const row = (x, y) => product({ x: bit(x), y });
  const schema = pattern("{{bit[] x, {} y} a, {bit[] x, <{} tag, {} z> y} b}");
  const input = frame(product({ a: row(0, unit), b: row(1, variant("z", unit)) }), schema);
  identity.check(input, input);
  const wrong = frame(product({ a: row(0, unit), b: row(1, unit) }),
    pattern("{{bit[] x, {} y} a, {bit[] x, {} y} b}"));
  assert.throws(() => identity.program.prepare(wrong), /Incompatible input pattern/);
}

// Close original header nodes only at products the payload reaches. This
// includes a whole variable, an extra field and an unlisted alternative.
{
  const identity = fixture("()");
  const schema = pattern("<{} ok, {...} other>");
  const ok = frame(variant("ok", unit), schema);
  identity.check(ok, ok);
  const other = frame(variant("other", unit), schema);
  const row = frame(product({ a: unit, x: unit }), pattern("{{...} a, {} x}"));
  // The edge under "other" is unused, but the same product is reached at b.
  const shared = frame(product({ a: variant("ok", unit), b: unit }),
    pattern("{<{} ok, {...} = P other> a, P b}"));
  const closedOther = frame(variant("other", unit), pattern("<{} ok, {} other>"));
  identity.check(other, closedOther);
  identity.check(shared, frame(product({ a: variant("ok", unit), b: unit }),
    pattern("{<{} ok, {} = P other> a, P b}")));
  fixture("?<{} ok, ...> ()").check(other, closedOther);
  fixture(".x").check(row, encodeToWire(unit));
  fixture("?{{} a, {} x} .a").check(row, encodeToWire(unit));
  fixture(".x").check(frame(product({ x: unit }), pattern("{{} x, ...}")), encodeToWire(unit));
  console.log("A payload fixes all visited products, including shared nodes and saved spans.");
}

// With fixed field sets, closing the patterns leaves the code unchanged.
{
  const source = "?{bit[] x} { .x y }";
  const { plan, program, check } = fixture(source);
  const kir = objectToKIRP(compile(source));
  assert.deepEqual(plan.factor.rels[plan.factor.main].body, kir.rels[kir.main].body);
  const input = frame(product({ x: bit(1) }), pattern("{bit[] x}"));
  const output = frame(product({ y: bit(1) }), pattern("{bit[] y}"));
  const prepared = program.prepare(input);
  assert.deepEqual(prepared.wire, input);
  assert.deepEqual(program.run(prepared.wire, { quota }).wire, output);
  check(input, output);
  console.log("Direct product fields, projection and construction require no private tags.");
}

// One named helper, two distinct typed call sites. Compile before choosing
// either payload layout. Both the original and the closed factor are binary relations.
{
  const { program, check } = fixture("pick = .x; { .left pick /1 l, .right pick .z r }");
  assert.equal(program.instances.filter(x => x.name === "pick").length, 2);
  const layouts = [["{}", unit], ["bit[]", bit(1)]];
  for (const [a, l] of layouts) for (const [b, r] of layouts) {
    const input = pattern(`{ { <${a} 0, ${a} 1> x } left, { { ${b} z } x } right }`);
    for (const tag of ["0", "1"]) {
      const x = product({ left: product({ x: variant(tag, l) }), right: product({ x: product({ z: r }) }) });
      check(frame(x, input), tag === "0" ? null : frame(product({ l, r }), pattern(`{${a} l, ${b} r}`)));
    }
  }
  console.log("Two typed instances of pick, four layouts, eight frames.");
}

// An unlisted variant must be re-encoded under the unified output pattern.
// A direct bit copy would emit a one-bit ordinal where two bits are required.
{
  const { program, check } = fixture("?<{} a, {} y, ...> ()");
  const source = pattern("<{} b, {} z, ...>");
  const target = pattern("<{} a, {} b, {} y, {} z, ...>");
  const input = frame(variant("z", unit), source);
  const expected = frame(variant("z", unit), target);
  assert.deepEqual(program.bind(source).output, target);
  const prepared = program.prepare(input);
  assert.equal(prepared.entries.length, 1);
  const start = splitWireHeaderOnly(input).headerBitLen;
  assert.equal(prepared.entries[0].start, start);
  assert.equal(prepared.entries[0].end, start + 1);
  const closed = program.run(prepared.wire, { quota });
  const result = program.restore(prepared, closed.wire);
  assert.deepEqual(result, expected);
  assert.equal(readBitsAt(result, splitWireHeaderOnly(result).headerBitLen, 2), 3);
  check(input, expected);
  console.log("Union recoding under the unified output pattern.");
}

function payload(wire, expected) {
  const { headerBitLen } = splitWireHeaderOnly(wire);
  const bits = [...expected].map((_, i) => readBitsAt(wire, headerBitLen + i, 1)).join("");
  assert.equal(bits, expected);
  const end = headerBitLen + expected.length;
  assert.equal(wire.length, Math.ceil(end / 8));
  assert.equal(readBitsAt(wire, end, wire.length * 8 - end), 0);
}

const nil = variant("nil", unit);
const list = xs => xs.reduceRight((cdr, car) => variant("cons", product({ car, cdr })), nil);
const index = n => n === 0 ? variant("here", unit) : variant("next", index(n - 1));

// Both calls have the same input. Only the output port distinguishes them.
{
  const type = "{list[{}] a, list[bit[]] b}";
  const { program, check } = fixture(`nil = {} |nil ?list[X]; {nil a, nil b} ?${type}`);
  assert.equal(program.instances.filter(i => i.name === "nil").length, 2);
  check(frame(unit, pattern("{}")), frame(product({ a: nil, b: nil }), pattern(type)));
  console.log("Two instances distinguished solely by their output patterns.");
}

// Check each finite observation at the same unfolding depth, independently
// of the kTVM step quota. Entry executes the body of even directly.
{
  const source = `
    even = ?list[X] < /nil |1, /cons .cdr odd > ?bit[];
    odd  = ?list[X] < /nil |0, /cons .cdr even > ?bit[];
    even
  `;
  const kir = objectToKIRP(compile(source));
  const { plan, program, check } = fixture(source);
  const input = pattern("list[bit[]]");
  const output = pattern("bit[]");
  for (const name of ["even", "odd"]) {
    assert.equal(program.instances.filter(i => i.name === name).length, 1);
  }
  for (let n = 0; n < 16; n++) {
    const xs = list(Array.from({ length: n }, (_, i) => bit(i % 2)));
    const wire = frame(xs, input);
    const expected = frame(bit(1 - n % 2), output);
    for (let depth = 0; depth <= n + 1; depth++) {
      const original = evaluateKIR(kir, xs, depth);
      const result = interpretFactor(plan, { depth }).execute(wire);
      assert.equal(original.status, depth < n + 1 ? "PENDING" : "OK");
      assert.equal(result.status, original.status);
      assert.deepEqual(result.wire, original.status === "OK" ? frame(original.value, output) : null);
    }
    check(wire, expected);
  }
  console.log("Mutually recursive calls agree at every depth through the first result.");
}

const nth = `
  nth = ?{ index[] n, list[X] xs } <
    { .n /here guard, .xs /cons .car result } .result,
    { .n /next n, .xs /cons .cdr xs } nth
  > ?X;
  nth
`;

// The converged evaluator must leave the same object usable by the compiler.
{
  const selector = compile(nth);
  const before = factorize(selector);
  const select = objectToConvergedFunction(selector);
  assert.equal(select(product({ n: index(1), xs: list([bit(1), bit(0)]) })).tag, "0");
  assert.deepEqual(factorize(selector), before);
}

// A hydrated object keeps its type definitions when another object is loaded.
{
  const selector = compile(nth);
  const first = factorize(selector);
  const identity = hydrateObject(compileObject("()"));
  const second = factorize(identity);
  assert.deepEqual(factorize(selector), first);
  const graph = selector.rels[selector.main].typePatternGraph;
  const index = Object.keys(selector.codes).find(key => selector.codes[key].union?.here);
  assert.ok(index);
  const { wrap } = graph.registerCodeDef({ wrap: { code: "product", product: { item: index } } });
  assert.deepEqual(graph.findCode(wrap).product, { item: index });
  assert.equal(identity.codes[wrap], undefined);
  assert.deepEqual(factorize(identity), second);
}

{
  const { program, check } = fixture(nth);
  assert.equal(program.instances.filter(x => x.name === "nth").length, 1);
  const pair = pattern("{index[] n, list[bit[]] xs}");
  const input = frame(product({ n: index(1), xs: list([bit(1), bit(0)]) }), pair);
  const prepared = program.prepare(input);
  const offset = splitWireHeaderOnly(input).headerBitLen;
  payload(input, "1001001");
  // index 1, cons, handle 0, cons, handle 1, nil.
  payload(prepared.wire, "10" + "0" + "10" + "0" + "0110" + "1");
  assert.deepEqual(prepared.entries.map(e => [e.start - offset, e.end - offset]), [[3, 4], [5, 6]]);
  const closed = program.run(prepared.wire, { quota });
  payload(closed.wire, "0110");
  input.fill(0);
  assert.deepEqual(program.restore(prepared, closed.wire), frame(bit(0), pattern("bit[]")));

  const layouts = [
    ["{}", () => unit],
    ["bit[]", i => bit(i % 2)],
    ["list[bit[]]", i => list(Array.from({ length: i }, (_, j) => bit(j % 2)))]
  ];
  for (const [type, at] of layouts) {
    const source = pattern(`{index[] n, list[${type}] xs}`);
    const target = pattern(type);
    for (let size = 0; size <= 8; size++) {
      const xs = list(Array.from({ length: size }, (_, i) => at(i)));
      for (let i = 0; i <= size; i++) {
        check(frame(product({ n: index(i), xs }), source), i === size ? null : frame(at(i), target));
      }
    }
  }
  console.log("Recursive nth, exact payloads and spans, 135 selections and failures.");
}

// One handle for X and one for the product remainder, regardless of how
// many extra fields the actual product has. Both can be returned twice.
{
  const { program, check } = fixture("?{X x, ...} { () left, () right }");
  const type = "{bit[] a, bit[] x, {} x_, bit[] z}";
  const row = product({ a: bit(0), x: bit(1), x_: unit, z: bit(1) });
  const input = frame(row, pattern(type));
  const { headerBitLen: offset, rawPlist } = splitWireHeaderOnly(input);
  const prepared = program.prepare(input);
  const [x, remainder] = prepared.entries;
  assert.equal(prepared.entries.length, 2);
  const span = field => [field.start - offset, field.end - offset];
  assert.deepEqual(span(x), [1, 2]);
  assert.deepEqual([...remainder.fields].map(([label, field]) => [label, ...span(field)]),
    [["a", 0, 1], ["x_", 2, 2], ["z", 2, 3]]);
  for (const [label, child] of rawPlist[0][1]) {
    assert.equal((label === "x" ? x : remainder.fields.get(label)).source, child);
  }
  payload(prepared.wire, "10" + "0110");
  const result = program.run(prepared.wire, { quota });
  payload(result.wire, "100110".repeat(2));
  const target = pattern("{" + type + " = P left, P right}");
  check(input, frame(product({ left: row, right: row }), target));

  // Both private fields have handle type, but the role of handle 0 is X.
  const zero = variant("_", unit);
  const wrong = product({ x: zero, x_: zero });
  const forged = frame(product({ left: wrong, right: wrong }), program.outputPattern);
  assert.throws(() => program.restore(prepared, forged), /wrong role/);

  const bare = product({ x: bit(1) });
  const plain = frame(bare, pattern("{bit[] x}"));
  const empty = program.prepare(plain);
  assert.deepEqual(empty.wire, prepared.wire);
  assert.equal(empty.entries[1].fields.size, 0);
  check(plain, frame(product({ left: bare, right: bare }), pattern("{{bit[] x} = P left, P right}")));
  console.log("One remainder handle restores disjoint, zero-bit or empty extra fields twice.");
}

{
  const { program, check } = fixture(`
    choose = ?{ { bit[] x, ... } = P left, P right } <
      { .left .x /0 guard, .left value } .value,
      .right
    > ?P;
    choose
  `);
  const row = "{bit[] extra, bit[] x}";
  const source = pattern(`{${row} left, ${row} right}`);
  const target = pattern(row);
  for (const i of [0, 1]) {
    const left = product({ extra: bit(0), x: bit(i) });
    const right = product({ extra: bit(1), x: bit(0) });
    const input = frame(product({ left, right }), source);
    const offset = splitWireHeaderOnly(input).headerBitLen;
    const spans = program.prepare(input).entries.map(e => e.fields.get("extra"));
    assert.deepEqual(spans.map(s => [s.start - offset, s.end - offset]), [[0, 1], [2, 3]]);
    check(input, frame(i ? right : left, target));
  }
  console.log("Choosing a product preserves the selected row, including earlier fields.");
}

{
  const { program, check } = fixture("< .x {} |yes, {} |no > /no");
  const open = frame(unit, pattern("{...}"));
  assert.throws(() => program.prepare(open), /Incompatible input pattern/);
  check(frame(product({ x: unit }), pattern("{{} x}")), null);
  assert.throws(() => program.prepare(frame(unit, pattern("{}"))), /Incompatible input pattern/);
  console.log("Missing required fields contradict the contract before ordered choice.");
}

// Both source occurrences of X constrain the destination. Even though
// only the left handle survives, the right layout changes its tag width.
{
  const { program, check } = fixture("?{X left, X right} .left");
  const source = pattern("{<{} b, {} z, ...> left, <{} a, {} y, ...> right}");
  const target = pattern("<{} a, {} b, {} y, {} z, ...>");
  assert.deepEqual(program.bind(source).output, target);
  const left = variant("z", unit);
  check(frame(product({ left, right: variant("a", unit) }), source), frame(left, target));
  console.log("A discarded occurrence of X still constrains the recoding of a saved value.");
}

// The unified header can contain more information than the returned
// value alone. The interpreter supplies the tree, the boundary supplies T.
{
  for (const [param, type] of [["X", "bit[]"], ["Y", "Y"]]) {
    const object = compile(`?list[X] {} |nil ?list[${param}]`);
    const program = compileFactor(factorize(object));
    const input = frame(list([bit(1)]), pattern("list[bit[]]"));
    const output = pattern(`list[${type}]`);
    const y = objectToFunction(object)(decodeWire(input, { eager: true }).value);
    assert.equal(y.tag, "nil");
    assert.deepEqual(y.pattern, output);
    assert.deepEqual(program.execute(input, { quota }).wire, frame(y, output));
  }
  console.log("Unvisited output alternatives preserve their unified patterns.");
}

{
  const { program, check } = fixture("< /a, () >");
  const source = pattern("<T a, {} a_, {} z> = T");
  for (const tag of ["a_", "z"]) {
    const leaf = variant(tag, unit);
    check(frame(leaf, source), frame(leaf, source));
    check(frame(variant("a", leaf), source), frame(leaf, source));
  }
  const row = fixture("?{bit[] x, ...} ()");
  const schema = pattern("{bit[] a, bit[] x, bit[] x_, bit[] z}");
  const data = frame(product({ a: bit(0), x: bit(1), x_: bit(0), z: bit(1) }), schema);
  row.check(data, data);
  assert.throws(() => row.program.restore(program.prepare(frame(variant("z", unit), source)), data),
    /different factor/);
  console.log("Actual fields and tags may use the private labels of the closed factor.");
}

{
  const { program, check } = fixture("{() a, () b}");
  const source = pattern("list[bit[]]");
  const target = pattern("{list[bit[]] = L a, L b}");
  const x = list(Array.from({ length: 50 }, (_, i) => bit(i % 2)));
  check(frame(x, source), frame(product({ a: x, b: x }), target));
  const first = program.prepare(frame(x, source));
  const second = program.prepare(frame(bit(0), pattern("bit[]")));
  const result = program.run(first.wire, { quota });
  assert.deepEqual(first.wire, second.wire);
  assert.deepEqual(program.restore(second, result.wire),
    frame(product({ a: bit(0), b: bit(0) }), pattern("{bit[] a, bit[] b}")));
  assert.deepEqual(program.restore(first, result.wire), frame(product({ a: x, b: x }), target));
  console.log("Repeated handles, multiword payloads and independent preparations.");
}

{
  const { program, check } = fixture("()");
  const singleton = variant("only", unit);
  const zero = frame(product({ a: singleton, b: singleton }), pattern("{<{} only> = S a, S b}"));
  check(zero, zero);
  assert.throws(() => program.prepare(Buffer.concat([zero, Buffer.of(0)])), /padding/);
  const input = frame(unit, pattern("{}"));
  const prepared = program.prepare(input);
  const terminator = variant("_", unit);
  assert.throws(() => program.restore(prepared, frame(variant("1", terminator), program.outputPattern)),
    /Unknown handle/);
  assert.throws(() => program.restore(prepared, frame(variant("0", terminator), program.outputPattern)),
    /Invalid handle encoding/);
  fixture("<>").check(input, null);
  const loop = fixture("loop = ?X loop ?X; loop").program;
  assert.throws(() => loop.execute(input, { quota: { maxSteps: 10 } }), e => e.quotaKind === "maxSteps");
  console.log("Zero-bit siblings, invalid frames and handles, empty relation and bounded execution.");
}

// A product remainder may itself need recoding. Its field comes before
// the only listed field, whereas the remainder handle comes after it.
{
  const { program, check } = fixture("?{{bit[] x, ...} = P left, P right} .left");
  const source = pattern(`{
    {<{} b, {} z, ...> extra, bit[] x} left,
    {<{} a, {} y, ...> extra, bit[] x} right
  }`);
  const target = pattern("{<{} a, {} b, {} y, {} z, ...> extra, bit[] x}");
  const left = product({ extra: variant("z", unit), x: bit(0) });
  const right = product({ extra: variant("a", unit), x: bit(1) });
  const expected = frame(left, target);
  assert.deepEqual(program.bind(source).output, target);
  payload(expected, "110");
  check(frame(product({ left, right }), source), expected);
  console.log("A saved product field is recoded in destination order.");
}

{
  const data = frame(variant("tag", bit(0)), pattern("<bit[] tag>"));
  fixture("?<...> ()").check(data, data);
  const project = fixture("?{X x} .x");
  assert.throws(() => project.program.prepare(frame(unit, pattern("{...}"))), /Incompatible input pattern/);

  const program = fixture("?{X a, Y b} .a").program;
  const source = frame(product({ a: bit(0), b: bit(1) }), pattern("{bit[] a, bit[] b}"));
  const prepared = program.prepare(source);
  assert.equal(prepared.entries.length, 2);
  const wrong = frame(variant("1", variant("_", unit)), program.outputPattern);
  assert.throws(() => program.restore(prepared, wrong), /wrong role/);

  const bits = new BitDeque(-1);
  try {
    const identity = fixture("()").program;
    const read = schema => identity.prepare(frameEnvelopedWire(schema, bits));
    assert.throws(() => read([["closed-union", [["loop", 0]]]]), /Zero-bit cycle/);
    assert.throws(() => read([["closed-product", [["loop", 0]]]]), /Zero-bit cycle/);
    assert.throws(() => read([["any", []]]), /unresolved/);
    // Binding can solve a free node in the header, but the transmitted
    // payload still has no encoding at that node.
    const expectUnit = fixture("?{} ()").program;
    assert.throws(() => expectUnit.prepare(frameEnvelopedWire([["any", []]], bits)), /unresolved/);
    assert.throws(() => read([["closed-union", []]]), /Invalid input tag/);
    assert.throws(() => read([["closed-product", [["b", 1], ["a", 1]]], ["closed-product", []]]),
      /wire order/);
  } finally {
    bits.release();
  }
  assert.throws(() => factorize(compile(nth), null, { maxInstances: 1 }), /instance limit/);
  console.log("Empty open union, closed product requirements, wrong roles and malformed inputs.");
}

// Exhaust every declared subset, source subset and selected source tag.
// For these open unions we know T independently, by set union.
{
  const alphabet = ["a", "a_", "b", "z"];
  const labels = mask => alphabet.filter((_, i) => mask & (1 << i));
  const type = mask => "<" + [...labels(mask).map(l => "bit[] " + l), "..."].join(", ") + ">";
  const schemas = Array.from({ length: 1 << alphabet.length }, (_, mask) => pattern(type(mask)));
  let count = 0;
  for (const declared of schemas.keys()) {
    const { check } = fixture("?" + type(declared) + " ()");
    for (const source of schemas.keys()) {
      for (const label of labels(source)) {
        const x = variant(label, bit(count % 2));
        check(frame(x, schemas[source]), frame(x, schemas[declared | source]));
        count++;
      }
    }
  }
  assert.equal(count, 512);
  console.log("All 512 open union cases on four tags agree with the interpreter and set union.");
}

// Check each wire transformation in isolation. In particular a failure of
// preparation must not be mistaken for a depth limit in a compiled engine.
{
  const { program } = fixture("?<{} end, L next> = L ()");
  const end = variant("end", unit);
  let chain = end;
  for (let i = 0; i < 20000; i++) chain = variant("next", chain);
  const deep = frame(chain, program.inputPattern);
  const shallow = program.prepare(frame(end, program.inputPattern));
  assert.deepEqual(program.restore(shallow, deep), deep);
  assert.deepEqual(program.prepare(deep).wire, deep);

  // The same chain can instead be carried as one saved span.
  const identity = fixture("()").program;
  const hidden = identity.prepare(deep);
  assert.equal(hidden.entries.length, 1);
  assert.equal(hidden.entries[0].end - hidden.entries[0].start, 20001);
  assert.deepEqual(identity.restore(hidden, hidden.wire), deep);
  console.log("Deep listed and hidden values pass through both wire transformations.");
}

// The closed result is an internal wire contract. A header with different
// wire order would change the meaning of an ordinal even with the same labels.
{
  const { program } = fixture("?bit[] ()");
  const input = frame(bit(0), program.inputPattern);
  const prepared = program.prepare(input);
  // The payload shares a byte with the end of this header.
  const one = frame(bit(1), program.inputPattern);
  assert.notEqual(splitWireHeaderOnly(input).headerBitLen % 8, 0);
  assert.deepEqual(program.restore(prepared, input), input);
  assert.deepEqual(program.restore(prepared, one), one);
  // Splitting the shared unit node changes the header, preserving the layout.
  const split = [["closed-union", [["0", 1], ["1", 2]]], ["closed-product", []], ["closed-product", []]];
  assert.deepEqual(program.restore(prepared, frame(bit(1), split)), one);
  const reversed = [["closed-union", [["1", 1], ["0", 1]]], ["closed-product", []]];
  assert.throws(() => program.restore(prepared, frame(bit(0), reversed)), /wire order/);
  const open = pattern("<{} 0, {} 1, ...>");
  assert.throws(() => program.restore(prepared, frame(bit(0), open)), /closed pattern/);
  assert.throws(() => program.restore(prepared, Buffer.concat([input, Buffer.of(0)])), /padding/);
  const badPadding = Buffer.from(input);
  badPadding[badPadding.length - 1] |= 1;
  assert.throws(() => program.restore(prepared, badPadding), /padding/);
  assert.throws(() => program.restore(prepared, input.subarray(0, -1)), /Truncated/);
}

// Round-trip law at a shared port. Derive the expected header and payload
// independently. Every saved item and extra field takes zero bits at its
// source, but one bit after the two occurrences of R have been unified.
{
  const { program } = fixture("?{<{X item, R next, ...} node, {} stop, ...> = R left, R right} ()");
  const source = pattern(`{
    <{{<{} a, ...> bit} a, <{} a, ...> item, L next, {} next_, ...} node, {} end, ...> = L left,
    <{{<{} z, ...> bit} a, <{} z, ...> item, M next, {} next_, ...} node, {} stop_, ...> = M right
  }`);
  const chain = (length, label, end) => {
    const item = variant(label, unit);
    let next = variant(end, unit);
    for (let i = 0; i < length; i++) {
      next = variant("node", product({ a: product({ bit: item }), item, next, next_: unit }));
    }
    return next;
  };
  for (let n = 0; n <= 3; n++) {
    for (let m = 0; m <= 3; m++) {
      // Either visited row suffices to close their common image.
      const open = n + m === 0 ? ", ..." : "";
      const target = pattern(`{
        <{} end, {{<{} a, {} z, ...> bit} a, <{} a, {} z, ...> item,
          R next, {} next_${open}} node, {} stop, {} stop_, ...> = R left, R right
      }`);
      const value = product({ left: chain(n, "a", "end"), right: chain(m, "z", "stop_") });
      const input = frame(value, source);
      payload(input, "1".repeat(n) + "0" + "0".repeat(m) + "1");
      const prepared = program.prepare(input);
      assert.equal(prepared.entries.length, 2 * (n + m) + 2);
      const result = program.restore(prepared, prepared.wire);
      assert.deepEqual(result, frame(value, target));
      payload(result, "0100".repeat(n) + "00" + "0111".repeat(m) + "11");
    }
  }
  console.log("16 recursive round trips with variables, remainders and unlisted variants.");
}
