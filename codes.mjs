import hash from "./hash.mjs";

const theRepository = { codes: {  } };

const unitCode = function() {
  const unitCodeDef = encodeCodeToString("{}", { "{}": { code: "product", product: [] } });
  return hash(unitCodeDef);
}();

const UNDEFINED_CODE = Object.freeze({ code: "undefined" });

// Descriptors are JSON data. Copy once on entry, including source locations
// and children of shallow-frozen objects, so lookup can share the result.
function frozenCopy(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return Object.freeze(value.map(frozenCopy));
  return Object.freeze(Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, frozenCopy(child)])
  ));
}

theRepository.codes[unitCode] = frozenCopy({ code: "product", product: {} });

function encodeCodeToString(code, codes = theRepository.codes) {
  let i = 0;
  const Q = [[code,i]];
  const D = {[code]: i++};
  let result=[];
  while (Q.length > 0) {
    const [x,c] = Q.shift();
    const c_code = codes[x];
    const u_args =  Object.keys(c_code[c_code.code]).sort().map((k) => {
      const u_arg = c_code[c_code.code][k];
      if (D[u_arg] === undefined) {
        Q.push([u_arg,i]);
        D[u_arg] = i++;
      }
      return `C${D[u_arg]}${JSON.stringify(k)}`;
    });
    if (c_code.code == "union") {
      //result += `$${c}=<${u_args.join(",")}>;`;
      result.push(`$C${result.length}=<${u_args.join(",")}>;`);
    } else if (c_code.code == "product") {
      //result += `$${c}={${u_args.join(",")}};`;
      result.push(`$C${result.length}={${u_args.join(",")}};`);
    } else {
      throw new Error(`Unexpected code ${c_code.code}`);
    }
  }
  return result.join("");
};

function are_different(classes, representatives, name1, name2, codes) {
  if (name1 === name2) return false;
  const code1 = codes[name1];
  const code2 = codes[name2];
  if (code1.code !== code2.code) return true;
  switch (code1.code) {
    case "union":
    case "product":
      const [fields1, fields2] = [code1, code2].map((code) => {
        const arg = code[code.code];
        return Object.fromEntries(Object.entries(arg).map(([label, name]) => [label, representatives[name] ?? name]));
      });
      if (Object.keys(fields1).length !== Object.keys(fields2).length)
        return true;

      for (const field in fields1) {
        if (fields2[field] !== fields1[field]) return true;
      }
  }
  return false;
}

function minimize(codes) {
  const names = Object.keys(codes);
  if (names.length === 0) {
    return { classes: {}, representatives: {} };
  }
  const classes = {};
  const seed = names.includes(unitCode) ? unitCode : names[0];
  classes[seed] = names;
  const representatives = names.reduce((representatives, name) => {
    representatives[name] = seed;
    return representatives;
  }, {});
  let changed = true;
  while (changed) {
    changed = false;
    for (const name1 in classes) {
      const [eq_names, dif_names] = classes[name1].reduce(
        ([eq_names, dif_names], name2) => {
          // console.log(JSON.stringify({classes,codes,representatives,name1,name2},null,2));
          if (are_different(classes, representatives, name1, name2, codes)) {
            dif_names.push(name2);
          } else {
            eq_names.push(name2);
          }
          return [eq_names, dif_names];
        },
        [[], []]
      );
      classes[name1] = eq_names;

      if (dif_names.length > 0) {
        const new_rep = dif_names[0];
        changed = true;
        classes[new_rep] = dif_names;
        dif_names.forEach((name) => (representatives[name] = new_rep));
      }
    }
  }

  return { classes, representatives };
}

function resolveRefs(codes, repository) {
  const resolved = {};
  
  for (const name in codes) {
    const code = codes[name];
    if (code.code === "ref" && code.ref.startsWith("@")) {
      // This is an alias to a canonical type (by name or by hash)
      const refName = code.ref.substring(1); // Remove the @ prefix
      
      // Check if it's a reference to a user-defined type in the current codes
      if (codes[refName] !== undefined) {
        resolved[name] = refName;
      } 
      // Check if it's a reference to an existing canonical hash in the repository
      else if (repository[code.ref] !== undefined) {
        resolved[name] = code.ref;
      } 
      else {
        throw new Error(`Type alias references undefined type: ${code.ref}`);
      }
    } else {
      resolved[name] = name;
    }
  }
  
  return resolved;
}

function normalize(label_ref_map, representatives) {
  return Object.fromEntries(Object.entries(label_ref_map).map(([label, name]) => [label, representatives[name] || name]));
}

function normalizeAll(codes, representatives) {
  return Object.keys(codes).reduce(function (normalized, name) {
    if (name === representatives[name]) {
      const code = codes[name];
      switch (code.code) {
        case "union":
        case "product":
          normalized[name] = { ...code };
          normalized[name][code.code] = normalize(
            code[code.code],
            representatives
          );
          break;
        case "ref":
          // Ref codes should have been resolved in finalize, this shouldn't happen
          throw new Error(`Unresolved type alias: ${code.ref}`);
        default:
          throw new Error(`Unexpected code ${code.code}`);
      }
    }

    return normalized;
  }, {});
}

