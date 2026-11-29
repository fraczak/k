// A Wasm table accepts typed Wasm functions. This import/re-export adapter
// types the host callback without adding imports to compiled K artifacts.
// (module (import "k" "get" (func (param i32 i32) (result i32))) (export "get" (func 0)))
let adapter;
export function installViewAccess(table, get) {
  adapter ??= new WebAssembly.Module(Uint8Array.of(
    0, 97, 115, 109, 1, 0, 0, 0,
    1, 7, 1, 96, 2, 127, 127, 1, 127,
    2, 9, 1, 1, 107, 3, 103, 101, 116, 0, 0,
    7, 7, 1, 3, 103, 101, 116, 0, 0
  ));
  table.set(0, new WebAssembly.Instance(adapter, { k: { get } }).exports.get);
}

export class ValueViews {
  constructor(tags, inputPattern) {
    this.tags = tags;
    this.inputPattern = inputPattern;
    this.entries = [];
  }

  add(value, node) {
    const handle = this.entries.length * 2 + 1;
    if (handle > 0xffffffff) throw new RangeError("Too many Wasm value views");
    this.entries.push({ value, node, children: null });
    return handle;
  }

  entry(handle) {
    return this.entries[(handle >>> 0) >>> 1];
  }

  project(handle, selector) {
    const entry = this.entry(handle);
    const cached = entry.children?.get(selector);
    if (cached !== undefined) return cached;
    const label = this.tags.getTag(Math.abs(selector));
    const v = entry.value;
    let child;
    if (selector < 0) {
      if (v.type !== "<>" || v.tag !== label) return 0;
      child = v.value;
    } else {
      if (v.type !== "{}" || !Object.hasOwn(v.product, label)) return 0;
      child = v.product[label];
    }
    const type = this.inputPattern[entry.node];
    const edge = type?.[1].find(([key]) => key === label);
    const result = this.add(child, edge?.[1] ?? null);
    (entry.children ??= new Map()).set(selector, result);
    return result;
  }
}
