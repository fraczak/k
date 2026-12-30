// Only transfer complete wire frames. The module owns both transformations.
export async function instantiateExecutableWasm(bytes) {
  const module = bytes instanceof WebAssembly.Module ? bytes : await WebAssembly.compile(bytes);
  const { exports: x } = await WebAssembly.instantiate(module);
  return {
    exports: x,
    execute(wire, { trusted = false } = {}) {
      if (!(wire instanceof Uint8Array)) throw new TypeError("Expected a k-wire frame");
      const ptr = x.k_prepare(wire.length) >>> 0;
      if (!ptr) throw new RangeError("Input frame too large");
      new Uint8Array(x.memory.buffer, ptr, wire.length).set(wire);
      const status = trusted ? x.k_run_trusted() : x.k_run();
      if (status === 1) return { status: "FAILED", wire: null };
      if (status !== 0) throw new TypeError("Malformed or incompatible k-wire frame");
      const result = new Uint8Array(x.memory.buffer, x.k_output() >>> 0, x.k_output_size());
      return { status: "OK", wire: Buffer.from(result) };
    }
  };
}
