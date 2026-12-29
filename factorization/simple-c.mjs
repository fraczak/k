import { readFileSync } from "node:fs";
import { wordOrder } from "./simple.mjs";

// Number symbols separately from output letters. Each instruction implements
// one leftmost rewrite. The top of the native stack is its last element.
export function lowerGrammars(grammars) {
  const instructions = [];
  const actions = [];
  const errors = ["Truncated wire payload", "Invalid union ordinal in wire payload"];
  const letters = new Map();

  function lower({ start, words, rules }) {
    const wordBase = instructions.length;
    const readBase = wordBase + words.length;
    instructions.length = readBase + rules.length;
    function address(base, index, length) {
      if (!Number.isSafeInteger(index) || index < 0 || index >= length) {
        throw new TypeError("Invalid grammar reference");
      }
      return base + index;
    }
    function symbol(s) {
      if (s.word !== undefined) return address(wordBase, s.word, words.length);
      if (s.read !== undefined) return address(readBase, s.read, rules.length);
      if (!letters.has(s)) {
        letters.set(s, instructions.length);
        instructions.push({ emit: actions.push(s) - 1 });
      }
      return letters.get(s);
    }
    const block = body => body.map(symbol).reverse();
    words.forEach((body, i) => {
      instructions[wordBase + i] = { push: block(body) };
    });
    if (wordOrder(words).pending.some(Boolean)) throw new TypeError("Unguarded word cycle");
    rules.forEach((rule, i) => {
      instructions[readBase + i] = rule.error
        ? { reject: errors.push(rule.error) - 1 }
        : { read: [0, 1].map(bit => rule[bit] ? block(rule[bit]) : null) };
    });
    return block(start);
  }

  const starts = grammars.map(lower);
  return { starts, instructions, actions, errors };
}

// The C source contains only internal numbers. Labels, roles and diagnostics
// remain in the host tables even when the layout came from a wire header.
export function emitSimpleC(grammars) {
  const { starts, instructions, actions, errors } = lowerGrammars(grammars);
  function push(block) {
    if (block === null) return "REJECT(1);";
    if (!block.length) return "";
    return `static const uint32_t ids[] = { ${block.join(", ")} }; PUSH(ids);`;
  }
  function instruction(op) {
    if (op.emit !== undefined) return `EMIT(${op.emit});`;
    if (op.push !== undefined) return push(op.push);
    if (op.reject !== undefined) return `REJECT(${op.reject});`;
    return `if (*pos == limit) REJECT(0);
        size_t p = (*pos)++;
        if ((wire[p / 8] >> (7 - p % 8)) & 1u) { ${push(op.read[1])} }
        else { ${push(op.read[0])} }`;
  }
  function cases(items, generate) {
    return items.map((item, i) => `case ${i}: { ${generate(item)} break; }`).join("\n      ");
  }
  const cSource = readFileSync(new URL("./simple.c", import.meta.url), "utf8")
    .replace("/* STARTS */", cases(starts, push))
    .replace("/* INSTRUCTIONS */", cases(instructions, instruction));
  return { cSource, actions, errors };
}
