/**
 * Recursive-descent lexer & parser for the kTVM textual DSL (.ktvmp / .ktvm).
 *
 * Implements the exact EBNF grammar from DOCS/KTVM_SPEC.md §9.
 */

import { KTVMSyntaxError, S, createModule } from "./ast.mjs";
import { KERNEL_ASSIGN_SYNTAX, KERNEL_STMT_SYNTAX, KERNEL_TERM_SYNTAX, NET_SYNTAX } from "./syntax.mjs";

// Whitespace, line comments `-- ...` and `// ...`, and block comments
const BLANK = /(?:[ \t\r\n]+|(?:--|\/\/)[^\n]*|\/\*[^]*?\*\/)*/y;

// One token, or else the start of a block comment without an end or any other single character
const TOKEN = new RegExp([
  /"(?:[^"\\]+|\\u[^]{0,4}|\\[^])*"?/, // string, perhaps unterminated
  /\/\*|->|=>|\.\.\./,
  /@[0-9]+/, // offset, used in `peek_bits %in, @0, 2`
  /[$@&%][A-Za-z_][\w?'-]*/,
  /0[bB][01]*/,
  /[0-9]+(?:\.[0-9]+)?/,
  /[A-Za-z_](?:(?!->)[\w?'-])*/,
  /[^]/
].map((pattern) => pattern.source).join("|"), "y");

const TYPE_OF_PUNCTUATION = new Map([["->", "ARROW"], ["=>", "FAT_ARROW"], ["...", "ELLIPSIS"]]);
for (const ch of "(){}[]:;,=.|/?+-") TYPE_OF_PUNCTUATION.set(ch, ch);
const TYPE_OF_SIGIL = { "$": "SCHEMA_ID", "@": "PROC_ID", "&": "TABLE_ID", "%": "VAR_ID" };
const ESCAPES = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" };

export function tokenize(source) {
  const tokens = [];
  let i = 0;
  let line = 1;
  let lineStart = 0;

  /** Consume and return what the sticky `pattern` matches here. */
  const take = (pattern) => {
    pattern.lastIndex = i;
    pattern.test(source);
    const text = source.slice(i, pattern.lastIndex);
    for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) {
      line += 1;
      lineStart = i + at + 1;
    }
    i += text.length;
    return text;
  };

  let start;
  const push = (type, value) => tokens.push({ type, value, line: start.line, col: start.col });
  const fail = (message) => {
    throw new KTVMSyntaxError(message, start);
  };

  while (true) {
    take(BLANK);
    start = { line, col: i - lineStart + 1 };
    if (i >= source.length) {
      push("EOF", "");
      return tokens;
    }

    const text = take(TOKEN);
    const ch = text[0];
    const punctuation = TYPE_OF_PUNCTUATION.get(text);
    if (punctuation) {
      push(punctuation, text);
    } else if (/[A-Za-z_]/.test(ch)) {
      push("IDENT", text);
    } else if (/^0b/i.test(text)) {
      if (text.length === 2) fail("Empty binary literal 0b");
      push("BITS_LIT", text.slice(2));
    } else if (/[0-9]/.test(ch)) {
      push(text.includes(".") ? "FLOAT" : "INT", text);
    } else if (ch === "\"") {
      const value = text.replace(/^"|"$|\\(?:u([^]{0,4})|([^]))/g, (_, hex, escape) => {
        if (escape !== undefined) return ESCAPES[escape] ?? escape;
        if (hex === undefined) return "";
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail(`Invalid \\u escape '\\u${hex}'`);
        return String.fromCharCode(parseInt(hex, 16));
      });
      if (!/^"(?:[^"\\]|\\[^])*"$/.test(text)) fail("Unterminated string literal");
      push("STRING", value);
    } else if (/^@[0-9]/.test(text)) {
      push("AT_INT", Number(text.slice(1)));
    } else if (ch in TYPE_OF_SIGIL) {
      if (text.length === 1) fail(`Unexpected sigil '${ch}' without identifier`);
      push(TYPE_OF_SIGIL[ch], text);
    } else {
      fail(text === "/*" ? "Unterminated block comment" : `Unexpected character '${ch}'`);
    }
  }
}

