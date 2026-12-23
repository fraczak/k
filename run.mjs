import assert from "assert";
import { Value, edgeSubpattern, composePattern, withPattern, isProduct, isVariant, setOwnField } from "./Value.mjs"
import { exportPatternGraph, intersectPropertyListPatterns } from "./codecs/runtime/codec.mjs";
import { patternToPropertyList } from "./codecs/runtime/pattern-json.mjs";
import { childExps, positionSuffix } from "./expressions.mjs";
import { jsIntrinsicFunctions } from "./intrinsics.mjs";

const builtin = jsIntrinsicFunctions;

const codes = { };
const staticPatternCache = new WeakMap();
const intersectionCache = new Map();
const singletonCheckCache = new WeakMap();
const patternPairCache = new WeakMap();
const NULL_INTERSECTION = {};

function staticPattern(typePatternGraph, exp, index) {
  if (!typePatternGraph || !exp.patterns) return null;
  return exportedPattern(typePatternGraph, exp.patterns[index]);
}

function isSingletonPattern(pattern) {
  if (singletonCheckCache.has(pattern)) return singletonCheckCache.get(pattern);
  const result = pattern.every(([kind]) => kind === "closed-product" || kind === "closed-union");
  singletonCheckCache.set(pattern, result);
  return result;
}

function intersectPatterns(left, right) {
  if (!left || left.length === 0) return right;
  if (!right || right.length === 0) return left;
  if (left === right) return left;
  if (left[0]?.[0] === "any") return right;
  if (right[0]?.[0] === "any") return left;

  const cached = patternPairCache.get(left)?.get(right);
  if (cached !== undefined) return cached === NULL_INTERSECTION ? null : cached;

  function cache(result) {
    let rightMap = patternPairCache.get(left);
    if (!rightMap) {
      rightMap = new WeakMap();
      patternPairCache.set(left, rightMap);
    }
    rightMap.set(right, result || NULL_INTERSECTION);
    return result;
  }

  if (isSingletonPattern(left) || isSingletonPattern(right)) {
    try {
      return cache(intersectPropertyListPatterns(left, right));
    } catch {
      return cache(null);
    }
  }

  const leftKey = JSON.stringify(left);
  const rightKey = JSON.stringify(right);
  if (leftKey === rightKey) return left;

  const key = `${leftKey}\n${rightKey}`;
  if (intersectionCache.has(key)) return cache(intersectionCache.get(key));

  try {
    const pattern = intersectPropertyListPatterns(left, right);
    intersectionCache.set(key, pattern);
    return cache(pattern);
  } catch {
    intersectionCache.set(key, null);
    return cache(null);
  }
}

function exportedPattern(typePatternGraph, patternId) {
  let graphCache = staticPatternCache.get(typePatternGraph);
  if (!graphCache) {
    graphCache = new Map();
    staticPatternCache.set(typePatternGraph, graphCache);
  }
  patternId = typePatternGraph.find(patternId);
  if (!graphCache.has(patternId)) {
    graphCache.set(
      patternId,
      patternToPropertyList(exportPatternGraph(typePatternGraph, patternId))
    );
  }
  return graphCache.get(patternId);
}

function envelopeError(exp, subject, side, pattern, label, envelope) {
  return new TypeError(
    `Type Error in '${exp.op}'${positionSuffix(exp)}\n` +
    ` - ${subject} envelope does not intersect expression ${side} pattern.\n` +
    ` - ${side} pattern: ${JSON.stringify(pattern)}\n` +
    ` - ${label} envelope: ${JSON.stringify(envelope)}`
  );
}

function constrainWithPattern(value, constraint, exp) {
  if (!constraint) return value;
  const pattern = intersectPatterns(constraint, value.pattern);
  if (!pattern) throw envelopeError(exp, "Value", "input", constraint, "value", value.pattern);
  return withPattern(value, pattern);
}

function constrainOutput(staticOutputPattern, dynamicOutputPattern, exp, subject, label) {
  const pattern = intersectPatterns(staticOutputPattern, dynamicOutputPattern);
  if (!pattern && staticOutputPattern && dynamicOutputPattern) {
    throw envelopeError(exp, subject, "output", staticOutputPattern, label, dynamicOutputPattern);
  }
  return pattern;
}

function projectionPattern(staticOutputPattern, valuePattern, label, exp) {
  return constrainOutput(staticOutputPattern, edgeSubpattern(valuePattern, label), exp, "Projected value", "projected");
}

