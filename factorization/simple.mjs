// A mixed word contains output letters, { read: i } nonterminals, and
// { word: j } abbreviations for shared, finite subwords. Only a read
// selects a production. The result of construction is plain JSON data.
export function simpleGrammar(build, witness) {
  const rules = [];
  const ids = new Map();
  const definitions = [];
  function word(key, define) {
    if (!ids.has(key)) {
      ids.set(key, definitions.length);
      definitions.push(define);
    }
    return { word: ids.get(key) };
  }
  function read(rule) {
    return { read: rules.push(rule) - 1 };
  }
  function dead(error) {
    return [read({ error })];
  }

  // Form a binary decision tree from the leaves. A missing branch has
  // no production. A singleton choice is already a finite mixed word.
  function choice(alternatives) {
    if (!alternatives.length) return dead("Invalid input tag in empty union");
    let level = alternatives;
    while (level.length > 1) {
      const next = [];
      for (let i = 0; i < level.length; i += 2) {
        const rule = { 0: level[i] };
        if (i + 1 < level.length) rule[1] = level[i + 1];
        next.push([read(rule)]);
      }
      level = next;
    }
    return level[0];
  }

  const start = build({ word, choice, dead });
  const words = [];
  // Each definition can register more definitions, including back edges.
  for (const define of definitions) words.push(define());

  // Remove compulsory cycles. A word that depends on itself through
  // concatenation alone has no finite derivation. References inside
  // productions are guarded by their input bit and do not count here.
  const { ready, pending } = wordOrder(words);
  for (const i of ready) {
    // Repeated references to a zero-bit unit DAG can otherwise take
    // exponential time even when the complete output word is empty.
    words[i] = words[i].filter(s => s.word === undefined || words[s.word].length);
  }
  for (let i = 0; i < words.length; i++) {
    if (pending[i]) words[i] = dead("Zero-bit cycle in wire pattern");
  }
  // Optional proof witness. Keep names and the elimination mask out
  // of the serialized grammar and independent of the action alphabet.
  if (witness) {
    for (const [key, i] of ids) witness.push({ key, dead: pending[i] !== 0 });
  }
  return { start, words, rules };
}

// A topological order for the unguarded dependencies only. A nonzero
// pending count means that expansion would have to pass through a cycle.
export function wordOrder(words) {
  const parents = words.map(() => []);
  const pending = words.map(() => 0);
  const ready = [];
  words.forEach((body, i) => {
    for (const symbol of body) {
      if (symbol.word === undefined) continue;
      parents[symbol.word].push(i);
      pending[i]++;
    }
    if (!pending[i]) ready.push(i);
  });
  for (const i of ready) {
    for (const parent of parents[i]) {
      if (--pending[parent] === 0) ready.push(parent);
    }
  }
  return { ready, pending };
}

// Leftmost rewriting on one packed payload. Stream the output letters
// in order. The caller checks byte padding after the returned bit offset.
export function runSimple(grammar, bytes, start, emit) {
  const { words, rules } = grammar;
  const stack = [];
  function push(body) {
    for (let i = body.length - 1; i >= 0; i--) stack.push(body[i]);
  }
  let pos = start;
  push(grammar.start);
  while (stack.length) {
    const symbol = stack.pop();
    if (symbol.word !== undefined) {
      push(words[symbol.word]);
    } else if (symbol.read !== undefined) {
      const rule = rules[symbol.read];
      if (rule.error) throw new TypeError(rule.error);
      if (pos >= bytes.length * 8) throw new TypeError("Truncated wire payload");
      const bit = (bytes[Math.floor(pos / 8)] >>> (7 - (pos & 7))) & 1;
      pos++;
      if (!rule[bit]) throw new TypeError("Invalid union ordinal in wire payload");
      push(rule[bit]);
    } else {
      emit(symbol);
    }
  }
  return pos;
}
