function subsetP(v1,v2) {
  const v2Set = new Set(v2);
  return v1.every(x => v2Set.has(x));
}

function eqsetP(v1,v2) {
  return subsetP(v1, v2) && subsetP(v2, v1);
}

const SHAPES = {
  '(...)': { rank: 0, open: true },
  '{...}': { rank: 1, code: 'product', open: true },
  '<...>': { rank: 2, code: 'union', open: true },
  '{}': { rank: 3, code: 'product' },
  '<>': { rank: 4, code: 'union' },
  'type': { rank: 5 }
};

// "{a,b,...}" for {pattern: '{...}', fields: ['a', 'b']}
function showFields({ pattern, fields }) {
  return `${pattern[0]}${fields}${SHAPES[pattern].open ? ',...' : ''}${pattern.at(-1)}`;
}

export function unify_two_patterns(findCode, p1, p2) {
  // console.log(`unify_two_patterns(${JSON.stringify(p1)}, ${JSON.stringify(p2)})`);
  if (p1.pattern === '()' || p2.pattern === '()') {
    throw new Error("Closed unknown pattern '()' is not supported. Use '{}' or '<>' to choose product or union.");
  }
  if ((p1.pattern === '(...)' && (p1.fields || []).length !== 0) || (p2.pattern === '(...)' && (p2.fields || []).length !== 0)) {
    throw new Error("Unknown-kind pattern '(...)' cannot have fields.");
  }
  const s1 = SHAPES[p1.pattern];
  const s2 = SHAPES[p2.pattern];
  if (s1.rank > s2.rank) return unify_two_patterns(findCode, p2, p1);

  if (p1.pattern === 'type') {
    if (p1.type != p2.type)
      throw new Error(`Cannot unify different types: ${p1.type}:${findCode(p1.type).def} and ${p2.type}:${findCode(p2.type).def}`);
    return p2;
  }
  const fieldsFit = s1.open ? subsetP : eqsetP;
  if (p2.pattern === 'type') {
    const code = findCode(p2.type);
    if (s1.code ? code.code === s1.code : ['product', 'union'].includes(code.code)) {
      const fields = Object.keys(code[code.code]);
      if (fieldsFit(p1.fields, fields)) return {...p2, fields};
    }
    throw new Error(`Cannot unify ${JSON.stringify(p1)} with code ${p2.type}:${code.def}`);
  }
  if (s1.code && s1.code !== s2.code) {
    throw new Error(`Cannot unify ${p1.pattern} with ${p2.pattern}`);
  }
  if (s2.open) return {...p2, fields: [...new Set([...p1.fields, ...p2.fields])]};
  if (fieldsFit(p1.fields, p2.fields)) return p2;
  throw new Error(`Cannot unify ${showFields(p1)} with ${showFields(p2)}`);
}
