import hash from "./hash.mjs";
import { childExps, lineRange } from "./expressions.mjs";

const unitCode = hash('$C0={};'); 

const identity = {op: "identity"}

function is_identity_rel(rel) {
  return rel.op === "identity";
}

function is_constant_rel(rel) {
  return rel.op === "product" && childExps(rel).every(is_constant_rel);
}

function is_empty_rel(rel) {
  return rel.op === "union" && rel.union.length === 0;
}

function is_full_rel(rel) {
  return rel.op === "identity" ||
    ((rel.op === "comp" || rel.op === "product") && childExps(rel).every(is_full_rel));
}

function comp_first(e1, e2) {
  if (is_identity_rel(e1)) return e2;
  if (is_identity_rel(e2)) return e1;
  if (is_empty_rel(e1)) return e1;
  // if (is_empty_rel(e2)) return e2;
  return {
    op: "comp",
    comp: [e1, e2].flatMap((e) => (e.op === "comp" ? e.comp : [e])),
  };
}

function comp(e1, e2) {
  const result = comp_first(e1, e2);
  if (result.op !== "comp") return result;
  result.comp = result.comp.reduceRight(
    (c, e) => (c[0] && is_constant_rel(c[0]) && is_full_rel(e) ? c : [e, ...c]),
    []
  );
  return result;
}


function union(rels) {
  const list = [];
  label: for (const rel of rels) {
    const new_rels = rel.op === "union" ? rel.union : [rel];
    for (const new_rel of new_rels) {
      list.push(new_rel);
      // if (is_full_rel(new_rel)) break label;
    }
  }
  if (list.length === 1) return list[0];
  return {
    op: "union",
    union: list,
  };
}

class SymbolTable {
  constructor() {
    this.rels = {}; // name -> {def: rel_exp}
    this.patterns = {}; // name -> {params: string[], filter: filter_ast}
    this.codes = {
      [unitCode]: {
        code: "product",
        product: {},
      },
    };
  }

  as_ref(codeExp) {
    if (codeExp.code === "ref") return codeExp.ref;
    const newName = `:${Object.keys(this.codes).length}`;
    this.codes[newName] = codeExp;
    return newName;
  }

  add_rel(name, rel) {
    if (this.rels[name] != undefined) {
      console.error(
        `SymbolTable: rel '${name}' is redefined (${lineRange(rel)})`
      );
    }

    this.rels[name] = {def: rel};
  }

  add_pattern(name, params, filter) {
    if (this.patterns[name] != undefined) {
      console.error(
        `SymbolTable: pattern '${name}' is redefined (${lineRange(filter)})`
      );
    }

    this.patterns[name] = { params, filter };
  }

  add_code(name, code) {
    this.codes[name] = code;
  }
}

export default { SymbolTable, comp, union, identity };
export { SymbolTable, comp, union, identity };

