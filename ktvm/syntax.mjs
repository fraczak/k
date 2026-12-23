/**
 * Concrete syntax of the kTVM statements that fit on one line, read by
 * `parser.mjs` and written by `printer.mjs`.
 *
 * A statement is its `op` followed by these parts and a semicolon. A string is
 * literal text, `[field, kind]` is a field of the AST node, and
 * `[field, kind, text]` is a field that is null unless `text` introduces it.
 */

const ARROW = " -> ";
const SRC = ["src", "var"];
const DST = ["dst", "var"];
const SCHEMA = ["schema", "schema"];
const TAG = ["tag", "label"];
const WIDTH = ["width", "int"];
const BITS = ["bits", "bits"];
const STACK = ["stack", "name"];
const TABLE = ["table", "table"];
const REG = ["reg", "name"];
const CONVERSION = [SRC, " : ", ["srcSchema", "schema"], ARROW, DST, " : ", ["dstSchema", "schema"]];
const CALL_PORTS = [["inputs", "vars"], ARROW, ["outputs", "vars"]];
const EXITS = [ARROW, "exits ", ["exits", "exits"]];

export const NET_SYNTAX = {
  chan: [["name", "var"], " : ", SCHEMA],
  barrier: [["name", "var"]],
  drain: [SRC, " : ", SCHEMA, ["barrier", "var", ARROW]],
  gate: [["barrier", "var"], ", ", SRC, ARROW, DST],
  splice: [SRC, ARROW, DST],
  coerce: CONVERSION,
  const_unit: ["-> ", DST],
  tee: [SRC, ARROW, ["dsts", "vars"]],
  wrap: ["|", TAG, " ", SRC, ARROW, DST],
  match: ["/", TAG, " ", SRC, ARROW, DST],
  demux: [SRC, " : ", SCHEMA, ARROW, ["fields", "labeledVars"]],
  mux: [["fields", "labeledVars"], ARROW, DST, " : ", SCHEMA],
  project: [".", ["field", "label"], " ", ...CONVERSION],
  guard: ["?", SCHEMA, " ", SRC, ARROW, DST],
  spawn: [
    ["target", "proc"], ["schemaArgs", "schemaArgs"], ...CALL_PORTS, ["after", "var", " after "], ["token", "var", " as "]
  ],
  exec: [["target", "proc"], ...CALL_PORTS]
};

export const KERNEL_STMT_SYNTAX = {
  shift_bits: [SRC, ", ", WIDTH],
  shift_tag: [SRC, ", ", WIDTH, ARROW, ["nextSchema", "schema"]],
  push_bits: [DST, ", ", BITS, ", ", WIDTH],
  unshift_bits: [DST, ", ", BITS, ", ", WIDTH],
  set_reg: [REG, ", ", ["value", "int"]],
  stack_push: [STACK, ", ", BITS, ", ", WIDTH],
  stack_clear: [STACK],
  drain_guard: [SRC, " : ", SCHEMA],
  dpda_copy: [SRC, ARROW, DST, " : ", SCHEMA],
  dpda_coerce: CONVERSION,
  splice: [SRC, ARROW, DST],
  close: [DST],
  yield: [DST, ", ", ["threshold", "int"]]
};

/** Kernel statements that `%dst = ` comes before. */
export const KERNEL_ASSIGN_SYNTAX = {
  peek_bits: [SRC, ", ", ["offset", "offset"], ", ", WIDTH, " else ", ["onEof", "name"]],
  stack_pop: [STACK, ", ", WIDTH, " else ", ["onEmpty", "name"]]
};

export const KERNEL_TERM_SYNTAX = {
  goto: [["target", "name"]],
  retire: [],
  fail: [],
  handoff: [["target", "proc"], ...CALL_PORTS],
  table_step: [TABLE, ", ", REG, ", ", ["inputs", "vars"], ", ", ["outputs", "vars"], ...EXITS],
  stack_table_step: [TABLE, ", ", REG, ", ", ["input", "var"], ", ", STACK, ", ", ["output", "var"], ...EXITS],
  fsm_table_step: [TABLE, ", ", ["input", "var"], ", ", ["outputs", "vars"], ...EXITS]
};
