// expressions.mjs
// Shared traversal and source positions of relation expressions and filters.

export function childExps(exp) {
  switch (exp?.op) {
    case "comp":
      return exp.comp;
    case "union":
      return exp.union;
    case "product":
      return exp.product.map(({ exp: child }) => child);
    default:
      return [];
  }
}

// Copies `exp` with `fn` applied to each direct sub-expression.
export function mapChildExps(exp, fn) {
  switch (exp.op) {
    case "comp":
    case "union":
      return { ...exp, [exp.op]: exp[exp.op].map((child) => fn(child)) };
    case "product":
      return { ...exp, product: exp.product.map(({ label, exp: child }) => ({ label, exp: fn(child) })) };
    default:
      return { ...exp };
  }
}

export function mapFields(fields, fn) {
  return Object.fromEntries(Object.entries(fields || {}).map(([label, child]) => [label, fn(child)]));
}

export function lineRange({ start, end }) {
  return `lines ${start?.line}:${start?.column}...${end?.line}:${end?.column}`;
}

// The position as an error message suffix; empty when the node has none.
export function positionSuffix(node) {
  if (!node.start) return "";
  return node.end ? ` (${lineRange(node)})` : ` (lines ${node.start.line}:${node.start.column})`;
}
