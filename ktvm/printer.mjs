/**
 * Canonical pretty-printer for kTVM AST modules (.ktvmp / .ktvm).
 *
 * Guarantees exact round-trip idempotency with parser.mjs (`parseModule(printModule(ast))`).
 */

import { KERNEL_ASSIGN_SYNTAX, KERNEL_STMT_SYNTAX, KERNEL_TERM_SYNTAX, NET_SYNTAX } from "./syntax.mjs";

const BARE_LABEL = /^(?:[A-Za-z_][A-Za-z0-9_?'-]*|[0-9]+|[+-])$/;

function formatLabel(label) {
  if (BARE_LABEL.test(label) && !label.includes("->")) {
    return label;
  }
  return JSON.stringify(label);
}

export function printSchemaExpr(expr) {
  switch (expr.kind) {
    case "unit":
    case "any":
      return expr.kind;
    case "ref":
      return `${expr.name}${printSchemaArgs(expr.args)}`;
    case "product":
    case "union":
    case "open_product":
    case "open_union": {
      const parts = (expr.fields || []).map((f) => `${formatLabel(f.label)}: ${printSchemaExpr(f.schema)}`);
      if (expr.kind.startsWith("open_")) parts.push("...");
      return parts.length === 0 ? `${expr.kind} {}` : `${expr.kind} { ${parts.join(", ")} }`;
    }
    default:
      throw new Error(`Unknown schema expr kind: ${expr.kind}`);
  }
}

function printSchemaArgs(args) {
  return args && args.length > 0 ? `[${args.map(printSchemaExpr).join(", ")}]` : "";
}

function printPorts(ports) {
  return (ports || []).map((p) => `${p.name}: ${printSchemaExpr(p.schema)}`).join(", ");
}

/** How each kind of field in `syntax.mjs` is written, where `String` does not do. */
const FIELD_WRITERS = {
  offset: (offset) => `@${offset}`,
  bits: (bits) => `0b${bits}`,
  label: formatLabel,
  schema: printSchemaExpr,
  schemaArgs: printSchemaArgs,
  vars: (vars) => `(${vars.join(", ")})`,
  labeledVars: (fields) => `(${(fields || []).map((f) => `${formatLabel(f.label)}: ${f.name}`).join(", ")})`,
  exits: (exits) => `{ ${Object.entries(exits).map(([k, v]) => `${k}: ${v}`).join(", ")} }`
};

/** Statement `stmt` with the syntax that `table` has for its `op`, or null when it has none. */
function printParts(stmt, table) {
  if (!Object.hasOwn(table, stmt.op)) return null;
  const parts = table[stmt.op];
  let text = parts.length > 0 ? `${stmt.op} ` : stmt.op;
  for (const part of parts) {
    if (typeof part === "string") {
      text += part;
      continue;
    }
    const [field, kind, intro] = part;
    const value = stmt[field];
    if (!intro || value) text += (intro ?? "") + (FIELD_WRITERS[kind] ?? String)(value);
  }
  return `${text};`;
}

/** `lines` in braces after `head`; they are indented already, `indent` is for the first and the last line. */
const printBlock = (indent, head, lines) => [`${indent}${head} {`, ...lines, `${indent}}`].join("\n");

function printNetStmt(stmt, indent) {
  const line = printParts(stmt, NET_SYNTAX);
  if (line) return indent + line;
  const inner = `${indent}  `;
  const printBody = (head, body) => printBlock(inner, `${head}:`, body.map((s) => printNetStmt(s, `${inner}  `)));
  if (stmt.op === "switch") {
    const arms = stmt.arms.map(({ patterns, body }) => {
      const tests = patterns.map((p) => (p.kind === "tag" ? `/${formatLabel(p.tag)}` : "_"));
      return printBody(`case (${tests.join(", ")})`, body);
    });
    if (stmt.defaultBody) arms.push(printBody("default", stmt.defaultBody));
    return printBlock(indent, `switch (${stmt.inputs.join(", ")})`, arms);
  }
  if (stmt.op === "spec") {
    return printBlock(
      indent,
      `spec (${stmt.inputs.join(", ")}) -> (${stmt.outputs.join(", ")})`,
      stmt.branches.map((br) => printBody(`branch ${br.index}`, br.body))
    );
  }
  throw new Error(`Unknown net stmt op: ${stmt.op}`);
}

function printKernelStmt(stmt) {
  const line = printParts(stmt, KERNEL_STMT_SYNTAX);
  if (line) return line;
  const assigned = printParts(stmt, KERNEL_ASSIGN_SYNTAX);
  if (assigned) return `${stmt.dst} = ${assigned}`;
  throw new Error(`Unknown kernel stmt op: ${stmt.op}`);
}

function printKernelTerm(term) {
  const line = printParts(term, KERNEL_TERM_SYNTAX);
  if (line) return `    ${line}`;
  if (term.op === "switch_bits") {
    const cases = term.cases.map((c) => `      case 0b${c.bits}: goto ${c.target};`);
    if (term.defaultTarget) cases.push(`      default: goto ${term.defaultTarget};`);
    return printBlock("    ", `switch_bits ${term.src}`, cases);
  }
  if (term.op === "switch_reg") {
    const cases = term.cases.map((c) => `      case ${c.value}: goto ${c.target};`);
    return printBlock("    ", `switch_reg ${term.reg}`, cases);
  }
  throw new Error(`Unknown kernel term op: ${term.op}`);
}

function printTableVal(val) {
  if (typeof val === "number") return String(val);
  if (typeof val === "string") return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(printTableVal).join(", ")}]`;
  if (val && typeof val === "object") {
    if ("bits" in val) return `0b${val.bits}`;
    if ("proc" in val) return val.proc;
    if ("ident" in val) return val.ident;
    const entries = Object.entries(val).map(([k, v]) => `${k}: ${printTableVal(v)}`);
    return `{ ${entries.join(", ")} }`;
  }
  throw new Error(`Unsupported table value: ${val}`);
}

export function printModule(mod) {
  const entryPart = mod.entry ? ` entry ${mod.entry}` : "";
  const sections = [`ktvm ${mod.version || "0.1"} ${mod.layer}${entryPart};`];
  const printParams = (params) => (params && params.length > 0 ? `[${params.join(", ")}]` : "");
  const printSignature = ({ inputs, outputs, attrs }) =>
    `(${printPorts(inputs)}) -> (${printPorts(outputs)})${attrs && attrs.length > 0 ? ` ${attrs.join(" ")}` : ""}`;

  if (mod.schemas && mod.schemas.length > 0) {
    const lines = mod.schemas.map((s) => `schema ${s.name}${printParams(s.params)} = ${printSchemaExpr(s.expr)};`);
    sections.push(lines.join("\n"));
  }

  for (const proc of mod.procs || []) {
    const head = `proc ${proc.name}${printParams(proc.params)}${printSignature(proc)}`;
    sections.push(printBlock("", head, proc.body.map((stmt) => printNetStmt(stmt, "  "))));
  }

  for (const k of mod.kernels || []) {
    const lines = [
      ...(k.regs || []).map((r) => `  reg ${r.name} : enum(${r.states})${r.init ? ` = ${r.init}` : ""};`),
      ...(k.stacks || []).map((st) => `  stack ${st.name} : bits;`),
      ...(k.blocks || []).flatMap((blk) => [
        `  ${blk.label}:`,
        ...blk.stmts.map((stmt) => `    ${printKernelStmt(stmt)}`),
        printKernelTerm(blk.term)
      ])
    ];
    sections.push(printBlock("", `kernel ${k.name}${printSignature(k)}`, lines));
  }

  for (const t of mod.tables || []) {
    const lines = Object.entries(t.props || {}).map(([k, v]) => `  ${k}: ${printTableVal(v)};`);
    if (t.entries) {
      const rows = t.entries.map((row) => `    ${row.index} => ${printTableVal(row.value)};`);
      lines.push(printBlock("  ", "entries", rows));
    } else if (t.packedBase64 != null) {
      lines.push(`  packed_base64 ${JSON.stringify(t.packedBase64)};`);
    }
    sections.push(printBlock("", `table ${t.name} ${t.kind}`, lines));
  }

  return `${sections.join("\n\n")}\n`;
}
