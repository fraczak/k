// Add read-only observation points to a temporary copy of grammar.h.
// c-bind-source.mjs first checks these exact functions in the original AST.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";

const ast = JSON.parse(readFileSync(process.argv[2], "utf8"));
const source = readFileSync(new URL("../factorization/runtime/grammar.h", import.meta.url));
const edits = [];
function fn(name) {
  return ast.inner.find(n => n.kind === "FunctionDecl" && n.name === name);
}
function insert(location, code) {
  const at = (location.expansionLoc ?? location).offset;
  assert.ok(at > 0 && at < source.length);
  edits.push({ at, code: Buffer.from(code + "\n") });
}

insert(fn("k_hash_rule").range.begin, '#include "c-rule-events.h"');
const rule = fn("k_rule").inner.at(-1).inner;
const grow = rule[0].inner[1].inner;
const rehash = grow[2].inner.at(-1).inner;
insert(grow[2].range.begin, "watch_buckets(g);");
insert(rehash[3].range.begin, "watch_relink(g, i, p);");
insert(grow[2].inner.at(-1).range.end, "watch_head(g, h, i);");
insert(rule[5].range.begin, "watch_rule(g, r);");
insert(rule[6].range.begin, "watch_head(g, h, g->rules.n);");
insert(rule[7].range.begin, "watch_append(g);");
const define = fn("k_define").inner.at(-1).inner;
insert(define[8].inner[1].inner[2].range.begin, "watch_arms(r);");
insert(define[10].range.begin, "watch_arms(r);");
insert(fn("k_call").inner.at(-1).range.end, "watch_call(w);");

const parts = [];
let prev = 0;
for (const { at, code } of edits.sort((a, b) => a.at - b.at)) {
  assert.ok(at > prev);
  parts.push(source.subarray(prev, at), code);
  prev = at;
}
writeFileSync(process.argv[3], Buffer.concat([...parts, source.subarray(prev)]));
