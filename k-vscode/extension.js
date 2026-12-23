const vscode = require("vscode");

const NAME_START = /[a-zA-Z0-9_+\-]/;
const NAME_PART = /[a-zA-Z0-9_?!+\-]/;
const OPEN_TO_CLOSE = new Map([
  ["{", "}"],
  ["<", ">"],
  ["(", ")"],
  ["[", "]"]
]);
const CLOSERS = new Set(OPEN_TO_CLOSE.values());

function lex(text) {
  const tokens = [];
  let index = 0;

  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1];

    if (/\s/.test(char)) {
      index++;
      continue;
    }

    if (char === "/" && next === "*") {
      const end = text.indexOf("*/", index + 2);
      index = end === -1 ? text.length : end + 2;
      continue;
    }

    if (
      (char === "/" && next === "/") ||
      (char === "-" && next === "-") ||
      (char === "\\" && next === "\\") ||
      char === "#" ||
      char === "%"
    ) {
      const end = text.indexOf("\n", index + 1);
      index = end === -1 ? text.length : end + 1;
      continue;
    }

    const start = index++;
    if (char === "\"" || char === "'") {
      while (index < text.length) {
        const current = text[index++];
        if (current === "\\") {
          index++;
        } else if (current === char) {
          break;
        }
      }
    } else if (text.startsWith("...", start)) {
      index += 2;
    } else if (NAME_START.test(char)) {
      while (index < text.length && NAME_PART.test(text[index])) index++;
    }
    tokens.push({ value: text.slice(start, index), start, end: index });
  }

  return tokens;
}

function isName(token) {
  return token != null && NAME_START.test(token.value[0]);
}

function isString(token) {
  return (
    token != null &&
    (token.value[0] === "\"" || token.value[0] === "'")
  );
}

function isLabelToken(token) {
  return isName(token) || isString(token);
}

/**
 * The name at `index`, with its `@` if it has one, and the index after it.
 * Null if there is no name before `end`.
 */
function readName(tokens, index, end = tokens.length) {
  const token = tokens[index];
  if (isName(token)) return { name: token.value, end: index + 1 };
  if (token?.value === "@" && index + 1 < end && isName(tokens[index + 1])) {
    return { name: "@" + tokens[index + 1].value, end: index + 2 };
  }
  return null;
}

/** Index of the first `target` outside brackets; -1 without one or if the brackets before it do not match. */
function findAtTopLevel(tokens, startIndex, target) {
  const stack = [];

  for (let index = startIndex; index < tokens.length; index++) {
    const value = tokens[index].value;
    if (value === target && stack.length === 0) return index;
    const closer = OPEN_TO_CLOSE.get(value);
    if (closer) {
      stack.push(closer);
    } else if (CLOSERS.has(value) && value !== stack.pop()) {
      return -1;
    }
  }

  return -1;
}

function findMatching(tokens, startIndex) {
  return findAtTopLevel(tokens, startIndex + 1, OPEN_TO_CLOSE.get(tokens[startIndex].value));
}

/** Index after the bracket that closes the one at `startIndex`, or -1. */
function parseBracketsEnd(tokens, startIndex) {
  const matching = findMatching(tokens, startIndex);
  return matching === -1 ? -1 : matching + 1;
}

/** End of what is inside the bracket at `startIndex`, at most `end`. */
function findInnerEnd(tokens, startIndex, end) {
  const close = findMatching(tokens, startIndex);
  return close !== -1 && close < end ? close : end;
}

function splitTopLevelCommas(tokens, startIndex, endIndex) {
  const segments = [];
  const stack = [];
  let segStart = startIndex;

  for (let index = startIndex; index < endIndex; index++) {
    const value = tokens[index].value;
    const closer = OPEN_TO_CLOSE.get(value);
    if (closer) {
      stack.push(closer);
    } else if (CLOSERS.has(value)) {
      if (value === stack.at(-1)) stack.pop();
    } else if (value === "," && stack.length === 0) {
      if (segStart < index) {
        segments.push({ start: segStart, end: index });
      }
      segStart = index + 1;
    }
  }

  if (segStart < endIndex) {
    segments.push({ start: segStart, end: endIndex });
  }

  return segments;
}

