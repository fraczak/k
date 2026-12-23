import hash from "./hash.mjs";
import { prettyRel, patterns2filters } from "./pretty.mjs";
import { mapChildExps } from "./expressions.mjs";

function logNormalized(label, value, hashValue) {
  if (process.env.K_DUMP_NORMALIZED) {
    if (hashValue) {
      console.log(`[k-normalize] ${label}: ${hashValue} = ${value}`);
    } else {
      console.log(`[k-normalize] ${label}: ${value}`);
    }
  }
}

export function simplifyRel(relDef,rels) {
  // remove filters and codes
  const prune = (rel) => {
    const newRel = mapChildExps(rel, prune);
    switch (rel.op) {
      case "comp":
        newRel.comp = newRel.comp.filter((exp) => exp.op != "identity");
        if (newRel.comp.length == 0) 
          newRel.op = "identity";
        break;
      case 'code':
      case 'filter':
        newRel.op = "identity";
        break;
      case 'ref':
        // console.log("ref", rel.ref, rels[rel.ref]);
        if (["filter","code","identity"].includes(rels[rel.ref]?.def.op)){
          newRel.op = "identity";
        };
        break;
      default:
        break;
    };
    return newRel;
  };

  const rel = relDef.def;
  const filters = patterns2filters(relDef.typePatternGraph, ...rel.patterns).map((filter, index) =>
    ({op: "filter", filter: filter, patterns: [rel.patterns[index], rel.patterns[index]]}));
  const newRel = prune(rel);
  let resultRel = {...newRel};
  if (newRel.op == "identity")
    return {...resultRel, ...filters[0], start: rel.start, end: rel.end};

  if (newRel.op == "comp") { 
    resultRel.comp = [ filters[0], ...newRel.comp, filters[1] ];
    return resultRel;
  }

  let oldOp = resultRel.op;
  delete resultRel[oldOp];
  return {...resultRel,
    op: "comp",
    comp: [filters[0], newRel, filters[1] ]
  };
};

function theID(alias, rel, scc, name) {
  const sccNames = new Set(scc);
  const auxNames = {[name]: "X0"};
  // rename and remove filters and codes
  const reNameX = (rel) => {
    const newRel = mapChildExps(rel, reNameX);
    if (rel.op === "ref") {
      const n = rel.ref;
      if (auxNames[n] != undefined) {
        newRel.ref = auxNames[n];
      } else if (sccNames.has(n)) {
        auxNames[n] = `X${Object.keys(auxNames).length}`;
        newRel.ref = auxNames[n];
      } else if (alias[n] != undefined) {
        newRel.ref = alias[n];
      }
    }
    return newRel;
  };

  const newRel = reNameX(rel);
  const resultRelStr = prettyRel(newRel);
  const newName = hash(resultRelStr);
  logNormalized(name, resultRelStr, newName);
  // console.log(` ${name} = ${resultRelStr}`);
  return newName;
};

export function assignCanonicalNames(scc, rels, relAlias) {
  const newAlias = scc.reduce( (newAlias,relName) => {
    const relDef = rels[relName];
    // Rehashing an imported recursive relation would create a wrapper around its canonical hash.
    if (
      relDef.def.op == "ref" &&
      relDef.def.ref.startsWith("@") &&
      rels[relDef.def.ref]?._library
    ) {
      rels[relName] = rels[relDef.def.ref];
      newAlias[relName] = relDef.def.ref;
      return newAlias;
    }
    if (relDef.def.op == "ref" && rels[relDef.def.ref] != undefined) {
      // inlining if direct alias to a non built-in relation
      // relDef.def = rels[relDef.def.ref]; // simplifyRel(rels[relDef.def.ref],rels);
      rels[relName] = rels[relDef.def.ref];
    }
    rels[relName].def = simplifyRel(rels[relName], rels);
    newAlias[relName] = theID(relAlias, rels[relName].def, scc, relName);
    return newAlias;
  }, {});
  const newNames = [...new Set(Object.values(newAlias))];
  // console.log(` --- SCC: {${scc.join(",")}} ---`);

  const sccCanonicalName = newNames.sort().join(":");
  for (let relName in newAlias) {
    if (newNames.length > 1)
      relAlias[relName] = hash(newAlias[relName]+":"+sccCanonicalName);
    else
      relAlias[relName] = newAlias[relName];
    // console.log(`  ${relName} -> ${relAlias[relName]}`);
  };  
}

export function exportRelation(rels, alias, name) {
  const queue = [name];
  const inQueue = { [name]: true };
  const result = {};
  const reName = (rel) => {
    const newRel = mapChildExps(rel, reName);
    if (rel.op === "ref" && alias[rel.ref] != undefined) { // not a built-in
      newRel.ref = alias[rel.ref];
      if (! inQueue[rel.ref]) {
        inQueue[rel.ref] = true;
        queue.push(rel.ref);
      }
    }
    return newRel;
  };
  while (queue.length > 0 ) {
    const name = queue.shift();
    const canonicalName = alias[name];
    result[canonicalName] = {...rels[name], def: reName(rels[name].def), name: name};
  }
  return result;
}
