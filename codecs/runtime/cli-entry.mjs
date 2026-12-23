import fs from "node:fs";
import { argv, exit, stdin, stdout } from "node:process";
import { fileURLToPath } from "node:url";

function isMainEntrypoint(metaUrl, entryArg) {
  if (!entryArg) return false;
  try {
    return fs.realpathSync(entryArg) === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

/**
 * Runs `main(args)` of a command. `--help` prints the help text instead. An error is reported with its
 * stack, or with its message alone, and with the help text after it when `helpOnError` is set.
 */
async function runCommand(helpText, main, { stack = true, helpOnError = false } = {}) {
  try {
    const args = argv.slice(2);
    if (args.includes("-h") || args.includes("--help")) {
      console.log(helpText());
      return;
    }
    await main(args);
  } catch (error) {
    console.error((stack && error.stack) || error.message || String(error));
    if (helpOnError) console.error(helpText());
    exit(1);
  }
}

const OUTPUT_OPTION = { "--output": "-o/--output requires a file argument" };

/**
 * Splits arguments into the values of `options` and the rest, in order. `options` maps an option to the
 * error for a missing value, or to null when it takes none. `strict` rejects all other options, and
 * `maxRest` limits the number of other arguments.
 */
function splitOptions(args, options, { strict = false, maxRest = Infinity } = {}) {
  const values = {};
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const option = args[i] === "-o" ? "--output" : args[i];
    if (!Object.hasOwn(options, option)) {
      if (strict && option.startsWith("-")) throw new Error(`Unknown option: ${args[i]}`);
      if (rest.length === maxRest) throw new Error(`Unexpected argument: ${args[i]}`);
      rest.push(args[i]);
    } else if (options[option] === null) {
      values[option] = true;
    } else {
      values[option] = args[++i];
      if (!values[option]) throw new Error(options[option]);
    }
  }
  return { values, rest };
}

async function readAll(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function readInput(inputPath) {
  return inputPath == null ? readAll(stdin) : fs.readFileSync(inputPath);
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      return false;
    }
    throw error;
  }
}

/** The text of the file `textOrPath` when it exists, otherwise `textOrPath` itself. */
function readIfExists(textOrPath) {
  return fs.existsSync(textOrPath) ? fs.readFileSync(textOrPath, "utf8") : textOrPath;
}

function readIfFile(textOrPath) {
  return fs.existsSync(textOrPath) && isFile(textOrPath) ? fs.readFileSync(textOrPath, "utf8") : textOrPath;
}

function writeOutput(outputPath, data) {
  if (outputPath == null) stdout.write(data);
  else fs.writeFileSync(outputPath, data);
}

/** Runs a command `[input [output]]` that converts a buffer. It reads stdin and writes stdout by default. */
function runConverter(helpText, convert) {
  return runCommand(helpText, async (args) => {
    const { values, rest } = splitOptions(args, OUTPUT_OPTION, { strict: true });
    if (rest.length > 2) throw new Error(`Unexpected argument: ${rest[2]}`);
    const output = convert(await readInput(rest[0] || null));
    writeOutput(values["--output"] || rest[1] || null, output);
  }, { stack: false, helpOnError: true });
}

/** A reader that closes the pipe early, such as `head`, is not an error. */
function exitOnClosedPipe() {
  stdout.on("error", (err) => {
    if (err.code === "EPIPE") exit(0);
  });
}

export {
  OUTPUT_OPTION,
  exitOnClosedPipe,
  isFile,
  isMainEntrypoint,
  readAll,
  readIfExists,
  readIfFile,
  readInput,
  runCommand,
  runConverter,
  splitOptions,
  writeOutput
};