/** How each kind of field in `syntax.mjs` is read. */
const FIELD_READERS = {
  var: (p) => p.expect("VAR_ID").value,
  proc: (p) => p.expect("PROC_ID").value,
  table: (p) => p.expect("TABLE_ID").value,
  name: (p) => p.expect("IDENT").value,
  int: (p) => Number(p.expect("INT").value),
  offset: (p) => p.expect("AT_INT").value,
  bits: (p) => p.expect("BITS_LIT").value,
  label: (p) => p.parseLabel(),
  schema: (p) => p.parseSchemaExpr(),
  schemaArgs: (p) => p.parseSchemaList(() => p.parseSchemaExpr()),
  vars: (p) => p.parseParens(() => p.read("var")),
  labeledVars: (p) => p.parseParens(() => {
    const label = p.parseLabel();
    p.expect(":");
    return { label, name: p.read("var") };
  }),
  exits: (p) => p.parseExitMap()
};

class Parser {
  constructor(tokens) {
    this.tokens = tokens;
    this.pos = 0;
  }

  peek() {
    return this.tokens[this.pos] || this.tokens[this.tokens.length - 1];
  }

  next() {
    return this.tokens[this.pos++];
  }

  expect(type, value = null) {
    const tok = this.peek();
    if (tok.type !== type || (value !== null && tok.value !== value)) {
      const want = value !== null ? `'${value}'` : type;
      throw new KTVMSyntaxError(`Expected ${want}, got ${tok.type} ('${tok.value}')`, tok);
    }
    return this.next();
  }

  match(type, value = null) {
    const tok = this.peek();
    if (tok.type === type && (value === null || tok.value === value)) {
      return this.next();
    }
    return null;
  }

  /** Whether the next token is one of the keywords `words`. */
  peekKeyword(words) {
    const tok = this.peek();
    return tok.type === "IDENT" && words.includes(tok.value);
  }

  read(kind) {
    return FIELD_READERS[kind](this);
  }

  /** Items up to the token `close`, which is consumed too. */
  parseUntil(close, parseItem) {
    const items = [];
    while (this.peek().type !== close) items.push(parseItem());
    this.expect(close);
    return items;
  }

  parseBlock(parseItem) {
    this.expect("{");
    return this.parseUntil("}", parseItem);
  }

  /** One or more items with commas between them. */
  parseSequence(parseItem) {
    const items = [parseItem()];
    while (this.match(",")) items.push(parseItem());
    return items;
  }

  parseParens(parseItem) {
    this.expect("(");
    const items = this.peek().type === ")" ? [] : this.parseSequence(parseItem);
    this.expect(")");
    return items;
  }

  /** Schema parameters or arguments in brackets, if there are any. */
  parseSchemaList(parseItem) {
    if (!this.match("[")) return [];
    const items = this.parseSequence(parseItem);
    this.expect("]");
    return items;
  }

  /** The rest of statement `op`, which has the syntax `parts` (see `syntax.mjs`). */
  parseParts(op, parts, node = { op }) {
    const tokenOf = (text) => (/[a-z]/.test(text) ? ["IDENT", text.trim()] : [TYPE_OF_PUNCTUATION.get(text.trim())]);
    for (const part of parts) {
      if (typeof part !== "string") {
        const [field, kind, intro] = part;
        node[field] = !intro || this.match(...tokenOf(intro)) ? this.read(kind) : null;
      } else if (part !== " ") {
        this.expect(...tokenOf(part));
      }
    }
    this.expect(";");
    return node;
  }

