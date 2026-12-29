import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { compileLibraryBuffer, compileObjectBuffer, decodeObject } from "../object.mjs";
import { objectToKIRP, retypeObjectRelation } from "../kir.mjs";
import { validateKIRP, validateObjectPayload } from "../objects/validate.mjs";

const object = decodeObject(compileObjectBuffer("id = (); id", { source: "validate.k" }));
assert.equal(validateObjectPayload(object), object);
assert.equal(validateKIRP(objectToKIRP(object)).format, "k-ir");
const retyped = validateKIRP(retypeObjectRelation(object, "__main__", [["open-product", []]]));
assert.equal(retyped.layer, "KIR-P");
assert.equal(retyped.kind, "executable");
assert(!("instanceKey" in retyped));

const library = decodeObject(compileLibraryBuffer("succ = |succ;\n", { source: "validate-lib.k" }));
assert.equal(validateObjectPayload(library), library);
assert.equal(validateKIRP(objectToKIRP(library)).kind, "library");

const badObject = {
  ...object,
  rels: {
    ...object.rels,
    __main__: {
      ...object.rels.__main__,
      typeDerivation: { status: "maybe" }
    }
  }
};
assert.throws(
  () => validateObjectPayload(badObject),
  /typeDerivation\.status must be one of/
);

const badKir = objectToKIRP(object);
badKir.rels.__main__.inputPattern = 999;
assert.throws(
  () => validateKIRP(badKir),
  /inputPattern is out of range/
);

{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "k-validate-symlink-"));
  try {
    const validatePath = fileURLToPath(new URL("../objects/validate.mjs", import.meta.url));
    const linkPath = path.join(tmpDir, "k-validate-object");
    const objectPath = path.join(tmpDir, "id.ko");
    fs.symlinkSync(validatePath, linkPath);
    fs.writeFileSync(objectPath, compileObjectBuffer("id = (); id", { source: "symlink-validate.k" }));

    const helpRes = spawnSync(process.execPath, [linkPath, "--help"], { encoding: "utf8" });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /Usage:/);

    const checkRes = spawnSync(process.execPath, [linkPath, objectPath], { encoding: "utf8" });
    assert.equal(checkRes.status, 0, checkRes.stderr);
    assert.match(checkRes.stdout, /OK object/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

console.log("OK");
