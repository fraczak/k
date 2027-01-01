import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { composePattern, Value } from "../Value.mjs";
import { INT_PATTERN, parse as parseInteger, print as printInteger } from "../codecs/int.mjs";
import { decodeWire, encodeToWire } from "../codecs/runtime/prefix-codec.mjs";
import { compileObject, decodeObject, loadLibrary } from "../object.mjs";
import { compileUVMTarget } from "../uvm/index.mjs";
import { withCompiledLibrary, runLibrary, integer, succeeds } from "./helpers/cli.mjs";

const large = "11111112222223333334444444555555666666777777788888899999900000011111122222233333344444455555";
const divmodProjections = [
  ["q", (x, y) => x / y],
  ["r", (x, y) => x % y]
];

function kPosInt(value) {
  const bits = BigInt(value).toString(2);
  let expr = "{} |_";
  for (let i = bits.length - 1; i >= 0; i--) {
    expr += ` |${bits[i]}`;
  }
  return `${expr} |+`;
}

const library = withCompiledLibrary(["lib/integer.k"], (libraryPath) => {
  const run = (aliases, source, input) => runLibrary(libraryPath, aliases, source, input);
  const n = BigInt(large);
  for (const [op, expected] of [
    ["plus", n + n + 1n], ["minus", 1n], ["times", n * (n + 1n)]
  ]) {
    assert.equal(integer(run([`${op}:o`, "inc"], "{inc x, () y} o", large), op),
      String(expected), op);
  }

  succeeds(run(["dec", "zero?"], "dec dec zero?", "2"),
    "decrement normalization");
  // Exercise literal power-of-two and general divisors through the default CLI.
  for (const [x, divisor] of [["10", "2"], ["11", "3"]]) {
    for (const [field, oracle] of divmodProjections) {
      const source = `{() x, ${kPosInt(divisor)} y} divmod .${field}`;
      assert.equal(integer(run(["divmod"], source, x), source), String(oracle(BigInt(x), BigInt(divisor))),
        `CLI divmod(${x}, ${divisor}).${field}`);
    }
  }

  for (const [aliases, source] of [
    [["eq?"], `{${kPosInt(2)} x, ${kPosInt(2)} y} eq? .x`],
    [["pos?"], `${kPosInt(2)} pos?`]
  ]) succeeds(run(aliases, source), source);

  for (const [aliases, source] of [
    [["eq?"], `{${kPosInt(2)} x, ${kPosInt(3)} y} eq? .x`],
    [["pos?"], `${kPosInt(0)} pos?`]
  ]) {
    const result = run(aliases, source);
    assert.notEqual(result.status, 0, source);
    assert.match(result.stderr.toString(), /undefined/, source);
  }

  for (const [aliases, source, expected] of [
    [["mod"], `{${kPosInt(10)} x, ${kPosInt(3)} y} mod`, "1"],
    [["gcd"], `{${kPosInt(12)} x, ${kPosInt(8)} y} gcd`, "4"],
    [["gcd"], `{${kPosInt(4)} x, ${kPosInt(0)} y} gcd`, "4"],
    [["lcm"], `{${kPosInt(4)} x, ${kPosInt(6)} y} lcm`, "12"]
  ]) assert.equal(integer(run(aliases, source), source), expected, source);

  return loadLibrary(decodeObject(readFileSync(libraryPath)));
});

const pairPattern = composePattern("closed-product", [["x", INT_PATTERN], ["y", INT_PATTERN]]);
const divmodCases = [
  ["0", "7"], ["3", "7"], ["4", "1"], ["10", "2"], ["12", "3"],
  ["11", "3"], ["12", "12"], ["100", "7"], ["-100", "7"], ["1000", "10"]
].map(([x, divisor]) => ({
  x: BigInt(x),
  divisor: BigInt(divisor),
  wire: encodeToWire(Value.product({ x: parseInteger(x), y: parseInteger(divisor) }), pairPattern)
}));

// A single kernel returns both fields for every input.
const object = compileObject("divmod", { libraries: [library], useSpecs: ["divmod"] });
const runner = await compileUVMTarget(object, pairPattern, { target: "wasm", clangOpt: "-O0" });
try {
  for (const { x, divisor, wire } of divmodCases) {
    const label = `UVM Wasm divmod(${x}, ${divisor})`;
    const result = await runner.execute(wire);
    assert.equal(result.status, "OK", label);
    const { product } = decodeWire(result.wire, { eager: true }).value;
    for (const [field, oracle] of divmodProjections) {
      assert.equal(printInteger(product[field]), String(oracle(x, divisor)), `${label}.${field}`);
    }
  }
} finally {
  await runner.close();
}

console.log("arithmetic CLI and BigInt oracles: ok");