function finalize(codes, repository = theRepository.codes) {
  // First, resolve all @name references to their actual code definitions
  const refResolution = resolveRefs(codes, repository);
  const resolvedCodes = {};
  
  for (const name in codes) {
    const code = codes[name];
    if (code.code === "ref" && code.ref.startsWith("@")) {
      // This is an alias, use the resolved target's code
      const target = refResolution[name];
      
      // Check if target is a canonical hash (starts with @)
      if (target.startsWith("@")) {
        // Reference to existing canonical hash in repository
        resolvedCodes[name] = repository[target];
      } else {
        // Reference to a user-defined type in current codes
        resolvedCodes[name] = codes[target];
      }
    } else {
      resolvedCodes[name] = code;
    }
  }
  
  const representatives = minimize(resolvedCodes).representatives;
  
  // Also update representatives to account for aliases
  // If name was aliased to target, and target maps to rep, then name should map to rep
  for (const name in refResolution) {
    if (refResolution[name] !== name) {
      const target = refResolution[name];
      representatives[name] = representatives[target] || target;
    }
  }
  
  const normalizedCodes = normalizeAll(resolvedCodes, representatives);
  const globalNames = Object.keys(normalizedCodes).reduce((globalNames, name) => {
    const globalDef = encodeCodeToString(name, normalizedCodes);
    normalizedCodes[name].def = globalDef;
    globalNames[name] = hash(globalDef);
    return globalNames;
  }, {});
  const globalCodes = Object.keys(normalizedCodes).reduce((globalCodes, name) => {
    globalCodes[globalNames[name]] = normalizedCodes[name];
    return globalCodes;
  },{});
  // console.log("globalCodes",globalCodes);

  const extendedRepresentatives = Object.keys(representatives).reduce((result, name) => {
    result[name] = globalNames[representatives[name]] || name;
    return result;
  }, Object.values(globalNames).reduce((result, name) => ({[name]: name, ...result}),{}));
  // console.log("extendedRepresentatives",extendedRepresentatives);

  const normalizedGlobalCodes = normalizeAll(globalCodes, extendedRepresentatives);
  // console.log("normalizedGlobalCodes",normalizedGlobalCodes);

  return {
    codes: normalizedGlobalCodes,
    representatives: extendedRepresentatives
  };
}

function finalizeIncremental(newCodes, repository) {
  const refResolution = resolveRefs(newCodes, repository);
  const resolvedCodes = {};

  for (const name in newCodes) {
    const code = newCodes[name];
    if (code.code === "ref" && code.ref.startsWith("@")) {
      const target = refResolution[name];
      if (target.startsWith("@")) {
        resolvedCodes[name] = repository[target];
      } else {
        resolvedCodes[name] = newCodes[target];
      }
    } else {
      resolvedCodes[name] = code;
    }
  }

  const reachableCodes = {};
  const queue = Object.keys(resolvedCodes);
  while (queue.length > 0) {
    const name = queue.shift();
    if (reachableCodes[name]) continue;

    const code = resolvedCodes[name] || repository[name];
    if (code == null) {
      throw new Error(`Type references undefined type: ${name}`);
    }
    reachableCodes[name] = code;

    for (const dest of Object.values(code[code.code] || {})) {
      if (!reachableCodes[dest]) queue.push(dest);
    }
  }

  return finalize(reachableCodes, repository);
}

function registerIn(repository, newCodes) {
  const { codes, representatives } = finalizeIncremental(newCodes, repository);
  const reps = Object.values(representatives).reduce((reps,rep) => 
    ({...reps, [rep]:rep})
  , {});
  for (const rep in reps) {
    if (codes[rep] !== undefined) {
      repository[rep] = frozenCopy(codes[rep]);
    }
  };
  return representatives;
}

function findIn(repository, codeName) {
  return Object.hasOwn(repository, codeName) ? repository[codeName] : UNDEFINED_CODE;
}

function register(newCodes) {
  return registerIn(theRepository.codes, newCodes);
}

function find(codeName) {
  return findIn(theRepository.codes, codeName);
}

function load(dump) {
  const repository = Object.fromEntries(
    Object.entries(dump).map(([name, code]) => [name, frozenCopy(code)])
  );
  theRepository.codes = repository;
  // Hydrated graphs can outlive the next load. Keep both operations on
  // their own table, including recursive lookups during registration.
  return {
    register: newCodes => registerIn(repository, newCodes),
    find: codeName => findIn(repository, codeName)
  };
}

function dump() {
  return JSON.parse(JSON.stringify(theRepository.codes));
}

export default { minimize, normalize, normalizeAll, encodeCodeToString, finalize, unitCode, register, find, load, dump };
export { minimize, normalize, normalizeAll, encodeCodeToString, finalize, unitCode, register, find, load, dump };