// Compiles once for each `key`. The function can be used before `compile` returns, as recursion needs.
function compileOnce(owner, slot, key, compile) {
  const cached = owner[slot];
  if (cached && Object.keys(key).every((name) => cached[name] === key[name])) {
    return cached.fn;
  }

  const compiled = {
    ...key,
    target: null,
    fn(value) {
      return compiled.target(value);
    }
  };
  owner[slot] = compiled;
  compiled.target = compile();
  return compiled.fn;
}

// Applies the functions one after the other, up to the first undefined result.
function sequence(parts) {
  return (value) => {
    for (let i = 0, len = parts.length; i < len; i++) {
      value = parts[i](value);
      if (value === undefined) return undefined;
    }
    return value;
  };
}

function firstDefined(parts) {
  return (value) => {
    if (value === undefined) return undefined;
    for (let i = 0, len = parts.length; i < len; i++) {
      const result = parts[i](value);
      if (result !== undefined) return result;
    }
    return undefined;
  };
}

function ifDefined(fn) {
  return (value) => value === undefined ? undefined : fn(value);
}

function unknownRef(name) {
  return () => {
    throw(`Unknown ref: '${name}'`);
  };
}

function compiledExp(findCode, exp, typePatternGraph) {
  return compileOnce(exp, "_compiledRun", { findCode, typePatternGraph, defs: run.defs }, () =>
    compileExp(findCode, exp, typePatternGraph));
}

function compileExp(findCode, exp, typePatternGraph) {
  const inputPattern = staticPattern(typePatternGraph, exp, 0);
  const staticOutputPattern = staticPattern(typePatternGraph, exp, 1);
  const constrain = ifDefined((value) => constrainWithPattern(value, inputPattern, exp));
  const compileParts = (parts) => parts.map((part) => compiledExp(findCode, part, typePatternGraph));

  switch (exp.op) {
    case "code":
      return (value) => {
        value = constrain(value);
        if (value === undefined) return undefined;
        return verify(findCode, exp.code, value) ? value : undefined;
      };
    case "identity":
      return (value) => value;
    case "filter":
      return constrain;
    case "ref": {
      const defn = run.defs.rels[exp.ref];
      if (defn != undefined) return ifDefined(compiledRel(findCode, defn, exp.ref));
      const intrinsic = builtin[exp.ref];
      return intrinsic ? sequence([constrain, intrinsic]) : unknownRef(exp.ref);
    }
    case "dot":
      return (value) => {
        if (!isProduct(value) || !Object.hasOwn(value.product, exp.dot)) return undefined;
        return withPattern(value.product[exp.dot], projectionPattern(staticOutputPattern, value.pattern, exp.dot, exp));
      };
    case "div":
      return (value) => {
        if (value === undefined || value.tag !== exp.div) return undefined;
        return withPattern(value.value, projectionPattern(staticOutputPattern, value.pattern, exp.div, exp));
      };
    case "comp":
      return sequence([constrain, ...compileParts(exp.comp)]);
    case "union":
      return firstDefined(compileParts(exp.union));
    case "product": {
      const labels = exp.product.map(({ label }) => label);
      const fieldFns = compileParts(childExps(exp));
      return (value) => {
        if (value === undefined) return undefined;
        const result = {};
        const patternEntries = [];
        for (let i = 0, len = labels.length; i < len; i++) {
          const r = fieldFns[i](value);
          if (r === undefined) return undefined;
          const label = labels[i];
          setOwnField(result, label, r);
          patternEntries.push([label, r.pattern]);
        }
        const dynamicOutputPattern = composePattern("closed-product", patternEntries);
        return Value.product(
          result,
          constrainOutput(staticOutputPattern, dynamicOutputPattern, exp, "Product value", "product")
        );
      };
    }
    case "vid":
      return ifDefined((value) =>
        Value.variant(exp.vid, value, composePattern("open-union", [[exp.vid, value.pattern]])));
    default:
      assert(false,`Unknown operation: '${exp.op}'`);
  }
}

