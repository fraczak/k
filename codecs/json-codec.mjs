import { Value, composePattern, isProduct, isVariant } from "../Value.mjs";
import { patternFromFilter } from "./runtime/codec-sdk.mjs";
import { STRING_PATTERN_PROPERTY_LIST, textToStringValue, stringValueToText } from "./string-codec.mjs";
import { UNIT, requireProduct } from "./runtime/unicode-string.mjs";
import { FLOAT64_PATTERN, encodeNumberToValue, decodeValueToNumber } from "./ieee.mjs";

const LITERALS = { null: null, true: true, false: false };
const BOOL_PATTERN = patternFromFilter("?< {} false, {} true >");
const NULL_PATTERN = patternFromFilter("?< {} null >");

function fromJsonValue(value) {
  if (value === null) {
    return Value.variant("null", UNIT);
  }
  if (typeof value === "boolean") {
    return Value.variant(value ? "true" : "false", UNIT);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("JSON numbers must be finite");
    }
    return encodeNumberToValue(value);
  }
  if (typeof value === "string") {
    return textToStringValue(value);
  }
  if (typeof value === "object") {
    const product = {};
    for (const [key, item] of Object.entries(value)) {
      product[key] = fromJsonValue(item);
    }
    return Value.product(product);
  }
  throw new Error(`Unsupported JSON value: ${value}`);
}

function patternFromJsonValue(value) {
  if (value === null) return NULL_PATTERN;
  if (typeof value === "boolean") return BOOL_PATTERN;
  if (typeof value === "number") return FLOAT64_PATTERN;
  if (typeof value === "string") return STRING_PATTERN_PROPERTY_LIST;
  if (Array.isArray(value)) {
    return composePattern(
      "closed-product",
      value.map((item, index) => [String(index), patternFromJsonValue(item)])
    );
  }
  if (value && typeof value === "object") {
    return composePattern(
      "closed-product",
      Object.keys(value)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        .map((key) => [key, patternFromJsonValue(value[key])])
    );
  }
  throw new Error(`Unsupported JSON value: ${value}`);
}

function toJsonValue(value) {
  if (isVariant(value)) {
    if (Object.hasOwn(LITERALS, value.tag)) {
      requireProduct(value.value, `json.${value.tag}`);
      return LITERALS[value.tag];
    }
    return stringValueToText(value);
  }

  const product = requireProduct(value, "json.value");
  const keys = Object.keys(product);
  const isArray = keys.every((key, index) => key === String(index));

  if (isArray) {
    return keys.map((key) => {
      const child = product[key];
      if (isVariant(child)) return toJsonValue(child);
      if (isProduct(child)) {
        try {
          return decodeValueToNumber(child);
        } catch {}
      }
      return toJsonValue(child);
    });
  }

  // Distinguish object from number by shape first.
  const numberKeys = ["0_sign", "1_exp11", "2_fraction"];
  if (keys.length === numberKeys.length && numberKeys.every((key) => key in product)) {
    return decodeValueToNumber(value);
  }

  // Distinguish object from string list by trying the string decoder.
  try {
    return stringValueToText(value);
  } catch {}

  return keys.reduce((result, key) => {
    result[key] = toJsonValue(product[key]);
    return result;
  }, {});
}

export { fromJsonValue, toJsonValue, patternFromJsonValue, encodeNumberToValue, decodeValueToNumber, BOOL_PATTERN, NULL_PATTERN };
export default { fromJsonValue, toJsonValue, patternFromJsonValue, encodeNumberToValue, decodeValueToNumber, BOOL_PATTERN, NULL_PATTERN };
