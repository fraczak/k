// named-patterns.mjs
// Expansion of named patterns and parameterized type schemes in k ASTs.

import { mapChildExps, mapFields, positionSuffix } from "./expressions.mjs";
import { addCanonicalPatterns } from "./libraries.mjs";

function cloneFilter(filter) {
  if (!filter || typeof filter !== "object") return filter;
  const copy = { ...filter };
  if (filter.fields) {
    copy.fields = mapFields(filter.fields, cloneFilter);
  }
  if (filter.args) {
    copy.args = filter.args.map(cloneFilter);
  }
  return copy;
}

// "(...)" without a name
export function isWildcard(filter) {
  return filter?.type === null && filter.open && !filter.name && Object.keys(filter.fields || {}).length === 0;
}

export function expandFilter(
  filter,
  patterns = {},
  stack = new Set(),
  uniqueIdRef = { val: 0 }
) {
  if (!filter || typeof filter !== "object") return filter;

  if (filter.type === "pattern_apply") {
    const patternName = filter.pattern;
    let template = patterns[patternName];
    if (!template && patternName.startsWith("@")) {
      template = patterns[patternName.slice(1)];
    }
    if (!template && !patternName.startsWith("@")) {
      template = patterns["@" + patternName];
    }
    if (!template) {
      throw new Error(
        `Unknown pattern template '${patternName}[]'${positionSuffix(filter)}`
      );
    }

    if (stack.has(patternName)) {
      const cycle = [...stack, patternName].join(" -> ");
      throw new Error(
        `Cyclic pattern template dependency detected: ${cycle}`
      );
    }

    const expectedArity = template.params.length;
    const actualArity = (filter.args || []).length;
    if (expectedArity !== actualArity) {
      throw new Error(
        `Pattern '${patternName}' expects ${expectedArity} ` +
        `argument${expectedArity === 1 ? "" : "s"}, ` +
        `got ${actualArity}${positionSuffix(filter)}`
      );
    }

    // Expand arguments in caller scope first
    const expandedArgs = (filter.args || []).map((arg) =>
      expandFilter(arg, patterns, stack, uniqueIdRef)
    );

    // Map internal variables and knots to unique fresh names
    const varSubst = {};
    const rootKnot = template.filter?.name;
    if (rootKnot && !template.params.includes(rootKnot)) {
      varSubst[rootKnot] =
        filter.name || `_${rootKnot}_np${++uniqueIdRef.val}`;
    }

    function collectInternalVars(node) {
      if (!node || typeof node !== "object") return;
      if (node.name && !template.params.includes(node.name)) {
        if (!varSubst[node.name]) {
          varSubst[node.name] = `_${node.name}_np${++uniqueIdRef.val}`;
        }
      }
      for (const child of [...Object.values(node.fields || {}), ...(node.args || [])]) {
        collectInternalVars(child);
      }
    }
    collectInternalVars(template.filter);

    const nextStack = new Set(stack);
    nextStack.add(patternName);

    const paramWildcardVars = {};
    for (let i = 0; i < expandedArgs.length; i++) {
      if (isWildcard(expandedArgs[i])) {
        paramWildcardVars[i] = `_wildcard_np${++uniqueIdRef.val}`;
      }
    }

    function substitute(node) {
      if (!node || typeof node !== "object") return node;

      const paramIdx = node.type === "name" ? template.params.indexOf(node.name) : -1;
      if (paramIdx !== -1) {
        return paramWildcardVars[paramIdx]
          ? { type: "name", name: paramWildcardVars[paramIdx], open: true }
          : cloneFilter(expandedArgs[paramIdx]);
      }

      const res = { ...node };
      if (!node.name) {
        delete res.name;
      } else if (!template.params.includes(node.name)) {
        res.name = varSubst[node.name] || node.name;
      }
      if (node.type === "union" || node.type === "product") {
        res.fields = mapFields(node.fields, substitute);
      }
      if (node.type === "pattern_apply") {
        res.args = (node.args || []).map(substitute);
        return expandFilter(res, patterns, nextStack, uniqueIdRef);
      }
      return res;
    }

    const instantiated = substitute(template.filter);
    if (filter.name) {
      instantiated.name = filter.name;
    }
    if (filter.start) {
      instantiated.start = filter.start;
      instantiated.end = filter.end || filter.start;
    }
    return instantiated;
  }

  if (filter.type === "union" || filter.type === "product") {
    return {
      ...filter,
      fields: mapFields(filter.fields, (child) => expandFilter(child, patterns, stack, uniqueIdRef))
    };
  }

  return cloneFilter(filter);
}

export function expandExp(
  exp,
  patterns = {},
  stack = new Set(),
  uniqueIdRef = { val: 0 }
) {
  if (!exp || typeof exp !== "object") return exp;

  switch (exp.op) {
    case "filter":
      return {
        ...exp,
        filter: expandFilter(exp.filter, patterns, stack, uniqueIdRef),
      };
    case "pattern_apply":
      return {
        op: "filter",
        filter: expandFilter(
          { type: "pattern_apply", pattern: exp.pattern, args: exp.args },
          patterns,
          stack,
          uniqueIdRef
        ),
        start: exp.start,
        end: exp.end,
      };
    case "comp":
    case "union":
    case "product":
      return mapChildExps(exp, (subExp) => expandExp(subExp, patterns, stack, uniqueIdRef));
    default:
      return exp;
  }
}

function visiblePatterns(patterns, options) {
  return addCanonicalPatterns({ ...(options.patterns || {}), ...patterns }, options.libraries);
}

export function expandPatternsInRels(rels, patterns = {}, options = {}) {
  const allPatterns = visiblePatterns(patterns, options);
  const uniqueIdRef = { val: 0 };
  for (const relName of Object.keys(rels)) {
    const rel = rels[relName];
    if (rel?.def) {
      rel.def = expandExp(rel.def, allPatterns, new Set(), uniqueIdRef);
    }
  }

  return rels;
}

export function validatePatternDefinitions(
  patterns = {},
  options = {}
) {
  const allPatterns = visiblePatterns(patterns, options);
  for (const [name, pat] of Object.entries(patterns)) {
    if (name.startsWith("@")) continue;
    if (pat?.filter) {
      expandFilter(pat.filter, allPatterns, new Set([name]));
    }
  }
}

export default {
  expandFilter,
  expandExp,
  expandPatternsInRels,
  validatePatternDefinitions,
};
