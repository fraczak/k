// Textual K values. The parser and printer share the wire codecs' string[].
import { parse as parseValueText } from "./valueParser.mjs";
import { fromObject, isProduct, isVariant } from "./Value.mjs";
import { STRING_PATTERN_PROPERTY_LIST, stringValueToText } from "./codecs/string-codec.mjs";
import { schemasEquivalent } from "./ktvm/schema.mjs";

export function parseValue(text) {
  return parseValueText(text);
}

function labelText(label) {
  if (/^[a-zA-Z0-9_][a-zA-Z0-9_?!]*$/.test(label)) return label;
  return "'" + JSON.stringify(label).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'") + "'";
}

// A nil tag alone carries no evidence that it denotes text. Require the
// string schema at this position, including when it comes from the parent.
function isString(pattern, id) {
  if (pattern === STRING_PATTERN_PROPERTY_LIST && id === 0) return true;
  const node = pattern?.[id];
  return node?.[0] === "closed-union" && node[1].length === 2 &&
    node[1].some(([tag]) => tag === "cons") &&
    schemasEquivalent(pattern, id, STRING_PATTERN_PROPERTY_LIST, 0);
}

export function printValue(value) {
  const out = [];
  const stack = [{ value }];
  while (stack.length) {
    const item = stack.pop();
    if (typeof item === "string") {
      out.push(item);
      continue;
    }
    const v = item.value;
    const pattern = item.id == null ? v.pattern : item.pattern;
    const id = item.id ?? 0;
    const edges = pattern?.[id]?.[1];
    if (isVariant(v)) {
      if (isString(pattern, id)) {
        const text = stringValueToText(v, { canonical: true });
        if (text !== null) {
          out.push(JSON.stringify(text));
          continue;
        }
      }
      const label = labelText(v.tag);
      if (isProduct(v.value) && Object.keys(v.value.product).length === 0) {
        out.push(label);
      } else {
        out.push("{", label, ":");
        stack.push("}", { value: v.value, pattern, id: edges?.find(([key]) => key === v.tag)?.[1] });
      }
    } else if (isProduct(v)) {
      const keys = Object.keys(v.product);
      const vector = keys.length > 0 && keys.every((key, i) => key === String(i));
      const targets = new Map(edges);
      out.push(vector ? "[" : "{");
      stack.push(vector ? "]" : "}");
      for (let i = keys.length - 1; i >= 0; i--) {
        const key = keys[i];
        stack.push({ value: v.product[key], pattern, id: targets.get(key) });
        if (!vector) stack.push(labelText(key) + ":");
        if (i > 0) stack.push(",");
      }
    } else {
      throw new TypeError("Expected a K product or variant");
    }
  }
  return out.join("");
}

export { fromObject };
export default { parseValue, printValue, fromObject };
