export function validateVM(vm = "kVM") {
  if (vm !== "kVM" && vm !== "mixedVM") {
    throw new Error("Expected VM mode kVM or mixedVM");
  }
  return vm;
}

export function takeVMOption(args) {
  const end = args.indexOf("--");
  const index = args.findIndex((arg, i) => arg === "--vm" && (end < 0 || i < end));
  if (index < 0) return "kVM";
  const [, vm] = args.splice(index, 2);
  if (!vm) throw new Error("--vm requires kVM or mixedVM");
  if (args.includes("--vm")) throw new Error("--vm may only be specified once");
  return validateVM(vm);
}