  parseModule() {
    // header ::= "ktvm" version layer_kind ("entry" PROC_ID)? ";"
    this.expect("IDENT", "ktvm");
    let version = this.match("FLOAT")?.value;
    if (!version) {
      const maj = this.expect("INT").value;
      this.expect(".");
      version = `${maj}.${this.expect("INT").value}`;
    }
    const layerTok = this.expect("IDENT");
    if (layerTok.value !== "poly" && layerTok.value !== "mono") {
      throw new KTVMSyntaxError(`Expected 'poly' or 'mono', got '${layerTok.value}'`, layerTok);
    }
    const entry = this.match("IDENT", "entry") ? this.read("proc") : null;
    this.expect(";");

    const schemas = [];
    const procs = [];
    const kernels = [];
    const tables = [];

    while (this.peek().type !== "EOF") {
      const kw = this.peek();
      if (kw.type !== "IDENT") {
        throw new KTVMSyntaxError(`Expected top-level declaration, got ${kw.type} ('${kw.value}')`, kw);
      }
      if (this.match("IDENT", "schema")) schemas.push(this.parseSchemaDecl());
      else if (this.match("IDENT", "proc")) procs.push(this.parseProcDecl());
      else if (this.match("IDENT", "kernel")) kernels.push(this.parseKernelDecl());
      else if (this.match("IDENT", "table")) tables.push(this.parseTableDecl());
      else {
        throw new KTVMSyntaxError(`Unknown top-level keyword '${kw.value}'`, kw);
      }
    }

    return createModule({ version, layer: layerTok.value, entry, schemas, procs, kernels, tables });
  }

  // --- Labels & Schemas ---

  parseLabel() {
    const tok = this.peek();
    if (["IDENT", "INT", "STRING", "+", "-"].includes(tok.type)) {
      return this.next().value;
    }
    throw new KTVMSyntaxError(`Expected label, got ${tok.type} ('${tok.value}')`, tok);
  }

  parseSchemaParams() {
    return this.parseSchemaList(() => this.expect("SCHEMA_ID").value);
  }

  parseSchemaDecl() {
    const name = this.expect("SCHEMA_ID").value;
    const params = this.parseSchemaParams();
    this.expect("=");
    const expr = this.parseSchemaExpr();
    this.expect(";");
    return { name, params, expr };
  }

  parseSchemaExpr() {
    const tok = this.peek();
    if (tok.type === "SCHEMA_ID") {
      return S.ref(this.next().value, this.read("schemaArgs"));
    }
    if (this.match("IDENT", "unit")) return S.unit();
    if (this.match("IDENT", "any")) return S.any();
    if (this.peekKeyword(["product", "union", "open_product", "open_union"])) {
      const kind = this.next().value;
      this.expect("{");
      const fields = this.parseFieldSpecs(kind.startsWith("open_"));
      this.expect("}");
      return { kind, fields };
    }
    throw new KTVMSyntaxError(`Expected schema expression, got ${tok.type} ('${tok.value}')`, tok);
  }

  parseFieldSpecs(requireEllipsis) {
    const fields = [];
    let sawEllipsis = false;
    let more = true;
    while (more && this.peek().type !== "}") {
      if (this.match("ELLIPSIS")) {
        sawEllipsis = true;
        this.match(",");
        break;
      }
      const label = this.parseLabel();
      this.expect(":");
      fields.push({ label, schema: this.parseSchemaExpr() });
      more = this.match(",") || this.peek().type === "ELLIPSIS";
    }
    if (requireEllipsis && !sawEllipsis) {
      throw new KTVMSyntaxError("Expected '...' in open_product / open_union", this.peek());
    }
    return fields;
  }

  // --- Procedures (Network Layer) ---

  /** The ports and attributes of a proc or kernel. */
  parseSignature(attrNames) {
    const parsePorts = () => this.parseParens(() => {
      const name = this.read("var");
      this.expect(":");
      return { name, schema: this.parseSchemaExpr() };
    });
    const inputs = parsePorts();
    this.expect("ARROW");
    const outputs = parsePorts();
    const attrs = [];
    while (this.peekKeyword(attrNames)) attrs.push(this.next().value);
    return { inputs, outputs, attrs };
  }

