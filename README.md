# k

k is a small language for describing algebraic data and transforming it.
Values are products and tagged unions. Programs are partial functions
called *relations*. Named patterns describe reusable schemas, and the
compiler derives structural input and output contracts.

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
`"ok"`.

```sh
node codecs/unit.mjs --parse |
  node k.mjs '{} |ok' |
  node codecs/k-print.mjs
```

The processes exchange `k-wire`, a binary schema and payload.
[Getting started](DOCS/GETTING_STARTED.md) covers recursive relations,
libraries, and codecs.

The `k` command and both REPLs default to `uvm-wasm`. The `k` command
uses the JavaScript interpreter for open wire schemas or to confirm UVM
failure when no engine is specified. Use `--engine=js-interpreter` to
select it explicitly.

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

For example, build and run a UVM WebAssembly program that accepts a unit input.

```sh
out=$(mktemp -d)
node uvm/bin/uvm-compile.mjs --target=wasm '?{} {} |ok' -o "$out/ok.wasm"
node codecs/unit.mjs --parse |
  node backends/wasm/bin/k-wasm-run.mjs "$out/ok.wasm" |
  node codecs/k-print.mjs
```

It prints `"ok"`. kTVM and UVM specialize to a closed input schema,
such as the `?{}` contract above. Native builds use Clang. UVM Wasm uses
the bundled WebAssembly compiler on every platform. The
[standalone guide](DOCS/STANDALONE.md) shows how to build and run all six
engine and target combinations.

## Learn more

- [Language and wire format](DOCS/README.md)
- [Compiler architecture](DOCS/ARCHITECTURE.md) and
  [semantic guarantees and verification](DOCS/SEMANTICS.md)
- [K language paper](paper/k-paper.pdf),
  [kTVM paper](paper/k-transducer-compiler.pdf), and
  [UVM paper draft](paper/uvm.tex)
- [Built-in libraries and examples](DOCS/GETTING_STARTED.md) and
  [VS Code extension](k-vscode/README.md)

## Development

```sh
npm test
npm run test:backends
npm --prefix k-vscode test
```

See the [test guide](tests/README.md) for suite coverage and release
checks, and [CHANGELOG.md](CHANGELOG.md) for release history.
