import { Value, isProduct } from "../Value.mjs";
import { isUVMLiveHandle, UVMLiveBoundaryError } from "./live-session.mjs";

export function encodeLiveWords(value, layout, acquire) {
  const words = [];
  const stack = [{ value, schema: 0 }];
  const active = new Set();
  while (stack.length) {
    const task = stack.pop();
    if (task.leave) {
      active.delete(task.value);
      continue;
    }
    const [kind, edges] = layout[task.schema];
    const current = task.value;
    if (kind === "opaque") {
      words.push(acquire(current, edges));
      continue;
    }
    if (!current || typeof current !== "object" || Array.isArray(current) || active.has(current) || isUVMLiveHandle(current)) {
      throw new UVMLiveBoundaryError("invalid-value", "Expected a finite live algebraic value");
    }
    active.add(current);
    stack.push({ leave: true, value: current });
    if (kind === "closed-product") {
      const fields = isProduct(current) ? current.product : current;
      if (Object.keys(fields).length !== edges.length || edges.some(([label]) => !Object.hasOwn(fields, label))) {
        throw new UVMLiveBoundaryError("invalid-value", "Live product fields do not match the closed layout");
      }
      for (let i = edges.length - 1; i >= 0; i--) {
        const [label, schema] = edges[i];
        stack.push({ schema, value: fields[label] });
      }
    } else {
      const ordinal = edges.findIndex(([label]) => label === current.tag);
      if (ordinal < 0 || !Object.hasOwn(current, "value")) {
        throw new UVMLiveBoundaryError("invalid-value", "Live variant tag does not match the closed layout");
      }
      words.push(BigInt(ordinal));
      stack.push({ schema: edges[ordinal][1], value: current.value });
    }
  }
  return words;
}

export function decodeLiveWords(words, layout, leaf) {
  const result = {};
  const stack = [{ schema: 0, into: result, key: "value" }];
  let i = 0;
  while (stack.length) {
    const { schema, into, key } = stack.pop();
    const [kind, edges] = layout[schema];
    if (kind === "closed-product") {
      const fields = Object.create(null);
      into[key] = Value.product(fields);
      for (let j = edges.length - 1; j >= 0; j--) {
        const [label, child] = edges[j];
        stack.push({ schema: child, into: fields, key: label });
      }
      continue;
    }
    if (i === words.length) throw new UVMLiveBoundaryError("invalid-value", "Truncated live value");
    const word = words[i++];
    if (kind === "opaque") {
      leaf(word, edges, into, key);
    } else {
      if (word >= BigInt(edges.length)) throw new UVMLiveBoundaryError("invalid-value", "Invalid live variant ordinal");
      const [tag, child] = edges[Number(word)];
      const variant = Value.variant(tag, null);
      into[key] = variant;
      stack.push({ schema: child, into: variant, key: "value" });
    }
  }
  if (i !== words.length) throw new UVMLiveBoundaryError("invalid-value", "Extra words after live value");
  return result;
}