  parseProcDecl() {
    const name = this.read("proc");
    const params = this.parseSchemaParams();
    return { name, params, ...this.parseSignature(["acyclic", "branching", "total"]), body: this.parseNetBlock() };
  }

  parseNetBlock() {
    return this.parseBlock(() => this.parseNetStmt());
  }

  parseNetStmt() {
    const tok = this.expect("IDENT");
    if (Object.hasOwn(NET_SYNTAX, tok.value)) return this.parseParts(tok.value, NET_SYNTAX[tok.value]);
    if (tok.value === "switch") return this.parseSwitch();
    if (tok.value === "spec") {
      const inputs = this.read("vars");
      this.expect("ARROW");
      const outputs = this.read("vars");
      const branches = this.parseBlock(() => {
        this.expect("IDENT", "branch");
        const index = this.read("int");
        this.expect(":");
        return { index, body: this.parseNetBlock() };
      });
      return { op: "spec", inputs, outputs, branches };
    }
    throw new KTVMSyntaxError(`Unknown network instruction '${tok.value}'`, tok);
  }

  parseSwitch() {
    const inputs = this.read("vars");
    const arms = [];
    let defaultBody = null;
    this.parseBlock(() => {
      if (this.match("IDENT", "case")) {
        this.expect("(");
        const patterns = this.parseSequence(() => {
          if (this.match("/")) return { kind: "tag", tag: this.parseLabel() };
          this.expect("IDENT", "_");
          return { kind: "wildcard" };
        });
        this.expect(")");
        this.expect(":");
        arms.push({ patterns, body: this.parseNetBlock() });
      } else if (this.match("IDENT", "default")) {
        this.expect(":");
        defaultBody = this.parseNetBlock();
      } else {
        throw new KTVMSyntaxError(`Expected 'case' or 'default' in switch`, this.peek());
      }
    });
    return { op: "switch", inputs, arms, defaultBody };
  }

  // --- Kernels ---

  parseKernelDecl() {
    const name = this.read("proc");
    const signature = this.parseSignature(["total", "tmc"]);

    this.expect("{");
    const regs = [];
    const stacks = [];
    while (this.peekKeyword(["reg", "stack"])) {
      const isReg = this.next().value === "reg";
      const varName = this.read("name");
      this.expect(":");
      this.expect("IDENT", isReg ? "enum" : "bits");
      if (isReg) {
        this.expect("(");
        const states = this.read("int");
        this.expect(")");
        regs.push({ name: varName, states, init: this.match("=") ? this.read("int") : 0 });
      } else {
        stacks.push({ name: varName });
      }
      this.expect(";");
    }
    const blocks = this.parseUntil("}", () => this.parseKernelBlock());
    return { name, ...signature, regs, stacks, blocks };
  }

  parseKernelBlock() {
    const label = this.read("name");
    this.expect(":");
    const stmts = [];
    let term = null;
    while (!term) {
      term = this.parseKernelTerm();
      if (!term) stmts.push(this.parseKernelStmt());
    }
    return { label, stmts, term };
  }

  parseKernelStmt() {
    if (this.peek().type === "VAR_ID") {
      const dst = this.read("var");
      this.expect("=");
      const op = this.read("name");
      if (Object.hasOwn(KERNEL_ASSIGN_SYNTAX, op)) {
        return this.parseParts(op, KERNEL_ASSIGN_SYNTAX[op], { op, dst });
      }
      throw new KTVMSyntaxError(`Expected 'peek_bits' or 'stack_pop' after '='`, this.peek());
    }

    const tok = this.expect("IDENT");
    if (Object.hasOwn(KERNEL_STMT_SYNTAX, tok.value)) return this.parseParts(tok.value, KERNEL_STMT_SYNTAX[tok.value]);
    throw new KTVMSyntaxError(`Unknown kernel statement '${tok.value}'`, tok);
  }