/** A segment without its label: `label: x` and `x label` both give `x`. */
function withoutLabel(tokens, segment) {
  const { start, end } = segment;
  if (end - start < 2) return segment;
  if (isLabelToken(tokens[start]) && tokens[start + 1].value === ":") return { start: start + 2, end };
  return isLabelToken(tokens[end - 1]) ? { start, end: end - 1 } : segment;
}

function splitFields(tokens, startIndex, endIndex) {
  return splitTopLevelCommas(tokens, startIndex, endIndex).map((segment) => withoutLabel(tokens, segment));
}

function parseCodeEnd(tokens, startIndex) {
  const symbol = readName(tokens, startIndex);
  if (symbol) return symbol.end;
  const value = tokens[startIndex]?.value;
  return value === "{" || value === "<" ? parseBracketsEnd(tokens, startIndex) : -1;
}

function parseFilterEnd(tokens, startIndex) {
  const token = tokens[startIndex];
  if (!token) return -1;

  let endIndex;
  if (token.value === "$") {
    endIndex = parseCodeEnd(tokens, startIndex + 1);
  } else if (
    token.value === "(" ||
    token.value === "{" ||
    token.value === "<"
  ) {
    endIndex = parseBracketsEnd(tokens, startIndex);
  } else {
    const symbol = readName(tokens, startIndex);
    if (!symbol) return -1;
    endIndex = symbol.end;
    if (tokens[endIndex]?.value === "[") {
      const argumentsEnd = parseBracketsEnd(tokens, endIndex);
      endIndex = argumentsEnd === -1 ? endIndex + 1 : argumentsEnd;
    }
  }

  if (
    endIndex !== -1 &&
    tokens[endIndex]?.value === "=" &&
    isName(tokens[endIndex + 1])
  ) {
    endIndex += 2;
  }

  return endIndex;
}

/** Records a definition whose name goes from token `first` to `last`; `statement` has the range of all of it. */
function addDefinition(ctx, { kind, name, scopeId, first, last = first, statement, canonicalTarget }) {
  const def = {
    kind,
    name,
    scopeId,
    start: first.start,
    end: last.end,
    statementStart: statement.start,
    statementEnd: statement.end,
    isDefinition: true,
    ...(canonicalTarget ? { canonicalTarget } : {})
  };
  ctx.definitions.push(def);
  ctx.occurrences.push(def);
}

function addReference(ctx, { kind, name, scopeId = "global", first, last = first, aliasName }) {
  ctx.occurrences.push({
    kind,
    name,
    scopeId,
    start: first.start,
    end: last.end,
    isDefinition: false,
    ...(aliasName ? { aliasName } : {})
  });
}

function walkLegacyCode(tokens, start, end, ctx) {
  if (start >= end) return;
  const first = tokens[start];

  const symbol = readName(tokens, start, end);
  if (symbol) {
    addReference(ctx, { kind: "type", name: symbol.name, first, last: tokens[symbol.end - 1] });
  } else if (first.value === "{" || first.value === "<") {
    for (const field of splitFields(tokens, start + 1, findInnerEnd(tokens, start, end))) {
      walkLegacyCode(tokens, field.start, field.end, ctx);
    }
  }
}

