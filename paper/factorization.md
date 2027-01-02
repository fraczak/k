# Factoring Polymorphic K Relations into Closed Computations and Structural Transducers

[Read the paper](factorization.pdf) · [LaTeX source](factorization.tex) · [Bibliography](factorization.bib)

The paper shows how to compile a transformation before its input schema
is known. A reader and a writer adapt the serialized input and output
to a single compiled computation. The running example, `nth`, selects
an element from a list without inspecting the element itself.

## Build the paper

From the repository root, run the following commands with pdfLaTeX
and BibTeX from a standard TeX Live installation. The build works
offline and does not require Node.js or the K compiler.

```sh
make -B -C paper factorization.pdf
pdfinfo paper/factorization.pdf
pdffonts paper/factorization.pdf
```

The paper uses the standard `article` class, `amsthm` for theorems and
proofs, and `natbib` with the `plainnat` bibliography style. TeX Live
provides the class, packages and style. To build the paper separately,
copy `factorization.tex` and `factorization.bib` into the same directory
and run these commands there.

```sh
pdflatex factorization.tex
bibtex factorization
pdflatex factorization.tex
pdflatex factorization.tex
```

## Reproduce the implementation checks

Section 8 describes the K implementation at
[revision `1119d5b`](https://github.com/fraczak/k/tree/1119d5bd411aeb0cb52f19b9a48a75347250b59d).
Run the checks from the repository root with Node.js 22 or later,
the project dependencies, generated parsers and Clang.

The [example checker](check-factorization.mjs) extracts `nth` and `copies`
from the manuscript. It checks the printed payloads and offsets, recoding
after unification, and every subset of up to six independent open product
nodes. It checks that two calls to one instance of `pick` can return values
with different patterns. For the two lists in Section 8 it compares the
prepared inputs, reloads both grammar pairs and compares the closed
factors. For each of kTVM and uVM it runs
the same native executable and the same import-free WebAssembly module
on lists of bits and lists of units.

For the closed identity on `D = <{} 0, {} 1>`, the checker sends tag `1`
first under the canonical header (one payload bit) and then under
`<{} 1, ...>` (no payload bits). Both calls must return the canonical frame
with payload `1` and allocate zero handles. A final call sends tag `0` under
the canonical header. The checker compares complete outputs and rule and
handle counts across native and WebAssembly targets. The native trace
also reports `precompiled=1` for the canonical calls and `precompiled=0`
for the singleton and both polymorphic `nth` calls.

```sh
node paper/check-factorization.mjs
node tests/test-factorization-recursive.mjs
node tests/test-factorization-executable.mjs
node tests/test-factorization-order.mjs
```

The [recursive suite](../tests/test-factorization-recursive.mjs)
checks 26,766 calls across 11 relations using 9,447
distinct frames over 364 patterns. Each call counts once across all
engines. The 20,245 successes and 6,521 `undefined` outcomes exclude four
rejected inputs and one open terminal tested separately. The reference
interpreter runs the closed factor at depth 128. For both standalone
Wasm builds per relation, the compiler optimizes the kTVM module before
passing the generated C to Clang at `-O0`. The paper checker and the
[executable suite](../tests/test-factorization-executable.mjs) use the
default optimization levels. The latter compiles eight fixtures on both
engines for native and Wasm and checks malformed frames and incompatible
patterns. The [order suite](../tests/test-factorization-order.mjs) compares
source and closed execution at depths 0 through 64. A step quota bounds
the kTVM runs on pending examples. Divergence follows from the argument
in Section 5.

To inspect the three exported files for each layout, extract the first
listing and use its pattern definitions.

```sh
out=$(mktemp -d)
awk '/^\\begin\{Kcode\}/ {copy=1; next} /^\\end\{Kcode\}/ {exit} copy' \
  paper/factorization.tex > "$out/nth.k"
echo nth >> "$out/nth.k"
defs=$(sed '/^nth =/,$d' "$out/nth.k")
node factorization/cli.mjs -o "$out/bits" \
  --input-pattern "$defs ?{index[] n, list[<{} 0, {} 1>] xs}" "$out/nth.k"
node factorization/cli.mjs -o "$out/units" \
  --input-pattern "$defs ?{index[] n, list[{}] xs}" "$out/nth.k"
cmp "$out/bits/factor.kir.json" "$out/units/factor.kir.json"
```

## Check the proof boundaries

With Lean 4.19 and Clang, use the same directories to check the exported
productions and the C runtime's grouped tables for the two bindings.
If Lean's bundled Clang takes precedence on `PATH`, set `CLANG` to the
path of the system Clang.

```sh
for layout in bits units; do
  ./formal/check-grammars.sh --artifacts "$out/$layout"
  ./formal/check-grammars.sh --c --artifacts "$out/$layout"
done
./formal/check-patterns.sh --c
./formal/check-grammars.sh --c
```

The [pattern checks](../DOCS/PATTERN_OPERATIONS.md#verification) cover
unification, minimization and canonical order. The [grammar checks](../factorization/README.md#mechanized-checks)
relate the instruction words to the wire traversals. The `--c` checks
for these bindings cover the tables built by the runtime. The executable
suite compares results from the precomputed tables with the JavaScript
reference implementation. The output proof
assumes a compatible closed result, including the roles of its handles.
The transport argument in Section 5 explains why a structural relation
preserves those roles. Concrete C traces and the following 25 bounded
memory checks with CBMC 6.11 complement these proofs. A proof covering
all executions of generated native code and Wasm remains open.

```sh
./formal/check-memory.sh
```
