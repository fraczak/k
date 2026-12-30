# k

k is a small language for describing relations between structured values.
A *relation* is a set of pairs. Values are products and tagged variants.
The compiler derives a joint pattern for both sides. Given a value on
the left, pure K computes the value on the right when defined.
[Relations, documents and execution](DOCS/RELATIONS.md) explains the
distinction using a field projection and its converse.

[Try k in the browser](https://fraczak.github.io/k/) ·
[Getting started](DOCS/GETTING_STARTED.md) ·
[Documentation](DOCS/README.md)

[K: the programming language](https://zenodo.org/records/23652382) ·
[kTVM: A Packed-Wire Execution Model and Compiler for K](https://zenodo.org/records/24653605)

## Try it locally

Use Node.js 22 or later for development. The package supports Node.js 18
or later.

```sh
npm install
node repl.mjs
```

Enter this relation and expression in the REPL.

```k
swap = { .x y, .y x };
{ {} |hello x, {} |world y } swap
```

The result has `world` under `x` and `hello` under `y`. Each field
expression receives the same input. Ordered choice `<f, g>` tries
`g` when `f` returns undefined.

Use codecs to work with text at a shell boundary. This pipeline prints
`ok`.

```sh
node codecs/unit.mjs --parse |
  node k.mjs '{} |ok' |
  node codecs/k-print.mjs
```

The processes exchange `k-wire`, a binary schema and payload.
The header can leave products open. Each product in the payload fixes
its complete field set [before the relation is applied](DOCS/PRODUCT_ENVELOPES.md).
In [textual K values](DOCS/TEXTUAL_VALUES.md), `ok` denotes a tag
and `"ok"` denotes a Unicode string.

[Getting started](DOCS/GETTING_STARTED.md) covers recursive relations,
libraries, and codecs.

The `k` command and both REPLs default to `uvm-wasm`. They can reuse a
compiled kernel across compatible input schemas through a polymorphic
adapter. See [engine selection](DOCS/FILE_FORMATS.md#how-k-selects-an-engine)
for the CLI fallback rules. Use `--engine=js-interpreter` to run the
reference evaluator directly.

To build the offline browser REPL, run `npm run build:repl-html` and
open `repl.html`. The [REPL guide](DOCS/REPL.md) lists the terminal and
browser engines, including `uvm-wasm`.

## Compile a program

Each compiler builds a native executable by default. Pass
`--target=wasm` to produce a WebAssembly module.

| Command | Execution model |
| --- | --- |
| `kvm-compile` | Register instructions over structural values |
| `ktvm-compile` | Transducers over packed wire data |
| `uvm-compile` | Structural values, wire spans, and synchronous transducer kernels |

For example, build and run a uVM WebAssembly program that accepts a unit input.

```sh
out=$(mktemp -d)
node uvm/bin/uvm-compile.mjs --target=wasm '?{} {} |ok' -o "$out/ok.wasm"
node codecs/unit.mjs --parse |
  node backends/wasm/bin/k-wasm-run.mjs "$out/ok.wasm" |
  node codecs/k-print.mjs
```

It prints `ok`. This example fixes the input schema with `?{}`.
The [standalone guide](DOCS/STANDALONE.md) covers all six engine and
target combinations, polymorphic entries, and hosting a relation.
The kTVM and uVM commands embed the five stages of
[factorization](DOCS/STANDALONE.md#ktvm-and-uvm-executables) in each
executable, including for closed signatures. Native builds use Clang.
Both standalone Wasm targets use the bundled C compiler.

The experimental [`k-factorize` command](factorization/README.md#export-three-artifacts)
exports a monomorphic KIR-P program and two context-free grammars for
transforming the input and output.

## Learn more

- [Language and wire format](DOCS/README.md)
- [Compiler architecture](DOCS/ARCHITECTURE.md) and
  [semantic guarantees and verification](DOCS/SEMANTICS.md)
- [K language paper](paper/k-paper.pdf),
  [kTVM paper](paper/k-transducer-compiler.pdf), and
  [Integrating Transducers into a Procedural Virtual Machine for General-Purpose Processors](paper/uvm.pdf)
- [From polymorphic selection to a foreign call](harness/experiments/handles/README.md)
  and [proposed representation contracts](DOCS/FOREIGN_RELATIONS_DESIGN.md#representation-contracts)
- [Foreign binding format and examples](foreign/README.md) and
  [provider protocols](foreign/protocols.pdf)
- [Built-in libraries and examples](DOCS/GETTING_STARTED.md) and
  [VS Code extension](k-vscode/README.md)

## Development

```sh
npm test               # Quick checks, also run before npm publish
npm run test:full      # All registered root suites, including the quick checks
npm run test:backends
npm --prefix k-vscode test
```

See the [test guide](tests/README.md) for suite coverage and release
checks, and [CHANGELOG.md](CHANGELOG.md) for release history.
