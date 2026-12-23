#!/usr/bin/env node

import { argv, exit, stdin, stdout } from "node:process";
import { readAll, readIfFile } from "../codecs/runtime/cli-entry.mjs";
import { patternFromFilter } from "../codecs/runtime/pattern-k.mjs";

function usage(prog) {
  console.error(`Usage: ${prog} [script-or-file]`);
  console.error("  Read a k script from a file argument or stdin.");
  console.error("  The main expression must be a filter or a type name.");
  console.error("  Output is the canonical property-list pattern array.");
  console.error("  Example:");
  console.error(`    cat pattern.k | ${prog}`);
  console.error(`    ${prog} '$ bits = < {} _, bits 0, bits 1 >; ?< {} nil, { $bits car, X cdr } cons > = X'`);
}

async function main() {
  const prog = argv[1];
  const args = argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    usage(prog);
    return exit(0);
  }
  if (args.length > 1) {
    usage(prog);
    return exit(1);
  }

  const script = args.length === 1 ? readIfFile(args[0]) : (await readAll(stdin)).toString("utf8");
  const propertyList = patternFromFilter(script);

  stdout.write(`${JSON.stringify(propertyList)}\n`);
}

main().catch((error) => {
  console.error(error.stack || error.message || String(error));
  process.exit(1);
});
