#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { argv, stdin, stdout } from "node:process";
import { loadPolymorphicNative } from "../polymorphic-native.mjs";

async function main(rawArgs) {
  if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
    console.log("Usage: k-native-run [--trusted] executable [input-wire-file]");
    console.log("Run a native kernel built with --polymorphic and its .kpoly.json contract.");
    return;
  }
  const trusted = rawArgs.includes("--trusted");
  const args = rawArgs.filter((arg) => arg !== "--trusted");
  const [path, inputPath] = args;
  if (!path || args.length > 2) throw new Error("Expected a native executable and optional k-wire input file");

  const runner = await loadPolymorphicNative(path);
  let input;
  if (inputPath) {
    input = await readFile(inputPath);
  } else {
    const chunks = [];
    for await (const chunk of stdin) chunks.push(chunk);
    input = Buffer.concat(chunks);
  }
  const result = await runner.execute(input, { trusted });
  if (result.status === "OK") stdout.write(result.wire);
  else process.exitCode = 1;
}

main(argv.slice(2)).catch((error) => {
  console.error(`k-native-run: ${error.message}`);
  process.exitCode = 2;
});
