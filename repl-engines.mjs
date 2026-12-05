export const DEFAULT_REPL_ENGINE = "uvm-wasm";

// The fused UVM path can reject valid IEEE arithmetic inputs.
export const UVM_FRONTEND_OPTIONS = Object.freeze({ fuse: false, tables: false });

export const REPL_ENGINES = {
  "kvm-wasm": "kVM compiled to WebAssembly",
  "ktvm-wasm": "kTVM compiled to WebAssembly",
  "uvm-wasm": "UVM compiled from C11 to WebAssembly",
  "js-interpreter": "K interpreter in JavaScript"
};

export const REPL_ENGINE_NAMES = Object.keys(REPL_ENGINES);

export const REPL_ENGINE_ALIASES = new Map([
  ["wasm", "kvm-wasm"],
  ["ktvm", "ktvm-wasm"],
  ["uvm", "uvm-wasm"],
  ["js", "js-interpreter"]
]);

export function resolveEngine(name, engines = REPL_ENGINE_NAMES) {
  const key = name.toLowerCase();
  const engine = REPL_ENGINE_ALIASES.get(key) ?? key;
  if (engines.includes(engine)) return engine;
  throw new Error(`Invalid engine '${name}'. Valid engines: ${engines.join(", ")}`);
}