function walkFilter(tokens, start, end, scopeId, ctx, aliasForName = null) {
  if (start >= end) return;
  const first = tokens[start];

  let filterEnd = end;
  if (
    end - start >= 3 &&
    tokens[end - 2].value === "=" &&
    isName(tokens[end - 1])
  ) {
    const knot = tokens[end - 1];
    addDefinition(ctx, {
      kind: "variable",
      name: knot.value,
      scopeId,
      first: knot,
      statement: { start: first.start, end: knot.end }
    });
    filterEnd = end - 2;
  }

  if (first.value === "$") {
    walkLegacyCode(tokens, start + 1, filterEnd, ctx);
    return;
  }

  if (first.value === "(") {
    const innerEnd = findInnerEnd(tokens, start, filterEnd);
    if (!(innerEnd === start + 2 && tokens[start + 1].value === "...")) {
      walkFilter(tokens, start + 1, innerEnd, scopeId, ctx);
    }
    return;
  }

  if (first.value === "<" || first.value === "{") {
    for (const segment of splitTopLevelCommas(tokens, start + 1, findInnerEnd(tokens, start, filterEnd))) {
      if (tokens[segment.start].value === "...") continue;
      const field = withoutLabel(tokens, segment);
      walkFilter(tokens, field.start, field.end, scopeId, ctx);
    }
    return;
  }

  const symbol = readName(tokens, start, filterEnd);
  if (!symbol) return;
  const { name, end: nameEnd } = symbol;
  const isCanonical = name.startsWith("@");
  const hasArguments = tokens[nameEnd]?.value === "[";
  if (!isCanonical && !hasArguments) {
    addReference(ctx, { kind: "variable", name, scopeId, first });
    return;
  }

  addReference(ctx, {
    kind: "pattern",
    name,
    first,
    last: tokens[nameEnd - 1],
    aliasName: isCanonical && hasArguments ? aliasForName : null
  });
  if (hasArguments) {
    for (const arg of splitTopLevelCommas(tokens, nameEnd + 1, findInnerEnd(tokens, nameEnd, filterEnd))) {
      walkFilter(tokens, arg.start, arg.end, scopeId, ctx);
    }
  }
}

function walkComp(tokens, start, end, scopeId, ctx, aliasForName = null) {
  let index = start;
  while (index < end) {
    const tok = tokens[index];
    let next = index + 1;

    if (tok.value === "?") {
      const filterEnd = parseFilterEnd(tokens, index + 1);
      if (filterEnd !== -1 && filterEnd <= end) {
        walkFilter(tokens, index + 1, filterEnd, scopeId, ctx);
        next = filterEnd;
      }
    } else if (tok.value === "$") {
      const codeEnd = parseCodeEnd(tokens, index + 1);
      if (codeEnd !== -1 && codeEnd <= end) {
        walkLegacyCode(tokens, index + 1, codeEnd, ctx);
        next = codeEnd;
      }
    } else if (
      tok.value === "." ||
      tok.value === "/" ||
      tok.value === "|" ||
      tok.value === "\\"
    ) {
      if (next < end && isLabelToken(tokens[next])) next++;
    } else if (tok.value === "(" || tok.value === "<" || tok.value === "{") {
      const close = findMatching(tokens, index);
      if (close !== -1 && close < end) {
        const split = tok.value === "{" ? splitFields : splitTopLevelCommas;
        for (const part of split(tokens, index + 1, close)) {
          walkComp(tokens, part.start, part.end, scopeId, ctx);
        }
        next = close + 1;
      }
    } else {
      const symbol = readName(tokens, index, end);
      if (symbol) {
        addReference(ctx, {
          kind: "relation",
          name: symbol.name,
          first: tok,
          last: tokens[symbol.end - 1],
          aliasName: tok.value === "@" ? aliasForName : null
        });
        next = symbol.end;
      }
    }

    index = next;
  }
}

function finalizeScopeVariables(scopeId, ctx) {
  const scopeDefs = new Set(
    ctx.definitions
      .filter((d) => d.kind === "variable" && d.scopeId === scopeId)
      .map((d) => d.name)
  );
  const typeDefs = new Set(
    ctx.definitions
      .filter((d) => d.kind === "type")
      .map((d) => d.name)
  );

  for (const occ of ctx.occurrences) {
    if (occ.kind !== "variable" || occ.scopeId !== scopeId) continue;
    if (scopeDefs.has(occ.name)) continue;

    if (typeDefs.has(occ.name)) {
      occ.kind = "type";
      occ.scopeId = "global";
      continue;
    }

    occ.isDefinition = true;
    const implicitDef = {
      ...occ,
      statementStart: occ.start,
      statementEnd: occ.end
    };
    ctx.definitions.push(implicitDef);
    scopeDefs.add(occ.name);
  }
}

