import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { compileLibraryBuffer, compileObjectBuffer, decodeObject } from "../object.mjs";
import { compileKIRToKTVM } from "../ktvm/lower-kir.mjs";
import { objectToKIRP, resolveRelation, retypeObjectRelation, retypeObjectRelationForBackend } from "../kir.mjs";
import {
  objectToKIRP as backendObjectToKIRP,
  objectToKVMArtifact,
  retypeObjectRelation as backendRetypeObjectRelation
} from "../backend-api.mjs";
import { validateKIRP } from "../objects/validate.mjs";

const object = decodeObject(compileObjectBuffer(`
  id = ();
  .x id
`, { source: "kir-test.k" }));
const kir = objectToKIRP(object);
assert.equal(backendObjectToKIRP(object).format, "k-ir");

assert.equal(kir.format, "k-ir");
assert.equal(kir.version, 1);
assert.equal(kir.layer, "KIR-P");
assert.equal(kir.sourceFormat, "k-object");
assert.equal(kir.kind, "executable");
assert.equal(kir.main, "__main__");
assert.equal(kir.rels.__main__.typeDerivation.status, "converged");
assert.equal(typeof kir.rels.__main__.inputPattern, "number");
assert.equal(typeof kir.rels.__main__.outputPattern, "number");
assert(Array.isArray(kir.rels.__main__.patternGraph.nodes));
assert(kir.rels.__main__.patternGraph.nodes.every((node, index) => node.id === index));
assert.deepEqual(new Set(kir.rels.__main__.patternGraph.nodes.map((node) => node.kind)).has("open-product"), true);
assert.equal(kir.rels.__main__.body.op, "dot");
assert.equal(kir.rels.__main__.body.label, "x");
const retyped = validateKIRP(retypeObjectRelation(object, "__main__", [
  ["closed-product", [["x", 1]]],
  ["closed-product", []]
]));
assert.equal(retyped.layer, "KIR-P");
assert.equal(retyped.kind, "executable");
assert.equal(retyped.main, "__main__");
assert.equal(retyped.rels.__main__.body.op, "ref");
assert.equal(retyped.rels.__main__.body.ref, "__kir_target__");
assert(!("instanceKey" in retyped));
assert(!("callSites" in retyped));
assert.equal(backendRetypeObjectRelation(object, "__main__", [["open-product", []]]).layer, "KIR-P");
assert.throws(
  () => objectToKVMArtifact(object, "__main__", [["open-product", []]]),
  /\.kvm emission requires a singleton input pattern/
);
const kvmArtifact = objectToKVMArtifact(object, "__main__", [
  ["closed-product", [["x", 1]]],
  ["closed-product", []]
]);
assert.equal(kvmArtifact.format, "k-vm");
assert.equal(kvmArtifact.layer, "KVM");
assert.equal(kvmArtifact.entry, "__main__");
assert.deepEqual(kvmArtifact.inputPattern, [
  ["closed-product", [["x", 1]]],
  ["closed-product", []]
]);
assert.deepEqual(kvmArtifact.outputPattern, [["closed-product", []]]);
assert.ok(kvmArtifact.functions.__main__);
assert.equal(kvmArtifact.kir.layer, "KIR-P");
assert(!("instanceKey" in kvmArtifact));

const helperObject = decodeObject(compileObjectBuffer("pick = .x; {.a pick left, .b pick right}", { source: "kir-helper.k" }));
const helperRetyped = validateKIRP(retypeObjectRelation(helperObject, "__main__", [
  ["open-product", [["a", 1], ["b", 2]]],
  ["open-product", [["x", 3]]],
  ["open-product", [["x", 4]]],
  ["closed-product", []],
  ["closed-product", []]
]));
assert.equal(helperRetyped.layer, "KIR-P");
assert.equal(helperRetyped.kind, "executable");
assert.ok(helperRetyped.rels.pick);
assert(!("instanceKey" in helperRetyped));
assert(!("callSites" in helperRetyped));

const punctuatedFields = decodeObject(compileObjectBuffer(`
  hold = |some;
  { {{} "a,b"} hold first, {{} a, {} b} hold second }
`));
const punctuatedRetyped = retypeObjectRelationForBackend(punctuatedFields, "__main__", [["closed-product", []]]);
assert.deepStrictEqual(punctuatedRetyped.outputPattern, [
  ["closed-product", [["first", 1], ["second", 4]]],
  ["open-union", [["some", 2]]],
  ["closed-product", [["a,b", 3]]],
  ["closed-product", []],
  ["open-union", [["some", 5]]],
  ["closed-product", [["a", 3], ["b", 3]]]
]);

const library = decodeObject(compileLibraryBuffer("succ = |succ;\n", { source: "kir-lib.k" }));
const libraryKir = objectToKIRP(library);
assert.equal(libraryKir.kind, "library");
assert.equal(libraryKir.main, null);
assert(Object.values(libraryKir.rels).some((rel) => rel.body.op === "vid"));

// Executables keep source names as keys, while libraries may already
// have the canonical name as a key.
{
  const canonical = helperObject.relAlias.pick;
  const input = [["closed-product", [["x", 1]]], ["closed-product", []]];
  const local = resolveRelation(helperObject, "pick");
  assert.equal(resolveRelation(helperObject, canonical).rel, local.rel);
  const source = objectToKIRP(helperObject);
  assert.equal(compileKIRToKTVM(source, canonical, input).entry,
    compileKIRToKTVM(source, "pick", input).entry);
  assert.throws(() => resolveRelation(helperObject, "toString"), /not found/);
}

{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "k-kir-symlink-"));
  try {
    const kirPath = fileURLToPath(new URL("../kir.mjs", import.meta.url));
    const linkPath = path.join(tmpDir, "k-kir");
    const objectPath = path.join(tmpDir, "id.ko");
    fs.symlinkSync(kirPath, linkPath);
    fs.writeFileSync(objectPath, compileObjectBuffer("id = (); id", { source: "symlink-kir.k" }));

    const helpRes = spawnSync(process.execPath, [linkPath, "--help"], { encoding: "utf8" });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /Usage:/);

    const exportRes = spawnSync(process.execPath, [linkPath, objectPath], { encoding: "utf8" });
    assert.equal(exportRes.status, 0, exportRes.stderr);
    const exported = JSON.parse(exportRes.stdout);
    assert.equal(exported.format, "k-ir");
    assert.equal(exported.layer, "KIR-P");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

console.log("OK");