function compiledRel(findCode, relDef, name = "<anonymous>") {
  return compileOnce(relDef, "_compiledRunRel", { findCode, defs: run.defs }, () => {
    const exp = relDef.def;
    const typePatternGraph = relDef.typePatternGraph || null;
    const inputPattern = staticPattern(typePatternGraph, exp, 0);
    const staticOutputPattern = staticPattern(typePatternGraph, exp, 1);
    const bodyFn = compiledExp(findCode, exp, typePatternGraph);

    return (value) => {
      if (value === undefined) return undefined;
      value = constrainWithPattern(value, inputPattern, exp);
      const result = bodyFn(value);
      if (result === undefined) return undefined;
      try {
        return constrainWithPattern(result, staticOutputPattern, exp);
      } catch (error) {
        error.message = `Type Error in output of '${name}'\n - ${error.message}`;
        throw error;
      }
    };
  });
}

function assertConvergedRel(rel, name) {
  const status = rel?.typeDerivation?.status || "unknown";
  if (status !== "converged") {
    throw new Error(`Cannot run '${name}' without envelopes: type derivation is ${status}`);
  }
}

function compiledConvergedExp(findCode, exp, typePatternGraph, options = {}) {
  const requireConverged = options.requireConverged === true;
  const key = { findCode, typePatternGraph, defs: run_converged.defs, requireConverged };
  return compileOnce(exp, "_compiledConvergedRun", key, () =>
    compileConvergedExp(findCode, exp, typePatternGraph, options));
}

function compileConvergedExp(findCode, exp, typePatternGraph, options) {
  const compileParts = (parts) =>
    parts.map((part) => compiledConvergedExp(findCode, part, typePatternGraph, options));

  switch (exp.op) {
    case "code":
    case "filter":
    case "identity":
      return (value) => value;
    case "ref": {
      const defn = run_converged.defs?.rels?.[exp.ref];
      if (defn == undefined) {
        const intrinsic = builtin[exp.ref];
        return intrinsic ? ifDefined(intrinsic) : unknownRef(exp.ref);
      }
      if (options.requireConverged === true) assertConvergedRel(defn, exp.ref);
      return ifDefined(compiledConvergedExp(findCode, defn.def, defn.typePatternGraph, options));
    }
    case "dot":
      return (value) => {
        if (value === undefined || !isProduct(value)) return undefined;
        return Object.hasOwn(value.product, exp.dot) ? value.product[exp.dot] : undefined;
      };
    case "div":
      return (value) => {
        if (value === undefined || !isVariant(value) || value.tag !== exp.div) return undefined;
        return value.value;
      };
    case "comp":
      return sequence(compileParts(exp.comp));
    case "union":
      return firstDefined(compileParts(exp.union));
    case "product": {
      const labels = exp.product.map(({ label }) => label);
      const fieldFns = compileParts(childExps(exp));
      return (value) => {
        if (value === undefined) return undefined;
        const result = {};
        for (let i = 0, len = labels.length; i < len; i++) {
          const r = fieldFns[i](value);
          if (r === undefined) return undefined;
          setOwnField(result, labels[i], r);
        }
        return Value.product(result);
      };
    }
    case "vid":
      return ifDefined((value) => Value.variant(exp.vid, value));
    default:
      assert(false,`Unknown operation: '${exp.op}'`);
  }
}

function verify(findCode, code, value) {
  "use strict";
  if (code == null) return false;
  code = findCode(code);
  switch (code.code) {
    case "product":
      if (!isProduct(value)) return false;
      else {
        const fields = Object.keys(value.product);
        if (fields.length !== Object.keys(code.product).length) return false;
        return fields.every((label) =>
          verify(findCode, code.product[label], value.product[label])
        );
      }
    case "union":
      if (!isProduct(value)) return false;
      else {
        const fields = Object.keys(value.product);
        if (fields.length !== 1) return false;
        return verify(findCode, code.union[fields[0]], value.product[fields[0]]);
      }
    default: 
      return codes[code.code](value);
  }
}

function run(findCode, exp, value, typePatternGraph) {
  return compiledExp(findCode, exp, typePatternGraph || null)(value);
}

function run_rel(findCode, relDef, value, name) {
  return compiledRel(findCode, relDef, name)(value);
}

function run_converged(findCode, exp, value, typePatternGraph, options = {}) {
  const graph = typePatternGraph || null;
  const result = compiledConvergedExp(findCode, exp, graph, options)(value);
  if (result === undefined) return undefined;
  return withPattern(result, staticPattern(graph, exp, 1));
}

run.builtin = builtin;
run_converged.builtin = builtin;
run_converged.defs = null;

const run_coverged = run_converged;

export default run;
export { run, run_rel, run_converged, run_coverged, assertConvergedRel, constrainWithPattern, intersectPatterns, projectionPattern, verify };