/** The definition of a type, pattern or relation at `index`, or null. */
function readDefinition(tokens, index) {
  const isType = tokens[index]?.value === "$" && isName(tokens[index + 1]);
  const nameStart = isType ? index + 1 : index;
  const symbol = readName(tokens, nameStart);
  if (!symbol) return null;

  let kind = isType ? "type" : "relation";
  let equalsIndex = symbol.end;
  if (!isType && tokens[symbol.end]?.value === "[") {
    kind = "pattern";
    equalsIndex = parseBracketsEnd(tokens, symbol.end);
  }
  if (tokens[equalsIndex]?.value !== "=") return null;

  const bodyStart = equalsIndex + 1;
  const endIndex = findAtTopLevel(tokens, bodyStart, ";");
  if (endIndex === -1) return null;
  return {
    kind,
    name: symbol.name,
    nameStart,
    nameEnd: symbol.end,
    equalsIndex,
    bodyStart,
    endIndex,
    statement: { start: tokens[index].start, end: tokens[endIndex].end }
  };
}

/** The canonical name that a pattern or relation definition only gives an alias to, if it is one. */
function findCanonicalTarget(tokens, { kind, bodyStart, endIndex }) {
  const target = readName(tokens, bodyStart);
  if (kind === "type" || !target?.name.startsWith("@")) return null;

  let targetEnd = target.end;
  if (kind === "pattern") {
    targetEnd = tokens[target.end].value === "[" ? parseBracketsEnd(tokens, target.end) : -1;
  }
  return targetEnd === endIndex ? target.name : null;
}

function analyzeDocument(text) {
  const tokens = lex(text);
  const ctx = {
    definitions: [],
    occurrences: []
  };

  let index = tokens[0]?.value === "~" ? 1 : 0;
  let defCounter = 0;

  let definition;
  while ((definition = readDefinition(tokens, index)) !== null) {
    const { kind, name, nameStart, nameEnd, equalsIndex, bodyStart, endIndex, statement } = definition;
    const canonicalTarget = findCanonicalTarget(tokens, definition);
    const scopeId = `def:${defCounter++}`;
    addDefinition(ctx, {
      kind,
      name,
      scopeId: "global",
      first: tokens[nameStart],
      last: tokens[nameEnd - 1],
      statement,
      canonicalTarget
    });

    if (kind === "type") {
      walkLegacyCode(tokens, bodyStart, endIndex, ctx);
    } else {
      // Parameters of a pattern stand between its name and the equals sign
      for (const param of tokens.slice(nameEnd, equalsIndex).filter(isName)) {
        addDefinition(ctx, { kind: "variable", name: param.value, scopeId, first: param, statement: param });
      }
      const walk = kind === "pattern" ? walkFilter : walkComp;
      walk(tokens, bodyStart, endIndex, scopeId, ctx, canonicalTarget ? name : null);
      finalizeScopeVariables(scopeId, ctx);
    }

    index = endIndex + 1;
  }

  if (index < tokens.length) {
    const mainScope = "main";
    walkComp(tokens, index, tokens.length, mainScope, ctx);
    finalizeScopeVariables(mainScope, ctx);
  }

  ctx.occurrences.sort((a, b) => a.start - b.start || a.end - b.end);
  return ctx;
}

function findOccurrenceAtOffset({ occurrences }, offset) {
  return occurrences.find((occ) => occ.start <= offset && offset < occ.end) ??
    occurrences.find((occ) => occ.start <= offset && offset <= occ.end) ??
    null;
}

function isSameSymbol(a, b) {
  return a.kind === b.kind && a.name === b.name && a.scopeId === b.scopeId;
}

function findDefinitionsForOccurrence(analysis, occ) {
  if (!occ) return [];
  return analysis.definitions.filter((def) => isSameSymbol(def, occ));
}

function findDefinitionsForOffset(text, offset) {
  const analysis = analyzeDocument(text);
  const occ = findOccurrenceAtOffset(analysis, offset);
  return findDefinitionsForOccurrence(analysis, occ);
}

function findReferencesForOccurrence(
  analysis,
  occ,
  { includeDeclaration = true } = {}
) {
  if (!occ) return [];
  return analysis.occurrences.filter(
    (item) => isSameSymbol(item, occ) && (includeDeclaration || !item.isDefinition)
  );
}

