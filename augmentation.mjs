import codes from "./codes.mjs";
import { getIntrinsic } from "./intrinsics.mjs";
import { childExps, lineRange, mapFields } from "./expressions.mjs";

const unitCode = codes.unitCode;

// A new open product or union node that has only the edge label -> target.
function addEdgeNode(graph, pattern, label, target) {
  return graph.addNewNode({ pattern, fields: [label] }, { [label]: [target] });
}

export function augment(rel, rootDef, rels, representatives) {
  const graph = rootDef.typePatternGraph;
  try {
    childExps(rel).forEach((exp) => augment(exp, rootDef, rels, representatives));
    switch (rel.op) {
      case "product":
        augmentProduct(rel, graph);
        break;
      case "union":
        augmentUnion(rel, graph);
        break;
      case "comp":
        augmentComp(rel, graph);
        break;
      case "code": {
        rel["code"] = representatives[rel.code] || rel.code;
        const type = graph.getTypeId(rel["code"]);
        rel.patterns = [type, type];
        break;
      }
      case "ref":
        augmentRef(rel, rootDef, rels);
        break;
      case "identity": {
        const node = graph.addNewNode();
        rel.patterns = [node, node];
        break;
      }
      case "dot":
      case "div": {
        const output = graph.addNewNode();
        const pattern = rel.op === "dot" ? '{...}' : '<...>';
        rel.patterns = [addEdgeNode(graph, pattern, rel[rel.op], output), output];
        break;
      }
      case "vid": {
        const input = graph.addNewNode();
        rel.patterns = [input, addEdgeNode(graph, '<...>', rel.vid, input)];
        break;
      }
      case "filter": {
        const node = filterToPattern(rel.filter, rootDef, representatives);
        rel.patterns = [node, node];
        break;
      }
      default:
        console.error("NOT EXPECTED OP for augmentation:", JSON.stringify(rel, null, 2));
        break;
    }
  } catch (e) {
    e.message = `Type Error in '${rel.op}' (${lineRange(rel)})\n - ${e.message}`;
    throw e;
  }   
}

function filterToPattern(filter, rootDef, representatives) {
  const context = rootDef.patternVars;
  const getFields = () => mapFields(filter.fields, (child) => [filterToPattern(child, rootDef, representatives)]);
  if (filter.name && ! (filter.name in context)) {
    context[filter.name] = rootDef.typePatternGraph.addNewNode();
  }
  let newPatternId = null;
  switch (filter.type) {
    case "name":
      newPatternId = context[filter.name];
      break;
    case "code":
      newPatternId = rootDef.typePatternGraph.getTypeId(representatives[filter.code] || filter.code);
      break;
    case "union":
    case "product": {
      const [open, close] = filter.type === "union" ? "<>" : "{}";
      newPatternId = rootDef.typePatternGraph.addNewNode(
        {pattern: filter.open ? `${open}...${close}` : open + close, fields: Object.keys(filter.fields || {})},
        getFields());
      break;
    }
    default:
      if (!filter.open || Object.keys(filter.fields || {}).length !== 0) {
        throw new Error("Unknown-kind filters must be exactly '(...)'. Use '{}'/'<>' for closed product/union or '{...}'/'<...>' for open product/union.");
      }
      newPatternId = rootDef.typePatternGraph.addNewNode({pattern: '(...)'});
  }
  if (filter.name) {
    rootDef.typePatternGraph.unify(`filter: ${filter.name}`, newPatternId, context[filter.name]);
  }
  return newPatternId;
}

function augmentProduct(rel, graph) {
  // product constructor %old_i { %exp0_i exp0 %exp0_o field0, ... %expk_i expk %expk_o fieldk } %old_o
  const input = graph.addNewNode();
  graph.unify("product:input", input, ...rel.product.map(({exp}) => exp.patterns[0]));
  const output = rel.product.length == 0
    ? graph.getTypeId(unitCode)
    : graph.addNewNode(
      {pattern: '{}', fields: rel.product.map(({label}) => label)},
      Object.fromEntries(rel.product.map(({label, exp}) => [label, [graph.find(exp.patterns[1])]]))
    );
  rel.patterns = [input, output];
}

function augmentUnion(rel, graph) {
  const input = graph.addNewNode();
  graph.unify("union:input", input, ...rel.union.map(exp => exp.patterns[0]));
  const output = graph.addNewNode();
  graph.unify("union:output", output, ...rel.union.map(exp => exp.patterns[1]));
  rel.patterns = [input, output];
}

function augmentComp(rel, graph) {
  // console.log(`AUGMENTING COMP: ${JSON.stringify(rel.comp)}`);
  if (rel.comp.length == 0) { 
    const node = graph.addNewNode();
    rel.patterns = [node, node];
  } else {
    for (let i = 0; i < rel.comp.length - 1; i++) {
      graph.unify("comp:chain", rel.comp[i].patterns[1], rel.comp[i+1].patterns[0]);
    }
    rel.patterns = [rel.comp[0].patterns[0], rel.comp.at(-1).patterns[1]];
  }
  // console.log(`AUGMENTED COMP: patterns=${JSON.stringify(rel.patterns.map(i => {
  //   const x = rootDef.typePatternGraph.find(i);
  //   return [x,rootDef.typePatternGraph.get_pattern(x)];
  // }))}`);
}

function augmentRef(rel,rootDef,rels) { 
  if (rel.ref in rels) {
    rel.patterns = [rootDef.typePatternGraph.addNewNode(), rootDef.typePatternGraph.addNewNode()];
    rootDef.varRefs.push( {
        varName: rel.ref, 
        inputPatternId: rel.patterns[0], 
        outputPatternId: rel.patterns[1],
        start: rel.start,
        end: rel.end
      });
    return;
  }
  const intrinsic = getIntrinsic(rel.ref);
  if (intrinsic) {
    if (intrinsic.type !== "identity") {
      throw new Error(`No type rule found for intrinsic '${rel.ref}'`);
    }
    const node = rootDef.typePatternGraph.addNewNode();
    rel.patterns = [node, node];
    return;
  }
  throw new Error(`No definition found for '${rel.ref}'`);  
}
