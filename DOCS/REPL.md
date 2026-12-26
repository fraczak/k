# REPL

Run `node repl.mjs` from the repository root, or `k-repl` after `npm link`.
The [walkthrough](GETTING_STARTED.md) introduces language evaluation.

## Input and state

The current input begins as unit, `{}`. An expression transforms it, and a
successful result becomes the next input. An undefined result is printed
without replacing the current input.

Relation definitions (`name = expression;`) and named patterns
(`name[X] = pattern;`) extend session state. Definitions-only input reports
compilation timing; it does not evaluate a new value.

Input is buffered until a complete program is available. A trailing `\` forces
continuation. A line ending in `;` followed only by spaces closes the snippet.

Evaluated values print in native k notation followed by the carried envelope.
Loaded codecs add external renderings when they recognize the value. Timing
shows compilation and execution costs for the selected engine.

The terminal and web REPLs reuse compiled polymorphic relations within a
session. When a compatible input envelope changes, the selected Wasm
engine binds the new schema and runs the same kernel. If the supplied
product header is open and omits a field required by a projection,
unification can add the requirement while the field stays absent from
the value. The projection can then fail into the next ordered alternative.
A closed header missing that field raises a type error before evaluation.

## Commands

| Command | Purpose |
| --- | --- |
| `:help` | Show command help |
| `:rel name` / `:rels` | Inspect a relation / list relation aliases |
| `:pat name` / `:pats` | Inspect a pattern / list pattern aliases |
| `:pattern` / `:patterns` | Long forms of the preceding pattern commands |
| `:all-patterns` / `:all-pat` | List all canonical patterns keyed by hash with their aliases |
| `:load [--no-alias] file` | Load source or a compiled library |
| `:codec load file` | Register a codec module |
| `:codec unload name` | Remove a codec |
| `:codec list` / `:codecs` | List registered codecs |
| `:input codec.mjs [text]` | Parse inline text, or prompt for the next input line |
| `:engine [name]` | Show or select the evaluation engine |
| `:wasm` / `:ktvm` / `:uvm` / `:js` | Engine shortcuts |
| `:limit [number\|none]` | Show or change the output limit (default: `none`) |
| `:max-pat-length [number\|none]` | Show or change max inline pattern length in `:rel` (default: 45, alias `:maxPatLength`) |
| `:klib file` | Export the current library |
| `:ko file expression` | Export an executable object |
| `:reset` | Clear session state |
| `:quit` / `:exit` | Exit the terminal REPL |

Regular evaluations include timing; there is no separate timing command.

## Loading and aliases

```text
:load lib/integer.k
:load Examples/poly.k
```

Libraries are loaded explicitly. `poly.k` depends on definitions in
`lib/integer.k`, so load them in dependency order. Loading
a codec does not automatically load its corresponding k library.

`:load` compiles a `.k` file in the current library context or loads a plain
JSON `.klib`. All relations and patterns in the current session library context
are available in memory during compilation. It recovers relation and pattern aliases
unless `--no-alias` is specified. Source libraries' terminal expressions are not
run by `:load`.

Names are local aliases for canonical definitions. Rebinding a relation alias
leaves older definitions addressable by hash in the live session.
`:klib` includes relations reachable from current aliases rather than all
historical relations retained by the session.

## Pattern inspection

```text
pair[A, B] = { A first, B second };
same_pair[T] = { T first, T second };
:pats
:pat same_pair
```

`:pats` shows each template header, skeleton hash, and routing arguments.
The aliases above share a skeleton; their arguments are `[A,B]` and `[T,T]`.

`:pat alias` shows the alias definition with its canonical hash/routing
annotation. `:pat @hash` inspects a registered canonical template.
Inspecting an alias need not erase its author-chosen parameter names.
See [patterns and canonical identity](PATTERNS.md).

## Codecs

```text
:load lib/integer.k
:codec load codecs/int.mjs
:input int.mjs 42
inc
```

The codec supplies the integer value, and the library supplies `inc`.

Codecs export `parse` and `print`. Input uses the codec explicitly selected
with `:input`. When the text is omitted, the next line is parsed as external
input rather than k source. `:input` without arguments shows usage and loaded
codecs.

After evaluation, each loaded codec attempts to print the result. Successful
renderings appear as `codec.mjs: text`; failed renderings are suppressed.
Use module `--help` for codec documentation, for example
`node codecs/int.mjs --help`. The REPL's `:help` displays general command help.

See the [module contract](CODECS.md#module-contract) for writing codecs.

## Engines and output

| Engine | Execution |
| --- | --- |
| `kvm-wasm` | kVM compiled to WebAssembly |
| `ktvm-wasm` | Packed-wire kTVM compiled to WebAssembly |
| `uvm-wasm` (default) | uVM C11 compiled to WebAssembly |
| `js-interpreter` | Envelope-aware JavaScript reference evaluator |

```sh
node repl.mjs --engine=uvm-wasm
node repl.mjs --engine=kvm-wasm --limit=8192
```

The shortcuts `--wasm`, `--ktvm`, `--uvm`, and `--js` select
`kvm-wasm`, `ktvm-wasm`, `uvm-wasm`, and `js-interpreter`, respectively.
The corresponding short names also work with `:engine` and `--engine`.

The terminal uses the bundled WebAssembly compiler for `uvm-wasm` on every
platform. To use it in the browser, run
`npm run build:repl-html` and open `repl.html`.
The page embeds the compiler and linker, loads them on first use of
`uvm-wasm`, and runs entirely offline.
For an open input or relation contract, the Wasm engines first try a
cached polymorphic kernel. Ordinary failure from that kernel is final.
If the adapter cannot handle the relation, the REPL tries the selected
engine's input-specific path. On that path uVM can fall back to JavaScript
on a schema specialization error for an open envelope, or retry ordinary
failure with kVM Wasm. The timing line names the engine that provided
the result. The [`k` command](FILE_FORMATS.md#how-k-selects-an-engine)
has different fallback rules.

Large values are rendered iteratively and truncated at the configured limit.
Use `:limit none` to disable truncation.

Tab completion includes commands, file paths, relation aliases, codec names,
and canonical references.

## Export

```text
:load lib/integer.k
:klib session.klib
:ko increment.ko inc
```

The library supplies `inc`. Libraries store definitions and aliases with
`main: null`. Executable objects have a main relation and a `KOBJ\n`
container header.
See [file formats](FILE_FORMATS.md) for inspection, validation, and CLI execution.

## Browser REPL

`npm run build:repl-html` creates a self-contained `repl.html` with the four
engines listed above, bundled libraries and codecs, and a virtual filesystem.
It is also [hosted online](https://fraczak.github.io/k/).

The browser adds an interactive engine-switcher badge, file loading, codec
management, interactive input dialogs, and value-tree inspection. Uploaded and
exported files use the virtual filesystem and browser downloads rather than the
terminal's filesystem access.
