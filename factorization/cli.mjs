#!/usr/bin/env node
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stdin } from "node:process";
import { parseArgs } from "node:util";
import { patternFromFilter } from "../codecs/runtime/pattern-k.mjs";
import { compileProgramInputToObject, loadLibraryFromPath, readAll, resolveProgramInput } from "../objects/compiler-input.mjs";
import { emitFactorArtifacts, factorize } from "./index.mjs";

const help = `Usage: k-factorize -o directory [options] [source | input-file | -]

Write factor.kir.json, input.cfg and output.cfg. Existing files are preserved.
Use inline K, a .k, .ko or .klib file, or - for K source on stdin.

  -o, --output directory     Destination for the three artifacts
  --input-pattern pattern    Effective K pattern or JSON property list, inline or file
  --input-wire file          Derive the effective pattern from one envelope (- for stdin)
  --relation name            Entry relation (default: main)
  --lib file                 Supply a .k or .klib library when compiling source
  --use spec                 Import a library alias (repeatable)
  -h, --help                 Show this help

Supply one input option for polymorphic input. Closed inputs default to their declared pattern.
Example: k-factorize -o pick --input-pattern '{<{} a, {} b> x, {} z}' '.x'`;

function writeSet(directory, files) {
  mkdirSync(directory, { recursive: true });
  const created = [];
  try {
    for (const [name, text] of Object.entries(files)) {
      const path = join(directory, name);
      const fd = openSync(path, "wx");
      created.push(path);
      try {
        writeFileSync(fd, text);
      } finally {
        closeSync(fd);
      }
    }
  } catch (error) {
    for (const path of created) unlinkSync(path);
    throw error;
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      output: { type: "string", short: "o" },
      "input-pattern": { type: "string" },
      "input-wire": { type: "string" },
      relation: { type: "string" },
      lib: { type: "string" },
      use: { type: "string", multiple: true }
    }
  });
  if (values.help) return console.log(help);
  if (!values.output || values.output === "-" || positionals.length > 1) throw new Error(help);
  const schema = values["input-pattern"];
  const wire = values["input-wire"];
  if (schema !== undefined && wire !== undefined) throw new Error("Choose --input-pattern or --input-wire");
  const fromStdin = !positionals.length || positionals[0] === "-";
  if (fromStdin && wire === "-") throw new Error("Source and wire cannot both use stdin");
  const source = resolveProgramInput(fromStdin ? [] : positionals, { allowStdinSource: true });
  const libraries = values.lib ? [loadLibraryFromPath(values.lib)] : [];
  const object = await compileProgramInputToObject(source, { libraries, useSpecs: values.use, stdin });
  if (!object.main && !values.relation) throw new Error("Select a library entry with --relation");
  const plan = factorize(object, values.relation);
  let input;
  if (wire !== undefined) {
    input = wire === "-" ? await readAll(stdin) : readFileSync(wire);
  } else if (schema !== undefined) {
    const text = (existsSync(schema) ? readFileSync(schema, "utf8") : schema).trim();
    input = text.startsWith("[") ? JSON.parse(text)
      : patternFromFilter(text.startsWith("?") || text.includes(";") ? text : "?" + text);
  }
  const files = emitFactorArtifacts(plan, input);
  writeSet(values.output, { "factor.kir.json": files.factor, "input.cfg": files.input, "output.cfg": files.output });
}

main().catch(error => {
  console.error("k-factorize: " + error.message);
  if (error.message.startsWith("A polymorphic input")) console.error("Use --input-pattern or --input-wire.");
  process.exitCode = 1;
});
