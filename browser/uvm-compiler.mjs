import { serializeAnnotated } from "../object.mjs";
import { instantiateUVMWasm } from "../uvm/wasm.mjs";

export const localUVMCompiler = document.querySelector('meta[name="k-uvm-compiler"]')?.content;

export async function compileUVMTarget(object, inputPattern) {
  if (!localUVMCompiler) {
    throw new Error("Open the page served by npm run serve:repl-html to use uvm-wasm.");
  }
  const { rels } = serializeAnnotated(object);
  const response = await fetch(localUVMCompiler, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ object: { ...object, rels }, inputPattern })
  });
  if (!response.ok) throw new Error(await response.text());
  return instantiateUVMWasm(await response.arrayBuffer());
}