function findReferencesForOffset(
  text,
  offset,
  { includeDeclaration = true } = {}
) {
  const analysis = analyzeDocument(text);
  const occ = findOccurrenceAtOffset(analysis, offset);
  return findReferencesForOccurrence(analysis, occ, { includeDeclaration });
}

/** The analysis of the active document and the occurrence in it, or null. */
function analyzeActive(documents, activeUri, offset) {
  const text = documents.get(activeUri);
  if (typeof text !== "string") return null;
  const analysis = analyzeDocument(text);
  const occ = findOccurrenceAtOffset(analysis, offset);
  return occ && { analysis, occ };
}

function analyzeWorkspace(documents, activeUri, activeAnalysis) {
  const analyses = new Map([[activeUri, activeAnalysis]]);
  for (const [uri, text] of documents.entries()) {
    if (!analyses.has(uri)) {
      analyses.set(uri, analyzeDocument(text));
    }
  }
  const definitions = [...analyses.values()].flatMap((analysis) => analysis.definitions);
  return { analyses, definitions };
}

/** Names that definitions of `kind` give to one of the canonical names in `targetHashes`. */
function findAliases(definitions, kind, targetHashes) {
  return new Set(definitions
    .filter((def) => def.kind === kind && targetHashes.has(def.canonicalTarget))
    .map((def) => def.name));
}

function findWorkspaceDefinitions(documents, activeUri, offset) {
  const active = analyzeActive(documents, activeUri, offset);
  if (!active) return [];
  const { analysis: activeAnalysis, occ } = active;

  const sameFileDefs = findDefinitionsForOccurrence(activeAnalysis, occ);

  let targetHash = null;
  if (occ.name.startsWith("@")) {
    targetHash = occ.name;
  } else if (occ.isDefinition) {
    targetHash = sameFileDefs.find((def) => def.canonicalTarget)?.canonicalTarget;
  }

  if (targetHash) {
    const { analyses, definitions } = analyzeWorkspace(documents, activeUri, activeAnalysis);
    const candidateNames = findAliases(definitions, occ.kind, new Set([targetHash])).add(occ.aliasName);

    const externalDefs = [];
    for (const [uri, analysis] of analyses.entries()) {
      if (uri === activeUri) continue;
      for (const def of analysis.definitions) {
        if (def.kind !== occ.kind) continue;
        if (def.name === targetHash || (!def.canonicalTarget && candidateNames.has(def.name))) {
          externalDefs.push({ uri, ...def });
        }
      }
    }
    if (externalDefs.length > 0) return externalDefs;
  }

  return sameFileDefs.map((def) => ({ uri: activeUri, ...def }));
}

