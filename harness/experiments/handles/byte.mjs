import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Value } from "../../../Value.mjs";
import { patternFromFilter } from "../../../codecs/runtime/pattern-k.mjs";
import { decodeWire, encodeToWire } from "../../../codecs/runtime/prefix-codec.mjs";
import { BitDeque } from "../../../ktvm/bit-deque.mjs";
import { compileObjectToKTVM } from "../../../ktvm/lower-kir.mjs";
import { encodePayloadToDeque } from "../../../ktvm/wire.mjs";
import { compileLibrary, loadLibrary } from "../../../object.mjs";
import { closedPatternToCodeHash } from "../../../repl-codecs.mjs";
import { compileUVMTarget, normalizeKObject } from "../../../uvm/index.mjs";
import { encodeLiveWords } from "../../../uvm/live-transfer.mjs";
import { analyzeSchemas } from "../../../uvm/schema-analyze.mjs";

function payload(value, pattern) {
  const bits = new BitDeque(-1);
  try {
    encodePayloadToDeque(value, pattern, bits);
    assert.equal(bits.length, 8);
    return bits.shiftBits(8);
  } finally {
    bits.release();
  }
}

export async function checkByte() {
  const core = loadLibrary(compileLibrary(readFileSync(new URL("../../../core.k", import.meta.url), "utf8")));
  const options = { libraries: [core], useSpecs: ["byte[]"] };
  const plain = patternFromFilter("?byte[]", options);
  const wrapped = patternFromFilter("?{ byte[] byte }", options);
  assert.equal(closedPatternToCodeHash(plain), core.patternAlias.byte);
  const name = closedPatternToCodeHash(wrapped);
  assert.equal(name, "@fL7vwAdcswC3ZKWJxU4D3H87KnRahkmL9AfbrFJWsvYT");
  assert.notEqual(name, core.patternAlias.byte);

  const identity = normalizeKObject("()");
  for (const pattern of [plain, wrapped]) {
    const { module } = compileObjectToKTVM(identity, identity.main, pattern);
    const { schemaNodes, inSchemaId } = analyzeSchemas(module);
    assert.equal(schemaNodes[inSchemaId].fixedBits, 8);
    assert.equal(schemaNodes[inSchemaId].reprClass, "IMM");
  }

  // Spell out the library pattern so that the Wasm compiler has a standalone source.
  const filter = "?{{ < {} 0, {} 1 > = B 7, B 6, B 5, B 4, B 3, B 2, B 1, B 0 } byte }";
  assert.deepEqual(patternFromFilter(filter), wrapped);
  const projection = await compileUVMTarget(filter + " .byte .7", wrapped, { target: "wasm" });
  try {
    for (let n = 0; n < 256; n++) {
      const fields = {};
      for (let i = 0; i < 8; i++) fields[i] = Value.variant(String((n >> i) & 1), Value.product({}));
      const byte = Value.product(fields);
      const product = Value.product({ byte });
      const bits = payload(byte, plain);
      assert.equal(bits, payload(product, wrapped));
      // Field 0 comes first on the wire and is the low bit of our host octet.
      if (n === 1) assert.equal(bits, 0b10000000);
      assert.equal(encodeLiveWords(byte, plain).length, 8);
      assert.equal(encodeLiveWords(product, wrapped).length, 8);
      const result = await projection.execute(encodeToWire(product, wrapped));
      assert.equal(result.status, "OK");
      assert.equal(decodeWire(result.wire, { eager: true }).value.tag, fields[7].tag);
    }
  } finally {
    await projection.close();
  }
}
