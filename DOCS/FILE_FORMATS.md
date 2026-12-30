# File formats and tools

Run the examples below from the repository root after `npm install`.
`npm link` exposes the shorter installed commands such as `k` and
`k-compile`. Every installed command supports `--help`.

## Formats

| Format | Contents | Producer / consumer |
| --- | --- | --- |
| `.k` | Source definitions and an optional terminal expression | Editor, REPL, compiler |
| `.kv` | One [textual K value](TEXTUAL_VALUES.md) | `k-parse` reads it, `k-print` writes it to stdout |
| `.ko` | Compiled executable object with a main relation | `k-compile`, `k`, backend tools |
| `.klib` | Compiled definitions with no main relation | `k-compile`, `:klib`, `--lib`, `:load` |
| `factor.kir.json`, `input.cfg`, `output.cfg` | [Monomorphic factor and two grammars with output](../factorization/README.md#export-three-artifacts) | `k-factorize`, `loadFactorArtifacts` |
| `.kvm` | JSON kVM artifact: polymorphic `KVM-P` template or specialized `KVM` program | `k-compile`, specialization API, backends |
| `.ktvm` / `.ktvmp` | Textual DSL or JSON kTVM module (`format: "k-tvm"`, version 1) | JavaScript API (`ktvm/`) |
| `.wasm` | A [standalone wire module](STANDALONE.md#ktvm-and-uvm-executables) or an engine module with runner metadata | Engine compilers with `--target=wasm`, `k-wasm-compile`, `k-wasm-run` |
| Native executable | A compiled program with a wire entry | Engine compilers, `k-llvm-build` |
| `.kpoly.json` | Polymorphic contract paired with a native kernel by executable hash | `kvm-compile --polymorphic`, `compilePolymorphicNative`, `k-native-run` |

A source file executed directly needs a terminal expression. A library can
contain definitions only. Definitions alone are also valid REPL input.

The [binary wire stream](../codecs/WIRE_FORMAT.md) carrying an input or output
value is separate from these program artifacts.

## Object commands

| Installed command | Module from the repository root | Purpose |
| --- | --- | --- |
| `k-compile` | `objects/compile.mjs` | Produce a `.ko`, `.klib` or `.kvm` file |
| `k-factorize` | `factorization/cli.mjs` | Export a closed KIR-P factor and the two boundary grammars for an effective input pattern |
| `k-inspect-object` | `objects/inspect.mjs` | Summarize an object or library, or export KIR-P with `--kir` |
| `k-validate-object` | `objects/validate.mjs` | Validate an object or library. Use `--kir` to validate a KIR-P export |
| `k-decompile` | `objects/decompile.mjs` | Render an object or library as K source |
| `k-extract-aliases` | `objects/extract-aliases.mjs` | Recover alias definitions as K source |
| `k-kir` | `kir.mjs` | Export [KIR-P](KIR_V1.md) from an object or library, optionally retyping a relation |

The examples show how to [compile an executable](#compile-an-executable),
[link a library](#compile-and-link-a-library) and
[inspect, validate and decompile](#inspect-and-decompile) the resulting files.

## Run source or an object

```sh
node codecs/unit.mjs --parse | node k.mjs '{} |ok' | node codecs/k-print.mjs
```

This prints `ok`. Existing paths are read as files; `k` otherwise treats its
program argument as inline source. Other compiler tools reject recognized
missing input filenames; consult their help for accepted extensions.

`k` reads a binary input stream, including when the program produces a constant.
Unit is a convenient input for a constant program; a constant relation does not
inherently require unit as its input schema. By default, `k` (and `k-vm`,
`k-wasm`, `k-wasm-run`, `k-llvm`, `k-native-run`) validates the entire incoming
payload in `safe` mode; pass `--trusted` when piping output from another K
program or codec (see
[safe and trusted modes](../codecs/WIRE_FORMAT.md#ingress-validation-safe-and-trusted-modes)).

The [textual-value guide](TEXTUAL_VALUES.md) explains `k-parse` and `k-print`.

### How `k` selects an engine

`k` defaults to `uvm-wasm`. The other choices are `--engine=uvm-native`
and `--engine=js-interpreter`. The latter runs the reference evaluator
directly. Both uVM targets use the [effective input pattern](PRODUCT_ENVELOPES.md)
for engine selection. A header with open products can yield a closed input
when the payload visits all of them and the remaining nodes are closed.

1. If the effective input pattern or relation contract is open, try the
   [polymorphic adapter](STANDALONE.md#reuse-a-compiled-relation-across-input-schemas).
   An ordinary failure here ends evaluation.
2. If that path is unsupported, a closed input can still use concrete
   specialization. For an open input, the default command falls back to
   JavaScript. Explicit uVM selection reports the error.
3. When both sides are closed, go straight to concrete specialization.
   After ordinary failure of a concrete kernel, the default command
   retries with JavaScript. An explicit uVM selection reports failure.

See the [REPL guide](REPL.md#engines-and-output) for interactive behavior.

## Compile an executable

```sh
node objects/compile.mjs '{} |ok' /tmp/k-ok.ko
node codecs/unit.mjs --parse | node k.mjs /tmp/k-ok.ko |
  node codecs/k-print.mjs
```

The output extension selects the compiler format. To select it explicitly:

```sh
node objects/compile.mjs --format ko '{} |ok' /tmp/k-ok.ko
```

Source is read from stdin when omitted; output goes to stdout when no path is
given. `-o` / `--output` is an alternative to the positional output path.

## Compile and link a library

```sh
node objects/compile.mjs 'greet = {} |hello;' /tmp/k-demo.klib
node objects/compile.mjs --lib /tmp/k-demo.klib --use greet 'greet' /tmp/k-greet.ko
node codecs/unit.mjs --parse | node k.mjs /tmp/k-greet.ko |
  node codecs/k-print.mjs
```

This prints `hello`. `--lib` loads a dependency; it does not select library
output. These are equivalent ways to generate a library from source:

```sh
node objects/compile.mjs lib/integer.k /tmp/integer.klib
node objects/compile.mjs --format klib lib/integer.k /tmp/integer.klib
```

### Library names and scope

`k` and `k-compile` accept one `--lib` argument, either a source library
(`.k`) or compiled definitions (`.klib`). Build a chain of libraries to
carry several dependencies forward. A library makes definitions available
by canonical name. Use `--use` to put aliases in scope. Repeat the option
or quote a space-separated list.

| Import | Name available in the source |
| --- | --- |
| `inc` | `inc` |
| `inc:next` | `next` |
| `bit[]` | The pattern `bit[]` |
| `float64[]:number[]` | The same pattern under `number[]` |

A bare name looks for a relation first. Brackets select a pattern.
The parameter names inside import brackets are descriptive. The
definition determines the arity. Redefining an imported name produces
a warning and the later definition wins.

For example, compile the list examples against the integer library,
then use the integer library directly in a pipeline.

```sh
node objects/compile.mjs --lib /tmp/integer.klib \
  --use 'int[] nat int pos? neg? zero? gt? inc dec' \
  Examples/poly.k /tmp/poly.klib
printf '42\n' | node codecs/int.mjs --parse |
  node k.mjs --lib /tmp/integer.klib --use inc 'inc' |
  node codecs/int.mjs --print
```

This prints `43`. `lib/integer.k` defines `0` and `1` as signed integers
and `nat` to lift unsigned bit sequences such as `{} |_ |1 |0 |1 nat` (5);
numeral names are not builtin literals.

Lines such as `# --lib core.k --use bit[] bits[]` in source files
document dependencies. They are ordinary comments. Supply the options
yourself on the command line. The JavaScript functions `compileLibrary`
and `compileObject` accept `libraries` and `useSpecs` arrays. The
[REPL](REPL.md#loading-and-aliases) imports aliases into the session
on `:load` by default.

## Inspect and decompile

```sh
node objects/inspect.mjs /tmp/k-ok.ko
node objects/validate.mjs /tmp/k-ok.ko
node objects/decompile.mjs /tmp/k-demo.klib /tmp/k-demo.k
node objects/extract-aliases.mjs /tmp/k-demo.klib
node kir.mjs /tmp/k-ok.ko > /tmp/k-ok.kir.json
node objects/validate.mjs --kir /tmp/k-ok.kir.json
```

`k-inspect-object --kir` is another route to the
[KIR-P export](KIR_V1.md). Exported KIR-P is an inspection/backend contract;
it does not replace the stored object container.

The REPL exports current definitions with `:klib file.klib` and an executable
expression with `:ko file.ko expression`. See [REPL.md](REPL.md).

## Object container reference

Executable objects use:

```text
"KOBJ" 0x0a
uint32-be JSON-payload-byte-length
UTF-8 JSON payload
```

Libraries are plain UTF-8 JSON with no binary header. Both payloads use
`format: "k-object"` and have no payload version field.

| Field | Role |
| --- | --- |
| `main` | `"__main__"` for compiler-generated executables, `null` for libraries |
| `codes` | Canonical closed schema definitions |
| `rels` | Relation definitions, pattern graphs, and per-relation derivation status |
| `relAlias` | Friendly relation names mapped to hashes |
| `patterns` | Deduplicated canonical pattern template ASTs |
| `patternAlias` | Friendly pattern names mapped to skeleton hashes |
| `compileStats` | Derivation statistics |
| `meta` | Origins, aliases, source ranges, and pattern routing metadata |

A relation's `typeDerivation.status` is `converged`, `not-converged`, or
`unknown`. It currently stores only status, not an iteration trace. Consumers
must check eligibility for their execution path rather than assume that every
stored relation converged.

Stored relation definitions omit source `start`/`end` ranges and generated
boundary filters. Source ranges are on `meta[hash].origins[]`. Metadata entries
have `type: "code"`, `"rel"`, or `"pattern"`; origin entries do not have a
`kind` field. Pattern origins retain `params` and `aliasArgs` so repeated
variables and parameter routing survive loading and export.

Loading hydrates pattern graphs without reparsing source. Some backend paths
then specialize those graphs for an input envelope; that can involve further
derivation. See [architecture](ARCHITECTURE.md) for the distinction.

## kVM artifacts

```sh
node objects/compile.mjs '?{} {} |ok' /tmp/k-ok.kvm
node backends/wasm/bin/k-wasm-compile.mjs /tmp/k-ok.kvm /tmp/k-ok-from-kvm.wasm
node codecs/unit.mjs --parse |
  node backends/wasm/bin/k-wasm-run.mjs /tmp/k-ok-from-kvm.wasm |
  node codecs/k-print.mjs
```

Compiler-emitted templates use `format: "k-vm"`, `version: 1`,
`layer: "KVM-P"`, and `isPolymorphic: true`. They retain relation contracts
and instruction streams for `specializeKVM` at invocation time. Specialized
artifacts use `layer: "KVM"`.

A `.ko` can be lowered to `.kvm`. A `.klib` alone has no entry relation:
link it into source with a main expression first. The compiler can copy a
`.klib` to another `.klib` path, but does not turn a library alone into an
executable object.

See [the kVM reference](KVM_EXECUTION_MODEL.md) for execution modes and instructions.

The `k-vm` CLI currently accepts source and executable objects, rather than
loading `.kvm` JSON artifacts directly. For example:

```sh
node codecs/unit.mjs --parse | node kvm.mjs /tmp/k-ok.ko |
  node codecs/k-print.mjs
```

## Other compilation targets

The [kTVM specification](KTVM_SPEC.md) describes concrete modules and
polymorphic templates. [Compiler architecture](ARCHITECTURE.md) explains
how uVM uses the kTVM specializer. The [standalone guide](STANDALONE.md)
covers all three compilers, including `--relation` for library entries,
Wasm metadata, and native contract files. The kVM backend guides cover
[WebAssembly](../backends/wasm/README.md) and [LLVM](../backends/llvm/README.md)
tools for a single target.
