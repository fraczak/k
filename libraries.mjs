// libraries.mjs
// Lookups in loaded libraries and the names selected from them by --use.

export function libraryRels(library) {
  return library.rels || library.defs?.rels || {};
}

export function libraryPatterns(library) {
  return library.patterns || library.defs?.patterns || library.sourceDefs?.patterns || {};
}

// Adds the canonical (@hash) patterns of all libraries; names already present win.
export function addCanonicalPatterns(patterns, libraries) {
  for (const library of libraries || []) {
    for (const [name, pattern] of Object.entries(libraryPatterns(library))) {
      if (name.startsWith("@") && !(name in patterns)) patterns[name] = pattern;
    }
  }
  return patterns;
}

export function libraryHash(aliases, name) {
  return aliases?.[name] || (name.startsWith("@") ? name : null);
}

// Splits "name", "lib:local" and lists of them; brackets mark a pattern, as in "list[]".
export function parseUseSpecs(specs) {
  return [...specs]
    .flatMap((spec) => spec.trim().split(/[\s,]+/))
    .filter(Boolean)
    .map((item) => {
      const [library, local] = item.includes(":") ? item.split(":", 2) : [item, item];
      return {
        library,
        local,
        libraryName: withoutBrackets(library),
        localName: withoutBrackets(local),
        isPattern: /\[.*\]$/.test(library) || /\[.*\]$/.test(local)
      };
    });
}

function withoutBrackets(name) {
  return name.replace(/\[.*\]$/, "").trim();
}
