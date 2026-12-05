#!/usr/bin/env node
import { once } from "node:events";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { json } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { hydrateObject } from "../object.mjs";
import { isClosedPlist } from "../ktvm/schema.mjs";
import { compileUVMWasm } from "../uvm/index.mjs";

const HOST = "127.0.0.1";
const COMPILE_PATH = "/uvm/compile";

export async function serveReplHtml(port = 8080) {
  const html = (await readFile(new URL("../repl.html", import.meta.url), "utf8"))
    .replace('name="k-uvm-compiler" content=""', `name="k-uvm-compiler" content="${COMPILE_PATH}"`);
  const server = createServer(async (request, response) => {
    const host = `${HOST}:${server.address().port}`;
    if (request.headers.host !== host) {
      response.writeHead(403).end();
      return;
    }
    if (request.method === "GET" && (request.url === "/" || request.url === "/repl.html")) {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
      return;
    }
    if (request.method !== "POST" || request.url !== COMPILE_PATH) {
      response.writeHead(404).end();
      return;
    }

    if (request.headers.origin !== `http://${host}`) {
      response.writeHead(403).end("UVM compilation is available from the local REPL page.");
      return;
    }
    if (request.headers["content-type"] !== "application/json") {
      response.writeHead(415).end("Expected a JSON compilation request.");
      return;
    }
    try {
      const { object, inputPattern } = await json(request);
      if (!object?.main || !isClosedPlist(inputPattern)) {
        throw new Error("UVM compilation requires an executable k-object and a closed input schema.");
      }
      const { wasmBytes } = await compileUVMWasm(hydrateObject(object), inputPattern);
      response.writeHead(200, { "Content-Type": "application/wasm" }).end(wasmBytes);
    } catch (error) {
      response.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" }).end(error.message);
    }
  });

  server.listen(port, HOST);
  await once(server, "listening");
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const server = await serveReplHtml(process.argv[2] === undefined ? undefined : Number(process.argv[2]));
    console.log(`Open http://${HOST}:${server.address().port}/repl.html to use the Web REPL with uvm-wasm.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
