import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { stdin } from "node:process";
import { parseArgs } from "node:util";
import { propertyListToPattern } from "../codecs/runtime/pattern-json.mjs";
import { relationPatternPropertyList, resolveRelation } from "../kir.mjs";
import { isClosedPlist } from "../ktvm/schema.mjs";
import { compileProgramInputToObject, loadLibraryFromPath, resolveProgramInput } from "./compiler-input.mjs";

function helpText(engine, acceptsKVM) {
  return [
    `Usage: ${engine}-compile [options] [source | input-file | -] [output-file]`,
    "",
    `Compile K source, a .ko object, a .klib relation${acceptsKVM ? ", or a .kvm artifact" : ""} with ${engine}.`,
    "Use - for source on stdin, or omit the source when passing -o.",
    "",
    "  --target native|wasm       Output target (default: native, alias: llvm).",
    "  -o, --output path          Output path, or pass it as the second positional argument.",
    "  --input-pattern JSON|file  Specialize against a k-wire pattern property list.",
    "  --polymorphic              Compile with the runtime wire adapter.",
    "                             Run native output with k-native-run and its contract file.",
    "  --relation name            Entry relation (default: object's main).",
    "  --lib file                 Load one .k or .klib library when compiling source.",
    "  --use spec                 Import an alias from the library (repeatable).",
    "  -h, --help                 Show this help."
  ].join("\n");
}

async function readPattern(argument) {
  if (argument === undefined) return null;
  const plist = JSON.parse(existsSync(argument) ? await readFile(argument, "utf8") : argument);
  propertyListToPattern(plist);
  if (plist.length === 0) throw new Error("Input pattern must contain a root node");
  return plist;
}

export async function runCompilerCLI(engine, compile, {
  acceptsKVM = false, requiresClosedInput = false
} = {}) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        target: { type: "string", default: "native" },
        output: { type: "string", short: "o" },
        "input-pattern": { type: "string" },
        polymorphic: { type: "boolean" },
        relation: { type: "string" },
        lib: { type: "string", multiple: true },
        use: { type: "string", multiple: true }
      }
    });
    if (values.help) {
      console.log(helpText(engine, acceptsKVM));
      return;
    }

    const target = values.target === "llvm" ? "native" : values.target;
    if (target !== "native" && target !== "wasm") {
      throw new Error(`Invalid target '${values.target}'. Use native or wasm.`);
    }
    const [source, positionalOutput] = positionals;
    if (positionals.length > 2 || (values.output !== undefined && positionalOutput !== undefined)) {
      throw new Error("Pass one output path, either as an argument or with -o");
    }
    const outputPath = values.output ?? positionalOutput;
    if (!outputPath || outputPath === "-") throw new Error("An output file path is required");

    const input = resolveProgramInput(source && source !== "-" ? [source] : [], { allowStdinSource: true });
    const isKVM = input.kind === "kvm";
    if (isKVM && !acceptsKVM) throw new Error(`The ${engine} compiler expects K source or a k-object`);
    if (values.lib?.length > 1) throw new Error("--lib may only be specified once");
    const libraries = (values.lib ?? []).map(loadLibraryFromPath);
    const program = isKVM
      ? JSON.parse(await readFile(input.path, "utf8"))
      : await compileProgramInputToObject(input, { libraries, useSpecs: values.use, stdin });

    let relation = values.relation;
    let inputPattern = await readPattern(values["input-pattern"]);
    if (values.polymorphic && (isKVM || inputPattern)) {
      throw new Error("--polymorphic requires K source or an object without --input-pattern");
    }
    if (!isKVM) {
      if (!relation && !program.main) throw new Error("Select a library entry with --relation");
      const entry = resolveRelation(program, relation);
      relation = entry.name;
      if (values.polymorphic && target === "native") {
        const { compilePolymorphicNative } = await import("../backends/polymorphic-native.mjs");
        await compilePolymorphicNative(engine, program, relation, outputPath);
        return;
      }
      if (requiresClosedInput && !values.polymorphic) {
        const explicitPattern = inputPattern !== null;
        inputPattern ??= relationPatternPropertyList(entry.rel, 0);
        if (!isClosedPlist(inputPattern)) {
          if (target !== "wasm" || explicitPattern) {
            throw new Error(`${engine} requires a closed input schema. Supply it with --input-pattern.`);
          }
          inputPattern = null;
        }
      }
    }

    const output = await compile(program, {
      target, outputPath, relation, inputPattern, isKVM, polymorphic: values.polymorphic
    });
    if (target === "wasm") await writeFile(outputPath, output);
  } catch (error) {
    console.error(`${engine}-compile: ${error.message}`);
    process.exitCode = 1;
  }
}
