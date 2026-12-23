let wabtPromise = null;

/** Assemble WAT text to a validated WebAssembly binary (`Uint8Array`). */
export async function assembleWat(filename, watText, { debugNames = false } = {}) {
  wabtPromise ??= import("wabt").then(({ default: wabtFactory }) => wabtFactory());
  const wabt = await wabtPromise;
  let module = null;
  try {
    module = wabt.parseWat(filename, watText, {
      mutable_globals: true,
      sat_float_to_int: true,
      sign_extension: true,
      multi_value: true,
      bulk_memory: true,
      reference_types: true
    });
    module.resolveNames();
    module.validate();
    const { buffer } = module.toBinary({
      log: false,
      canonicalize_lebs: true,
      relocatable: false,
      write_debug_names: debugNames
    });
    return new Uint8Array(buffer.slice(0));
  } catch (err) {
    // Reset shared wabt instance if Wasm trap corrupted its internal C stack/heap
    if (err instanceof WebAssembly.RuntimeError) {
      wabtPromise = null;
    }
    throw err;
  } finally {
    if (module) {
      try { module.destroy(); } catch {}
    }
  }
}