function findWorkspaceReferences(
  documents,
  activeUri,
  offset,
  { includeDeclaration = true } = {}
) {
  const active = analyzeActive(documents, activeUri, offset);
  if (!active) return [];
  const { analysis: activeAnalysis, occ } = active;

  const localRefs = findReferencesForOccurrence(activeAnalysis, occ, {
    includeDeclaration
  }).map((ref) => ({ uri: activeUri, ...ref }));

  if (occ.scopeId !== "global") {
    return localRefs;
  }

  const { analyses, definitions } = analyzeWorkspace(documents, activeUri, activeAnalysis);

  let targetHashes;
  if (occ.name.startsWith("@")) {
    targetHashes = new Set([occ.name]);
  } else {
    const hashesOf = (defs) => new Set(defs.map((def) => def.canonicalTarget).filter(Boolean));
    const activeDefs = findDefinitionsForOccurrence(activeAnalysis, occ);
    targetHashes = hashesOf(activeDefs);
    if (targetHashes.size === 0 && activeDefs.length > 0) {
      targetHashes = hashesOf(definitions.filter((def) => def.kind === occ.kind && def.name === occ.name));
    }
  }

  if (targetHashes.size === 0) {
    return localRefs;
  }

  const candidateNames = findAliases(definitions, occ.kind, targetHashes);

  const results = [];
  const seen = new Set();
  const pushUnique = (uri, item) => {
    if (!includeDeclaration && item.isDefinition) return;
    const key = `${uri}:${item.start}:${item.end}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ uri, ...item });
  };

  for (const ref of localRefs) {
    pushUnique(ref.uri, ref);
  }

  for (const [uri, analysis] of analyses.entries()) {
    const names = findAliases(analysis.definitions, occ.kind, targetHashes);
    for (const def of analysis.definitions) {
      if (def.kind === occ.kind && !def.canonicalTarget && candidateNames.has(def.name)) names.add(def.name);
    }

    for (const item of analysis.occurrences) {
      if (item.kind !== occ.kind || item.scopeId !== "global") continue;
      if (targetHashes.has(item.name) || names.has(item.name)) pushUnique(uri, item);
    }
  }

  return results;
}

function collectBackgroundRanges(text) {
  const tokens = lex(text);
  const type = [];
  const filter = [];

  let index = tokens[0]?.value === "~" ? 1 : 0;
  let definition;
  while ((definition = readDefinition(tokens, index)) !== null) {
    if (definition.kind === "relation") {
      if (tokens[index].value === "@") break;
    } else {
      type.push(definition.statement);
    }
    index = definition.endIndex + 1;
  }

  for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex++) {
    if (tokens[tokenIndex].value === "?") {
      const endIndex = parseFilterEnd(tokens, tokenIndex + 1);
      if (endIndex !== -1) {
        filter.push({
          start: tokens[tokenIndex].start,
          end: tokens[endIndex - 1].end
        });
      }
      continue;
    }

    if (tokens[tokenIndex].value !== "$") continue;

    const isDefinition =
      isName(tokens[tokenIndex + 1]) &&
      tokens[tokenIndex + 2]?.value === "=";
    if (isDefinition) continue;

    const endIndex = parseCodeEnd(tokens, tokenIndex + 1);
    if (endIndex !== -1) {
      type.push({
        start: tokens[tokenIndex].start,
        end: tokens[endIndex - 1].end
      });
    }
  }

  return { type, filter };
}

function toRange(document, { start, end }) {
  return new vscode.Range(document.positionAt(start), document.positionAt(end));
}

async function loadWorkspaceKDocuments(activeDocument) {
  const documents = new Map();
  const docByUri = new Map();
  const addDocument = (doc) => {
    const key = doc.uri.toString();
    documents.set(key, doc.getText());
    docByUri.set(key, doc);
  };
  addDocument(activeDocument);

  for (const openDoc of vscode.workspace.textDocuments || []) {
    if (openDoc.languageId === "k" || openDoc.uri.fsPath?.endsWith(".k")) addDocument(openDoc);
  }

  if (typeof vscode.workspace.findFiles === "function") {
    const uris = await vscode.workspace.findFiles(
      "**/*.k",
      "**/node_modules/**"
    );
    for (const uri of uris) {
      if (documents.has(uri.toString())) continue;
      try {
        addDocument(await vscode.workspace.openTextDocument(uri));
      } catch (_) {
        // Ignore unreadable files
      }
    }
  }

  return { documents, docByUri, activeKey: activeDocument.uri.toString() };
}

function toLocation(doc, item) {
  return new vscode.Location(doc.uri, toRange(doc, item));
}

/** Locations of what `find` returns for the K documents of the workspace and the key of `document`. */
async function findInWorkspace(document, find) {
  const { documents, docByUri, activeKey } = await loadWorkspaceKDocuments(document);
  return find(documents, activeKey).map((item) => toLocation(docByUri.get(item.uri), item));
}

// Name in vscode.SymbolKind and its number, by kind of definition
const SYMBOL_KINDS = {
  pattern: ["Interface", 10],
  type: ["TypeParameter", 25],
  relation: ["Function", 11]
};

function toSymbol(document, { kind, name, canonicalTarget, start, end, statementStart, statementEnd }) {
  const [kindName, kindNumber] = SYMBOL_KINDS[kind];
  return new vscode.DocumentSymbol(
    kind === "pattern" ? `${name}[]` : name,
    canonicalTarget || "",
    vscode.SymbolKind?.[kindName] ?? kindNumber,
    toRange(document, { start: statementStart, end: statementEnd }),
    toRange(document, { start, end })
  );
}

function activate(context) {
  const filterDecoration = vscode.window.createTextEditorDecorationType({
    backgroundColor: "rgba(58, 45, 32, 0.82)"
  });
  const typeDecoration = vscode.window.createTextEditorDecorationType({
    backgroundColor: "rgba(38, 53, 39, 0.92)"
  });

  context.subscriptions.push(filterDecoration, typeDecoration);

  function updateEditor(editor) {
    if (editor.document.languageId !== "k") return;

    const ranges = collectBackgroundRanges(editor.document.getText());
    const toRanges = (items) => items.map((item) => toRange(editor.document, item));
    editor.setDecorations(filterDecoration, toRanges(ranges.filter));
    editor.setDecorations(typeDecoration, toRanges(ranges.type));
  }

  function updateVisibleEditors() {
    for (const editor of vscode.window.visibleTextEditors) updateEditor(editor);
  }

  function register(method, provider) {
    if (typeof vscode.languages?.[method] === "function") {
      context.subscriptions.push(vscode.languages[method]({ language: "k" }, provider));
    }
  }

  register("registerDefinitionProvider", {
    async provideDefinition(document, position) {
      const offset = document.offsetAt(position);
      const analysis = analyzeDocument(document.getText());
      const occ = findOccurrenceAtOffset(analysis, offset);
      if (!occ) return null;

      const sameFileDefs = findDefinitionsForOccurrence(analysis, occ);
      const needsCrossFile =
        occ.name.startsWith("@") ||
        sameFileDefs.length === 0 ||
        (occ.isDefinition && sameFileDefs.some((d) => d.canonicalTarget));

      if (!needsCrossFile) {
        return sameFileDefs.map((def) => toLocation(document, def));
      }
      return findInWorkspace(document, (documents, activeKey) =>
        findWorkspaceDefinitions(documents, activeKey, offset));
    }
  });

  register("registerReferenceProvider", {
    async provideReferences(document, position, referenceContext) {
      const offset = document.offsetAt(position);
      const options = { includeDeclaration: Boolean(referenceContext?.includeDeclaration) };
      const analysis = analyzeDocument(document.getText());
      const occ = findOccurrenceAtOffset(analysis, offset);
      if (!occ) return [];

      if (occ.scopeId !== "global") {
        return findReferencesForOccurrence(analysis, occ, options).map((ref) => toLocation(document, ref));
      }
      return findInWorkspace(document, (documents, activeKey) =>
        findWorkspaceReferences(documents, activeKey, offset, options));
    }
  });

  register("registerDocumentHighlightProvider", {
    provideDocumentHighlights(document, position) {
      const writeKind = vscode.DocumentHighlightKind?.Write ?? 2;
      const readKind = vscode.DocumentHighlightKind?.Read ?? 1;
      return findReferencesForOffset(document.getText(), document.offsetAt(position)).map((ref) =>
        new vscode.DocumentHighlight(toRange(document, ref), ref.isDefinition ? writeKind : readKind));
    }
  });

  register("registerDocumentSymbolProvider", {
    provideDocumentSymbols(document) {
      return analyzeDocument(document.getText()).definitions
        .filter((def) => def.scopeId === "global")
        .map((def) => toSymbol(document, def));
    }
  });

  context.subscriptions.push(
    vscode.window.onDidChangeVisibleTextEditors(updateVisibleEditors),
    vscode.workspace.onDidChangeTextDocument(({ document }) => {
      for (const editor of vscode.window.visibleTextEditors) {
        if (editor.document === document) updateEditor(editor);
      }
    })
  );

  updateVisibleEditors();
}

function deactivate() {}

module.exports = {
  activate,
  analyzeDocument,
  collectBackgroundRanges,
  deactivate,
  findDefinitionsForOffset,
  findOccurrenceAtOffset,
  findReferencesForOffset,
  findWorkspaceDefinitions,
  findWorkspaceReferences
};
