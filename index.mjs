import { parse } from "./parser.mjs";
import { fromObject, isValue } from "./Value.mjs";
import { parseValue, printValue } from "./valueIO.mjs";
import { compileTypes } from "./compiler.mjs";
import {
  expandPatternsInRels,
  validatePatternDefinitions
} from "./named-patterns.mjs";
import {
  addCanonicalPatterns,
  libraryHash,
  libraryPatterns,
  libraryRels,
  parseUseSpecs
} from "./libraries.mjs";
import run from "./run.mjs";
import codes from "./codes.mjs";

function compile(script, options = {}) {
  run.defs = annotate(script, options);
  const mainRel = run.defs.rels.__main__;
  return (value) => {
    const result = run(codes.find, mainRel.def, value, mainRel.typePatternGraph);
    if (result === undefined) return;
    return result;
  };
}

compile.doc = "Transforms k-script (string) into a function";

function runScriptOnData(script, data, options = {}) {
  let parsedData;
  if (isValue(data)) {
    parsedData = data;
  } else if (typeof data === "string") {
    parsedData = parseValue(data);
  } else  {
    parsedData = fromObject(data);
  }
  return compile(script, options)(parsedData);
}
runScriptOnData.doc = "Run 'script' (string) on 'data': (script,data) -> data";


const IMPORT_KINDS = {
  rel: {
    title: (name) => `Relation '${name}'`,
    definitions: libraryRels,
    aliases: (lib) => lib.relAlias,
    defaultHash: (name) => name
  },
  pattern: {
    title: (name) => `Pattern '${name}[]'`,
    definitions: libraryPatterns,
    aliases: (lib) => lib.patternAlias,
    defaultHash: (name, pattern) => pattern._canonical || null
  }
};

function warnRedefined(kind, name, where = "") {
  console.warn(
    `WARNING: ${IMPORT_KINDS[kind].title(name)} declared by --use is redefined${where}; later definition wins.`
  );
}

function findImport(kind, { libraryName, localName }, libraries) {
  const { definitions, aliases, defaultHash } = IMPORT_KINDS[kind];
  let found = null;
  for (const lib of libraries) {
    const table = definitions(lib);
    const alias = libraryHash(aliases(lib), libraryName);
    const def = (alias && table[alias]) || table[libraryName];
    if (!def) continue;
    const hash = alias || defaultHash(libraryName, def);
    if (
      found &&
      ((found.hash && hash && found.hash !== hash) || (!found.hash && found.def !== def))
    ) {
      warnRedefined(kind, localName);
    }
    found = { hash, def };
  }
  return found;
}

function resolveUseImports(useSpecs, libraries) {
  const imports = { rel: new Map(), pattern: new Map() };
  for (const spec of libraries ? parseUseSpecs(useSpecs) : []) {
    const { libraryName, localName, isPattern } = spec;
    const kinds = isPattern || libraryName === "__main__" || localName === "__main__"
      ? ["pattern"]
      : ["rel", "pattern"];
    for (const kind of kinds) {
      const found = findImport(kind, spec, libraries);
      if (!found) continue;
      if (imports[kind].has(localName)) warnRedefined(kind, localName);
      imports[kind].set(localName, found);
      break;
    }
  }
  return { importedPatterns: imports.pattern, importedRels: imports.rel };
}

function annotate(script, options = {}) {
  const { defs, exp } = parse(script);

  const representatives = codes.register(defs.codes);
  const localPatterns = { ...(defs.patterns || {}) };
  const localRels = { ...(defs.rels || {}) };
  const { importedPatterns, importedRels } = resolveUseImports(
    options.useSpecs || options.use || [],
    options.libraries
  );

  // 1. Inject library @hash patterns; friendly names only come from --use or local definitions.
  defs.patterns = addCanonicalPatterns({}, options.libraries);

  // 2. Apply --use pattern aliases, then local pattern definitions (later wins with warning on collision).
  for (const [localName, { def }] of importedPatterns.entries()) {
    defs.patterns[localName] = def;
  }
  for (const [name, pat] of Object.entries(localPatterns)) {
    if (!name.startsWith("@") && importedPatterns.has(name)) {
      warnRedefined("pattern", name, " by local definition");
    }
    defs.patterns[name] = pat;
  }

  validatePatternDefinitions(defs.patterns, options);

  // 3. Inject library @hash relations, then --use relation aliases, then local relations.
  const rels = {};
  for (const lib of options.libraries || []) {
    for (const [name, rel] of Object.entries(libraryRels(lib))) {
      if (name.startsWith("@") && !(name in rels)) {
        rels[name] = { ...rel, _library: true };
      }
    }
  }

  const useRelHashes = {};
  for (const [localName, { hash, def }] of importedRels.entries()) {
    rels[localName] = { ...def, _library: true };
    if (hash) useRelHashes[localName] = hash;
  }
  for (const [name, rel] of Object.entries(localRels)) {
    if (!name.startsWith("@") && importedRels.has(name)) {
      warnRedefined("rel", name, " by local definition");
      delete useRelHashes[name];
    }
    rels[name] = rel;
  }
  rels.__main__ = { def: exp };

  expandPatternsInRels(rels, defs.patterns, options);

  const { relAlias, compileStats } = compileTypes(representatives, rels, {
    ...options,
    _useRelAlias: useRelHashes
  });
 
  return {rels, representatives, relAlias, compileStats, sourceDefs: defs};
}
annotate.doc = "Annotate all the script expressions with patterns";

export default { compile, run: runScriptOnData, parse, annotate, parseValue, printValue, fromObject };
export { compile, runScriptOnData as run, parse, annotate, parseValue, printValue, fromObject };
