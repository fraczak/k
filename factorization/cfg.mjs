import { wordOrder } from "./simple.mjs";

// A CFG over two disjoint terminal alphabets, input bits and output
// actions. W definitions share finite words. Only R productions read.
const parameters = {
  advance: [], emit: ["bit"], copy: ["bit"],
  begin: ["role", "source"], end: [],
  open: ["role"], close: ["role"],
  fbegin: ["label", "source"], fend: ["label"],
  lookup: ["role", "dest"], end_lookup: [],
  popen: ["role", "dest"], gap: ["label", "dest"],
  pclose: ["role"], end_prod: []
};

function token(s) {
  if (s.word !== undefined) return "W" + s.word;
  if (s.read !== undefined) return "R" + s.read;
  // A space separates symbols, even when labels contain quotes or parentheses.
  const args = parameters[s.op].map(name => JSON.stringify(s[name]).replaceAll(" ", "\\u0020"));
  return "@" + s.op + (args.length ? "(" + args.join(",") + ")" : "");
}

export function formatCFG(grammar, contract) {
  const lines = ["# " + JSON.stringify(contract)];
  function production(lhs, body, bit) {
    const rhs = body.map(token);
    if (bit !== undefined) rhs.unshift(String(bit));
    lines.push(lhs + " -> " + (rhs.join(" ") || "ε"));
  }
  production("S", grammar.start);
  grammar.words.forEach((body, i) => production("W" + i, body));
  grammar.rules.forEach((rule, i) => {
    const lhs = "R" + i;
    if (rule.error) lines.push("# " + lhs + " rejects " + JSON.stringify(rule.error));
    for (const bit of [0, 1]) if (rule[bit]) production(lhs, rule[bit], bit);
  });
  return lines.join("\n") + "\n";
}

function symbol(text) {
  if (/^W\d+$/.test(text)) return { word: Number(text.slice(1)) };
  if (/^R\d+$/.test(text)) return { read: Number(text.slice(1)) };
  const match = /^@([a-z_]+)(?:\((.*)\))?$/s.exec(text);
  if (!match || !Object.hasOwn(parameters, match[1])) throw new TypeError("Invalid CFG symbol " + text);
  const [, op, params] = match;
  const args = params === undefined ? [] : JSON.parse("[" + params + "]");
  const names = parameters[op];
  if (args.length !== names.length) throw new TypeError("Wrong argument count for " + text);
  const action = { op };
  names.forEach((key, i) => {
    const value = args[i];
    if (key === "label" ? typeof value !== "string" :
        !Number.isSafeInteger(value) || value < 0 || (key === "bit" && value > 1)) {
      throw new TypeError("Invalid argument for " + text);
    }
    action[key] = value;
  });
  return action;
}

export function parseCFG(text) {
  const lines = text.trimEnd().split("\n");
  if (lines[0].startsWith("# set ")) lines.shift();
  const header = lines.shift();
  if (!header?.startsWith("# ")) throw new TypeError("Missing CFG contract");
  const contract = JSON.parse(header.slice(2));
  let start;
  const words = [], rules = [];
  for (const line of lines) {
    const dead = /^# R(\d+) rejects (.+)$/s.exec(line);
    if (dead && Number(dead[1]) === rules.length) {
      const error = JSON.parse(dead[2]);
      if (typeof error !== "string" || !error) throw new TypeError("Invalid dead rule");
      rules.push({ error });
      continue;
    }
    const [lhs, arrow, ...rhs] = line.split(" ");
    if (arrow !== "->" || !rhs.length) throw new TypeError("Invalid CFG production");
    if (lhs.startsWith("R")) {
      const bit = rhs.shift();
      if (lhs === "R" + rules.length) rules.push({});
      const rule = rules.at(-1);
      if (lhs !== "R" + (rules.length - 1) || !rule || rule.error ||
          (bit !== "0" && bit !== "1") || rule[bit]) throw new TypeError("Invalid CFG alternative");
      rule[bit] = rhs.map(symbol);
    } else {
      const body = rhs.length === 1 && rhs[0] === "ε" ? [] : rhs.map(symbol);
      if (lhs === "S" && !start) start = body;
      else if (lhs === "W" + words.length) words.push(body);
      else throw new TypeError("Invalid CFG definition " + lhs);
    }
  }
  if (!start) throw new TypeError("Missing CFG start word");
  function check(body) {
    for (const s of body) {
      if ((s.word !== undefined && !words[s.word]) || (s.read !== undefined && !rules[s.read])) {
        throw new TypeError("Undefined CFG nonterminal");
      }
    }
  }
  check(start);
  words.forEach(check);
  for (const rule of rules) {
    if (rule[0]) check(rule[0]);
    if (rule[1]) check(rule[1]);
  }
  if (wordOrder(words).pending.some(Boolean)) throw new TypeError("Unguarded CFG cycle");
  return { contract, grammar: { start, words, rules } };
}
