#!/usr/bin/env node

import assert from "node:assert/strict";
import { annotate } from "../index.mjs";
import { hash } from "../hash.mjs";
import codes, { encodeCodeToString } from "../codes.mjs";

const nameRegex = /^[a-zA-Z0-9_+][a-zA-Z0-9_?!+]*$/;

function hashBody(h) {
  assert.ok(h.startsWith("@"), "hash must start with @");
  return h.slice(1);
}

function getRelHash(script, name) {
  const { relAlias } = annotate(script);
  assert.ok(relAlias[name], `missing relAlias for ${name}`);
  return relAlias[name];
}

// Hash format invariants
{
  const h = hash("abc");
  assert.ok(nameRegex.test(hashBody(h)), "hash body must match k-name regex");
}

// Alpha-renaming of local references should not change hash
{
  const scriptA = `
g = ();
f = g;
f
  `;

  const scriptB = `
h = ();
f = h;
f
  `;

  assert.equal(
    getRelHash(scriptA, "f"),
    getRelHash(scriptB, "f"),
    "alpha renaming should be stable"
  );
}

// Direct alias vs inline definition should not change hash
{
  const scriptAlias = `
g = ();
f = g;
f
  `;

  const scriptInline = `
f = ();
f
  `;

  assert.equal(
    getRelHash(scriptAlias, "f"),
    getRelHash(scriptInline, "f"),
    "alias vs inline should be stable"
  );
}

// SCC order should not change hash
{
  const scriptA = `
f = ?< {} 0, {} 1 > < /0 |0 g, /1 >;
g = ?< {} 0, {} 1 > < /0 |0 f, /1 >;
f
  `;

  const scriptB = `
g = ?< {} 0, {} 1 > < /0 |0 f, /1 >;
f = ?< {} 0, {} 1 > < /0 |0 g, /1 >;
f
  `;

  assert.equal(
    getRelHash(scriptA, "f"),
    getRelHash(scriptB, "f"),
    "SCC order should be stable"
  );
}

// Union ordering should be significant
{
  const scriptA = `
x = < x, y >;
y = x;
x
  `;

  const scriptB = `
x = < y, x >;
y = x;
x
  `;

  assert.notEqual(
    getRelHash(scriptA, "x"),
    getRelHash(scriptB, "x"),
    "union ordering should be significant"
  );
}

// Product ordering should be significant
{
  const scriptA = `
a = ();
b = ();
x = { a a, b b };
x
  `;

  const scriptB = `
a = ();
b = ();
y = { b b, a a };
y
  `;

  assert.notEqual(
    getRelHash(scriptA, "x"),
    getRelHash(scriptB, "y"),
    "product ordering should be significant"
  );
}

const codeDefs = {
  bits: { code: "union", union: { "0": "bits", "1": "bits", "_": "{}" } },
  nat: { code: "union", union: { zero: "{}", succ: "nat" } },
  pair: { code: "product", product: { x: "nat", y: "nat" } },
  b: { code: "product", product: { x: "bits", y: "bits" } },
  tree: { code: "union", union: {
    binary: "binNode",
    leaf: "nat",
    unary: "unNode"
  } },
  binNode: { code: "product", product: { value: "nat", left: "tree", right: "tree" } },
  unNode: { code: "product", product: { value: "nat", tree: "tree" } },
  "{}": { code: "product", product: {} }
};

for (const [name, representative] of Object.entries(codes.register(codeDefs))) {
  assert.equal(hash(encodeCodeToString(representative)), representative,
    `canonical code fingerprint: ${name}`);
}

// A lookup may share its result, but the repository owns every nested object.
{
  const start = { line: 1 };
  const { box, either } = codes.register({
    unit: { code: "product", product: {} },
    box: { code: "product", product: { x: "unit" } },
    either: { code: "union", union: { a: "unit", b: "unit" }, start }
  });
  const registered = codes.find(either);
  assert.equal(codes.find(either), registered);
  assert.equal(Reflect.set(registered.start, "line", 33), false);
  assert.equal(Reflect.set(registered.union, "a", box), false);
  start.line = 2;
  assert.equal(codes.find(either).start.line, 1);

  const dump = codes.dump();
  const expected = dump[box].product.x;
  Object.freeze(dump[box]);
  const repo = codes.load(dump);
  assert.equal(Reflect.set(repo.find(box).product, "x", either), false);
  dump[box].product.x = either;
  dump[either].start.line = 3;
  assert.equal(repo.find(box).product.x, expected);
  assert.equal(repo.find(either).start.line, 1);
  assert.equal(codes.find(box), repo.find(box));
}

console.log("hash normalization and code fingerprints: ok");
