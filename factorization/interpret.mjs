import { Value } from "../Value.mjs";
import { readClosedValue, writeClosedValue } from "./wire.mjs";

// Finite unfolding of the structural KIR fragment. Only a call spends
// depth. A choice can retry on undefined, never on a pending computation.
const pending = Symbol("pending");

export function evaluateKIR(kir, input, depth) {
  if (!Number.isSafeInteger(depth) || depth < 0) throw new RangeError("Invalid unfolding depth");

  function call(name, x, d) {
    if (d === 0) return pending;
    return visit(kir.rels[name].body, x, d - 1);
  }

  function visit(e, x, d) {
    switch (e.op) {
      case "identity": return x;
      case "empty": return undefined;
      case "ref": return call(e.ref, x, d);
      case "dot": return Object.hasOwn(x.product, e.label) ? x.product[e.label] : undefined;
      case "vid": return Value.variant(e.tag, x);
      case "div": return e.tag === x.tag ? x.value : undefined;
      case "comp":
        for (const item of e.items) {
          x = visit(item, x, d);
          if (x === pending || x === undefined) return x;
        }
        return x;
      case "union":
        for (const item of e.items) {
          const y = visit(item, x, d);
          if (y !== undefined) return y;
        }
        return undefined;
      case "product": {
        const fields = Object.create(null);
        for (const { label, expr } of e.fields) {
          const y = visit(expr, x, d);
          if (y === pending || y === undefined) return y;
          fields[label] = y;
        }
        return Value.product(fields);
      }
      default: throw new TypeError(`Unsupported structural operation ${e.op}`);
    }
  }

  const value = call(kir.main, input, depth);
  if (value === pending) return { status: "PENDING" };
  if (value === undefined) return { status: "FAILED" };
  return { status: "OK", value };
}

export function interpretClosed(plan, wire, depth) {
  const input = readClosedValue(plan.inputPattern, wire);
  const { status, value } = evaluateKIR(plan.factor, input, depth);
  return { status, wire: status === "OK" ? writeClosedValue(plan.outputPattern, value) : null };
}
