import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseIntValue, print as printIntValue } from "../codecs/int.mjs";
import { choiceWidth, encodeToWire, readBitsAt } from "../codecs/runtime/prefix-codec.mjs";
import { valueToK } from "../codecs/runtime/show-value.mjs";
import k, { annotate } from "../index.mjs";
import { executeKTVMWire, parseModule } from "../ktvm/index.mjs";
import { splitWireHeaderOnly } from "../ktvm/wire.mjs";
import { createState, evaluateInput } from "../repl.mjs";
import { Value } from "../Value.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "k-doc-examples-"));

function blocks(file, language) {
  const source = readFileSync(join(root, file), "utf8");
  const fence = "`".repeat(3);
  const pattern = new RegExp(`^([ ]*)${fence}${language}\\n([\\s\\S]*?)^\\1${fence}[ ]*$`, "gm");
  return [...source.matchAll(pattern)].map(([, , text]) => text.trim());
}

function example(file, language, phrase) {
  const result = blocks(file, language).find((block) => block.includes(phrase));
  assert.ok(result, `${file}: example containing '${phrase}'`);
  return result;
}

function runShell(script) {
  return execFileSync("bash", ["-euo", "pipefail", "-c", script], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, TMPDIR: scratch }
  }).trim();
}

function runModule(source) {
  return execFileSync(process.execPath, ["--input-type=module", "--eval", source], {
    cwd: root, encoding: "utf8", env: { ...process.env, TMPDIR: scratch }
  }).trim();
}

async function replLines(state, input) {
  for (const line of input.split("\n")) await evaluateInput(line, state);
}

function checkRelations() {
  const file = "DOCS/RELATIONS.md";
  const unit = Value.product({}, [["closed-product", []]]);
  const run = source => k.compile(source)(unit);
  const rel = example(file, "k", "rel = .x /y .z;");
  const typed = example(file, "k", "rel = ?{");
  const path = "{ { {} z } |y x } rel";
  assert.equal(valueToK(run(rel + path)), "{}");
  assert.equal(valueToK(run(typed + path)), "{}");
  assert.throws(() => run(rel + "{ {} |other x } ?{<{} other> x} rel"), /Cannot unify/);

  const fixed = example(file, "k", "fixed =");
  const pair = example(file, "k", "pick =");
  for (const x of ["0", "1"]) {
    const row = `{ { {} |${x} z, {} w } |y x, {} a }`;
    assert.equal(valueToK(run(fixed + row + " fixed")), `{}|${x}`);
    for (const y of ["0", "1"]) {
      const p = run(pair + `{ {} |${x} x, {} |${y} y } ?pair[]`);
      assert.equal(valueToK(k.compile(pair + "pick")(p)), `{}|${x}`);
      assert.equal(valueToK(k.compile(pair + "pick copy")(p)), `{{}|${x} x, {}|${x} y}`);
    }
  }
  assert.equal(run(fixed + "{ {} |other x, {} a } fixed"), undefined);
  assert.equal(valueToK(run("?{} { () x } .x")), "{}");
  assert.equal(valueToK(run("?{} |x ?<{} x, {} y> /x")), "{}");
  assert.equal(run("?{} |y ?<{} x, {} y> /x |x"), undefined);
  assert.equal(valueToK(run("{} |1 ?<{} 0, {} 1> < (), {} |0 >")), "{}|1");
  assert.equal(valueToK(run("< <>, () >")), "{}");

  // Same tree, three closed documents. Check the payload after the header.
  for (const [pattern, bits] of [["<{} ok>", ""], ["<{} error, {} ok>", "1"], ["<{} ok, {} retry>", "0"]]) {
    const right = run("?{} |ok ?" + pattern);
    assert.equal(valueToK(right), "{}|ok");
    const wire = encodeToWire(right);
    const { rawPlist, headerBitLen } = splitWireHeaderOnly(wire);
    assert.equal(rawPlist[0][0], "closed-union");
    assert.equal(choiceWidth(rawPlist[0][1].length), bits.length);
    if (bits.length) assert.equal(readBitsAt(wire, headerBitLen, bits.length), Number(bits));
  }
}