  parseExitMap() {
    this.expect("{");
    const exits = {};
    while (this.peek().type !== "}") {
      const kTok = this.peek();
      if (kTok.type !== "INT" && !this.peekKeyword(["short", "fail"])) {
        throw new KTVMSyntaxError(`Expected exit key (int, 'short', or 'fail')`, kTok);
      }
      this.next();
      this.expect(":");
      exits[kTok.type === "INT" ? Number(kTok.value) : kTok.value] = this.read("name");
      if (!this.match(",")) break;
    }
    this.expect("}");
    return exits;
  }

  /** The terminator of a kernel block, or null when another statement follows. */
  parseKernelTerm() {
    const op = this.peek().type === "IDENT" ? this.peek().value : "";
    if (Object.hasOwn(KERNEL_TERM_SYNTAX, op)) {
      this.next();
      return this.parseParts(op, KERNEL_TERM_SYNTAX[op]);
    }
    const parseGoto = () => {
      this.expect(":");
      this.expect("IDENT", "goto");
      const target = this.read("name");
      this.expect(";");
      return target;
    };
    if (this.match("IDENT", "switch_bits")) {
      const src = this.read("var");
      const cases = [];
      let defaultTarget = null;
      this.parseBlock(() => {
        if (this.match("IDENT", "case")) {
          const bits = this.read("bits");
          cases.push({ bits, target: parseGoto() });
        } else if (this.match("IDENT", "default")) {
          defaultTarget = parseGoto();
        } else {
          throw new KTVMSyntaxError("Expected 'case' or 'default' in switch_bits", this.peek());
        }
      });
      return { op, src, cases, defaultTarget };
    }
    if (this.match("IDENT", "switch_reg")) {
      const reg = this.read("name");
      const cases = this.parseBlock(() => {
        this.expect("IDENT", "case");
        const value = this.read("int");
        return { value, target: parseGoto() };
      });
      return { op, reg, cases };
    }
    return null;
  }

  // --- Static Bit-Chunk Tables ---

  parseTableDecl() {
    const name = this.read("table");
    const kindTok = this.expect("IDENT");
    if (!["chunk_table", "stack_table", "fsm_table"].includes(kindTok.value)) {
      throw new KTVMSyntaxError(`Invalid table kind '${kindTok.value}'`, kindTok);
    }
    const props = {};
    let entries = null;
    let packedBase64 = null;

    this.parseBlock(() => {
      const key = this.read("name");
      if (key === "entries") {
        entries = this.parseBlock(() => {
          const index = this.read("int");
          this.expect("FAT_ARROW");
          const value = this.parseTableVal();
          this.expect(";");
          return { index, value };
        });
        return;
      }
      if (key === "packed_base64") {
        packedBase64 = this.expect("STRING").value;
      } else {
        this.expect(":");
        props[key] = this.parseTableVal();
      }
      this.expect(";");
    });
    return { name, kind: kindTok.value, props, entries, packedBase64 };
  }

  parseTableVal() {
    const tok = this.peek();
    switch (tok.type) {
      case "INT":
      case "FLOAT":
        return Number(this.next().value);
      case "BITS_LIT":
        return { bits: this.next().value };
      case "STRING":
        return this.next().value;
      case "PROC_ID":
        return { proc: this.next().value };
      case "IDENT":
        return { ident: this.next().value };
      case "[": {
        this.next();
        const arr = [];
        while (this.peek().type !== "]") {
          arr.push(this.parseTableVal());
          if (!this.match(",")) break;
        }
        this.expect("]");
        return arr;
      }
      case "{": {
        this.next();
        const obj = {};
        while (this.peek().type !== "}") {
          const key = this.read("name");
          this.expect(":");
          obj[key] = this.parseTableVal();
          if (!this.match(",")) break;
        }
        this.expect("}");
        return obj;
      }
      default:
        throw new KTVMSyntaxError(`Unexpected token in table value: ${tok.type} ('${tok.value}')`, tok);
    }
  }
}

export function parseModule(source) {
  if (typeof source !== "string") {
    throw new KTVMSyntaxError("parseModule requires a string source");
  }
  return new Parser(tokenize(source)).parseModule();
}
