import { compileObjectBuffer, decodeObject } from "../object.mjs";
import { patternToPropertyList } from "../codecs/runtime/pattern-json.mjs";
import { compileObjectToKTVM } from "../ktvm/lower-kir.mjs";
import { optimizeKTVM } from "../ktvm/optimize/index.mjs";
import { splitWireHeaderOnly } from "../ktvm/wire.mjs";
import { compileMonoModuleToUVMC } from "./codegen-c.mjs";

export function normalizeInputPlist(inputPattern) {
  if (!inputPattern) {
    throw new TypeError("UVM requires a concrete closed input pattern or property-list");
  }
  if (
    Array.isArray(inputPattern) &&
    inputPattern.length > 0 &&
    Array.isArray(inputPattern[0]) &&
    typeof inputPattern[0][0] === "string"
  ) {
    return inputPattern;
  }
  return patternToPropertyList(inputPattern);
}

export function normalizeKObject(sourceOrObject) {
  if (typeof sourceOrObject === "string") {
    return decodeObject(compileObjectBuffer(sourceOrObject));
  }
  if (Buffer.isBuffer(sourceOrObject)) {
    return decodeObject(sourceOrObject);
  }
  if (sourceOrObject && sourceOrObject.format === "k-object") {
    return sourceOrObject;
  }
  throw new TypeError("UVM expected K source string, .ko Buffer, or decoded k-object");
}

export function generateUVMC(
  sourceOrObject,
  inputPattern,
  {
    relation = null,
    inputWire = null,
    fuse = true,
    tables = true,
    budgetBytes = undefined,
    validate = true,
    verifyTables = true,
    runtimeHeader = undefined
  } = {}
) {
  const kObj = normalizeKObject(sourceOrObject);
  const inPlist = normalizeInputPlist(inputPattern);
  const entryRel = relation || kObj.main || "__main__";

  const lowered = compileObjectToKTVM(kObj, entryRel, inPlist, { validate });
  let opt;
  try {
    opt = optimizeKTVM(lowered.module, {
      simplify: true,
      fuse,
      tables,
      unfold: false,
      ...(budgetBytes !== undefined ? { budgetBytes } : {}),
      verifyTables,
      validate
    });
  } catch {
    opt = optimizeKTVM(lowered.module, {
      simplify: true,
      fuse: false,
      tables: false,
      unfold: false,
      verifyTables: false,
      validate
    });
  }

  const acceptedInputPlists = [inPlist];
  if (inputWire) {
    try {
      acceptedInputPlists.push(splitWireHeaderOnly(inputWire).headerPlist);
    } catch { /* ignore malformed fixture hint */ }
  }

  return compileMonoModuleToUVMC(opt.module, {
    entry: lowered.entry,
    validate,
    verifyTables: false, // already verified by optimizeKTVM above
    acceptedInputPlists,
    runtimeHeader
  });
}