try {
  checkRelations();
  const first = createState();
  const swap = example("README.md", "k", "swap =");
  await evaluateInput(swap, first);
  assert.equal(first.value.product.x.tag, "world");
  assert.equal(first.value.product.y.tag, "hello");
  assert.equal(runShell(example("README.md", "sh", "node k.mjs")), "ok");
  assert.equal(runShell(example("README.md", "sh", "uvm-compile.mjs")), "ok");

  const textual = "DOCS/TEXTUAL_VALUES.md";
  assert.deepEqual(blocks(textual, "sh").map(runShell), [
    '[hello,"hello","Łódź 🦉",nil,""]',
    "{x:{},y:{}}",
    "{item:{}}"
  ]);
  assert.equal(runModule(example(textual, "js", "parseValue")), '{mode:static,title:"Łódź"}');

  const guide = "DOCS/GETTING_STARTED.md";
  const state = createState();
  for (const [phrase, expected] of [
    ["{} |hello", "{}|hello"],
    ["{} |world y }", "{{}|hello x, {}|world y}"],
    [".x /hello", "{}"],
    ["swap =", "{{}|world x, {}|hello y}"],
    ["choose =", "{}|hello"],
    ["not =", "{}|false"]
  ]) {
    await evaluateInput(example(guide, "k", phrase), state);
    assert.equal(valueToK(state.value), expected, phrase);
  }
  await replLines(state, example(guide, "text", "Examples/nat.k"));
  await evaluateInput(example(guide, "k", "nat[] ="), state);
  await replLines(state, example(guide, "k", "0 succ succ"));
  assert.equal(valueToK(state.value), "{}|0|+1|+1|+1");
  await replLines(state, example(guide, "text", ":input int.mjs 42"));
  assert.match((await evaluateInput("inc", state))[0], /int\.mjs: 43/);
  await replLines(state, example(guide, "text", "Examples/poly.k"));

  const repl = createState();
  const codecExample = example("DOCS/REPL.md", "text", ":input int.mjs 42");
  const lines = codecExample.split("\n");
  await replLines(repl, lines.slice(0, -1).join("\n"));
  assert.match((await evaluateInput(lines.at(-1), repl))[0], /int\.mjs: 43/);

  const sessionLibrary = join(scratch, "session.klib");
  const incrementObject = join(scratch, "increment.ko");
  await replLines(repl, example("DOCS/REPL.md", "text", ":klib session.klib")
    .replace("session.klib", sessionLibrary)
    .replace("increment.ko", incrementObject));
  assert.ok(readFileSync(sessionLibrary).length > 0);
  assert.ok(readFileSync(incrementObject).subarray(0, 5).equals(Buffer.from("KOBJ\n")));

  const patterns = "DOCS/PATTERNS.md";
  const patternState = createState();
  await replLines(patternState, example(patterns, "k", "list[X] ="));
  for (const [phrase, expected] of [
    ["?{ X first, X second }", "{{} first, {} second}"],
    ["?{ (...) first, (...) second }", "{{} first, {}|hello second}"],
    ["?pair[bit[], bits[]]", "{{}|0 first, {}|_|1 second}"]
  ]) {
    await evaluateInput(example(patterns, "k", phrase), patternState);
    assert.equal(valueToK(patternState.value), expected, phrase);
  }

  const peel = example("DOCS/TYPE_DERIVATION.md", "k", "peel =");
  assert.equal(annotate(peel).compileStats.sccs.find(scc => scc.members.includes("peel")).converged, true);

  const kir = runShell(example("DOCS/KIR_V1.md", "sh", "objects/inspect.mjs --kir"));
  assert.equal(JSON.parse(kir).format, "k-ir");

  const standalone = blocks("DOCS/STANDALONE.md", "sh").join("\n");
  const output = runShell(standalone + '\nnode backends/wasm/bin/k-wasm-run.mjs "$out/uvm.wasm" "$out/unit.wire" | node codecs/k-print.mjs');
  assert.deepEqual(output.split("\n"), [...Array(6).fill("ok"), "ok", "{}", "ok"]);
  assert.equal(runModule(example("DOCS/STANDALONE.md", "js", "compileUVMLiveWasm")), "8 4 Gray8");

  const reader = example("codecs/WIRE_FORMAT.md", "js", "function readFrame");
  runModule(reader + `
    import assert from "node:assert/strict";
    import { encodeToWire } from "@fraczak/k/codecs/runtime/prefix-codec.mjs";
    import { Value } from "@fraczak/k/Value.mjs";
    const frame = Buffer.from(encodeToWire(Value.product({})));
    assert.deepEqual(Object.keys(readFrame(frame).product), []);
    frame[frame.length - 1] |= 1;
    assert.doesNotThrow(() => decodeWire(frame));
    assert.throws(() => readFrame(frame), /padding/i);
  `);

  const codec = join(scratch, "yesno.mjs");
  const sdk = new URL("../codecs/runtime/codec-sdk.mjs", import.meta.url).href;
  writeFileSync(codec, example("DOCS/CODECS.md", "js", "expected yes or no")
    .replace("./runtime/codec-sdk.mjs", sdk));
  assert.equal(runShell(example("DOCS/CODECS.md", "sh", "yesno.mjs")
    .replaceAll("codecs/yesno.mjs", JSON.stringify(codec))), "yes");

  const reverseExamples = blocks("DOCS/KTVM_SPEC.md", "ktvm").filter((src) => src.startsWith("ktvm"));
  assert.equal(reverseExamples.length, 2);
  const list = parseIntValue("[1,2,3]");
  const wire = encodeToWire(list, list.pattern);
  const reverseSource = example("DOCS/KTVM_SPEC.md", "k", "reverse  =");
  assert.deepEqual(JSON.parse(printIntValue(k.compile(`${reverseSource}\nreverse`)(list))), [3, 2, 1]);
  for (const src of reverseExamples) {
    const program = parseModule(src);
    const result = executeKTVMWire(program, wire);
    assert.equal(result.status, "OK");
    assert.deepEqual(JSON.parse(printIntValue(result.value)), [3, 2, 1]);
  }
  console.log("Documentation examples passed.");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
