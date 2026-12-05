export const DEFAULT_REPL_ENGINE = "kvm-wasm";

export const REPL_ENGINES = {
  "kvm-wasm": "kVM compiled to WebAssembly",
  "ktvm-wasm": "kTVM compiled to WebAssembly",
  "uvm-wasm": "UVM compiled from C11 to WebAssembly",
  "uvm-native": "UVM compiled from C11 to a native executable",
  "js-interpreter": "K interpreter in JavaScript"
};

export const TERMINAL_REPL_ENGINES = Object.keys(REPL_ENGINES);

export const REPL_ENGINE_ALIASES = new Map([
  ["wasm", "kvm-wasm"],
  ["ktvm", "ktvm-wasm"],
  ["uvm", "uvm-wasm"],
  ["js", "js-interpreter"]
]);

export function resolveReplEngine(name, engines = TERMINAL_REPL_ENGINES) {
  const key = name.toLowerCase();
  const engine = REPL_ENGINE_ALIASES.get(key) ?? key;
  if (engines.includes(engine)) return engine;
  throw new Error(`Invalid engine '${name}'. Valid engines: ${engines.join(", ")}`);
}
