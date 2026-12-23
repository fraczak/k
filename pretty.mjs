import { TypePatternGraph } from "./TypePatternGraph.mjs";

// const nameRE = /^[a-zA-Z0-9_][a-zA-Z0-9_?!]*$/;
const nameRE = /^[a-zA-Z0-9_+-][a-zA-Z0-9_?!+-]*$/;
function pLabel_(label) {
  return nameRE.test(label) ? ` ${label}` : `${JSON.stringify(label)}`;
}
function pLabel(label) {
  return nameRE.test(label) ? `${label}` : `${JSON.stringify(label)}`;
}

function prettyCode_labels (representatives, findCode, label_ref_map) {
  return Object.keys(label_ref_map)
    .sort()
    .map( (label) => {
      return `${prettyCode(representatives, findCode, {
        code: "ref",
        ref: label_ref_map[label],
      })}${pLabel_(label)}`;
    })
    .join(", ");
};

function prettyCode (representatives, findCode, codeExp) {
  switch (codeExp.code) {
    case "ref":
      const name = representatives[codeExp.ref] || codeExp.ref;
      if (name.startsWith(":")) {
        return prettyCode(representatives, findCode, findCode(name));
      } else {
        return name;
      }
    case "product":
      return `{${prettyCode_labels(representatives, findCode, codeExp.product)}}`;
    case "union":
      return `< ${prettyCode_labels(representatives, findCode, codeExp.union)} >`;
    default:
      return ":error";
  }
};

function prettyFilter ( filter ) {
  const fieldsStr = () => {
    const fields = Object.keys(filter.fields).map( (key) => 
      `${prettyFilter(filter.fields[key])}${pLabel_(key)}` 
    );
    if (filter.open) fields.push("...");
    return fields.join(", ");
  } 
  switch (filter.type) {
    
    case "pattern_apply": {
      const argsStr = (filter.args || []).map(prettyFilter).join(", ");
      const knot = filter.name ? `=${filter.name}` : "";
      return `${filter.pattern}[${argsStr}]${knot}`;
    }
    case "code":
      return `$${filter.code}`;
    case "name":
      return filter.name;
    case null:
      if (!filter.open || Object.keys(filter.fields).length !== 0) {
        throw new Error(`Unknown-kind filters must be exactly (...): ${JSON.stringify(filter)}`);
      }
      if (filter.name)
        return filter.name;
      return `(${fieldsStr()})${filter.name ? "=" + filter.name : ""}`;
    case "union":
      return `<${fieldsStr()}>${filter.name ? "=" + filter.name : ""}`;
    case "product":
      return `{${fieldsStr()}}${filter.name ? "=" + filter.name : ""}`;
  }
  throw new Error(`Unknown filter type ${filter.type} in ${JSON.stringify(filter)}`);
}

function prettyRel (exp) {
  "use strict";
  const pretty = (exp) => {
    switch (exp.op) {
      case "filter":
        if (exp.filter.type == 'code') return `$${exp.filter.code}`;
        return `?${prettyFilter(exp.filter)}`;
      case "union":
        return `<${exp.union.map(pretty).join(", ")}>`;
      case "ref":
        return exp.ref;
      case "identity":
        return "()";
      case "comp":
        return exp.comp.map(pretty).join(" ");
      case "dot":
        return `.${pLabel(exp.dot)}`;
      case "div":
        return `/${pLabel(exp.div)}`;
      case "vid":
        return `|${pLabel(exp.vid)}`;
      case "code":
        return `$${exp.code}`;
      case "product":
        return (function (labelled) {
          return `{${labelled.join(", ")}}`;
        })(
          exp.product.map(function ({ label, exp }) {
              return `${pretty(exp)}${pLabel_(label)}`;
          })
        );
    }
  };
  return pretty(exp);
};


// Copies the patterns reachable from patternIds into a graph of their own; inDegree counts
// the edges, and the uses as a root, of each pattern in it.
function isolatePatterns(typePatternGraph, patternIds) {
  const graph = new TypePatternGraph(typePatternGraph.registerCodeDef, typePatternGraph.findCode);
  const renamed = typePatternGraph.clone(patternIds, graph);
  const roots = patternIds.map((id) => graph.find(renamed[id]));
  const inDegree = graph.patterns.nodes.map(() => 0);
  roots.forEach((id) => inDegree[id]++);
  graph.edges.forEach((outEdges) =>
    Object.values(outEdges).forEach((destMap) =>
      Object.values(destMap).forEach((dst) => inDegree[dst]++)
    )
  );
  return { graph, renamed, roots, inDegree };
}

// The filter of a pattern; `child` makes the filter of an edge target.
function patternFilter(graph, patternId, child) {
  const pattern = graph.get_pattern(patternId);
  const edges = graph.edges[patternId] || {};
  const fields = () => Object.fromEntries(
    Object.keys(edges).sort().map((key) => [key, child(Object.values(edges[key])[0])])
  );
  switch (pattern.pattern) {
    case "type": {
      const kind = graph.findCode(pattern.type)?.code;
      return kind === "product" || kind === "union"
        ? { type: kind, fields: fields() }
        : { type: "code", code: pattern.type };
    }
    case "(...)":
      return { type: null, open: true, fields: fields() };
    case "{...}":
      return { type: "product", open: true, fields: fields() };
    case "<...>":
      return { type: "union", open: true, fields: fields() };
    case "{}":
      return { type: "product", fields: fields() };
    case "<>":
      return { type: "union", fields: fields() };
  }
}

// Patterns used more than once become variables, and so do the first maxParams "(...)" patterns.
function buildFilters(typePatternGraph, patternIds, maxParams) {
  const { graph, roots, inDegree } = isolatePatterns(typePatternGraph, patternIds);
  const filterVars = {};
  const canonicalParams = [];

  const buildFilter = (patternId) => {
    if (filterVars[patternId]) return { type: "name", name: filterVars[patternId] };
    const isParam =
      graph.get_pattern(patternId).pattern === "(...)" &&
      canonicalParams.length < maxParams;
    if (inDegree[patternId] <= 1 && !isParam) return patternFilter(graph, patternId, buildFilter);

    const name = `X${Object.keys(filterVars).length}`;
    filterVars[patternId] = name;
    if (isParam) canonicalParams.push(name);
    return { ...patternFilter(graph, patternId, buildFilter), name };
  };

  return { filters: roots.map(buildFilter), canonicalParams };
}

function patterns2filters(typePatternGraph, ...patternIds) {
  return buildFilters(typePatternGraph, patternIds, 0).filters;
}

function patternGraphToCanonical(
  typePatternGraph,
  rootId,
  expectedParamCount = null
) {
  const { filters: [filter], canonicalParams } =
    buildFilters(typePatternGraph, [rootId], expectedParamCount ?? Infinity);
  return { filter, canonicalParams };
}

export default {
  prettyCode,
  prettyRel,
  prettyFilter,
  patterns2filters,
  patternGraphToCanonical
};
export {
  isolatePatterns,
  patternFilter,
  prettyCode,
  prettyRel,
  prettyFilter,
  patterns2filters,
  patternGraphToCanonical
};
