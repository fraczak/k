import { Value } from "../../Value.mjs";
import { decodeWire, encodeToWire } from "../../codecs/runtime/prefix-codec.mjs";
import { BitDeque } from "../../ktvm/bit-deque.mjs";
import { frameEnvelopedWire } from "../../ktvm/wire.mjs";
import { objectToFunction } from "../../object.mjs";
import { normalizeKObject } from "../../uvm/compile-c.mjs";

export const PRESENCE_RELATION = "< .x |found, {} |missing >";

export function presenceFixtures() {
  const unit = Value.product({});
  const unitNode = ["closed-product", []];
  const payload = new BitDeque(-1);
  let missing, openEmpty;
  try {
    // The ordinary value encoder closes product witnesses by default.
    missing = Buffer.from(frameEnvelopedWire([["open-product", [["y", 1]]], unitNode], payload));
    openEmpty = Buffer.from(frameEnvelopedWire([["open-product", []]], payload));
  } finally {
    payload.release();
  }

  const present = encodeToWire(Value.product({ x: Value.variant("red", unit) }), [
    ["closed-product", [["x", 1]]],
    ["closed-union", [["blue", 2], ["green", 2], ["red", 2]]], unitNode
  ]);
  const openPresent = encodeToWire(Value.product({ x: unit }), [
    ["open-product", [["x", 1]]], unitNode
  ], { preserveOpenProducts: true });
  const closedMissing = encodeToWire(Value.product({ y: unit }), [
    ["closed-product", [["y", 1]]], unitNode
  ]);
  const evaluate = objectToFunction(normalizeKObject(PRESENCE_RELATION));
  const expected = (wire) => {
    const result = evaluate(decodeWire(wire, { eager: true }).value);
    return encodeToWire(result, result.pattern);
  };
  return { missing, openEmpty, present, openPresent, closedMissing, expected };
}
