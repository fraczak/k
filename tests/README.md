# Tests

Run commands below from the repository root after `npm install`.
Use Node.js 22+ for development: browser verification uses the global WebSocket
client. The source parser and runtime can run without a browser.

The quick and full runners list correctness suites that exceed two seconds.
These wall-clock timings include startup and compilation and depend on the
machine and worker count. Reuse compiled fixtures when testing multiple inputs.

## Suite commands

| Command | Coverage |
| --- | --- |
| `npm test` | Quick checks for the runtime, patterns, derivation, hashes, objects, codecs, shared conformance fixtures, selected libraries, kVM, kTVM and uVM |
| `npm run test:full` | All quick checks plus arithmetic, library, compiler, host integration, REPL, browser, shell, paper and documentation suites |
| `npm run conformance` | Shared source/object/KIR-P fixtures |
| `npm run test:wasm` | Wasm runtime/lowering and backend shell integration |
| `npm run test:llvm` | LLVM runtime/lowering, field-layout regression, shell integration, and shared fixtures |
| `npm run test:backends` | Both backend suites |
| `npm --prefix k-vscode test` | Editor grammar, expression backgrounds, and symbol navigation |
| `node harness/experiments/handles/run.mjs` | [Representation experiment](../harness/experiments/handles/README.md) with polymorphic selection, explicit conversions and live calls. Run separately from the quick checks. |
| `node harness/experiments/factorization/run.mjs` | [Factorization benchmark](../harness/experiments/factorization/README.md) with preparation, closed execution, restoration and end-to-end measurements. Run separately. |
| `node tests/test-factorization.mjs` | [Closed factor and wire transformations](../factorization/README.md) checked against K, kVM and kTVM, plus direct round trips with widened tags and 20,000-step inputs in the quick checks |
| `node tests/test-factorization-grammars.mjs` | [Simple grammars](../factorization/README.md#simple-functions) checked by running serialized rules and comparing action words for both transformations |
| `node tests/test-factorization-artifacts.mjs` | [Three-file export](../factorization/README.md#export-three-artifacts), CLI and API reload, binding guards, zero-bit words, dead alternatives and escaped labels |
| `node tests/test-factorization-executable.mjs` | [Standalone layout](../factorization/README.md#standalone-execution) on native and Wasm kTVM and uVM. Checks both grammar counts, handle counts, independent execution, malformed input, deep values, open rows, Unicode labels and canonical numbering in the fixed input guard and output header. Full checks only. |
| `node tests/test-factorization-native.mjs` | [Native grammars](../factorization/README.md#native-grammars) compared with the interpreter for packed suffixes, rejected words, deep stacks, and both transformations across all five engines. Full checks only. Requires a C11 compiler and Node-API headers. |
| `./formal/check-grammars.sh` | [Lean checks](../factorization/README.md#mechanized-checks) of pattern-directed grammar generation, preprocessing, restoration, shared-port round trips, handle lookup and compilation to numeric blocks. Accepts `--artifacts directory` for a saved pair or a K program and effective input pattern. Requires Lean 4.19 and the generated K parsers. |
| `./formal/check-grammars.sh --c` | [Standalone C boundary](../factorization/README.md#checking-the-standalone-c-boundary) checked against Lean. Imports handle loops with Clang, validates the C binding, exact output header and generated rule tables, and replays 14 C observations, including six cached product visits with [builder edit replay](../formal/CRuleReplay.lean), rehashing and vector growth. The same optional arguments select a single binding for table checks. |
| `node tests/test-factorization-order.mjs` | Finite unfolding, choice and product order, canonical names and JSON round trips in the quick checks |
| `node tests/test-factorization-recursive.mjs` | [Recursive K examples](fixtures/factorization-recursive.k) over chains, trees and pairs with open unions, extra fields and shared variables. Compares K, the direct factor, kTVM with and without optimization, kVM (JS and Wasm), uVM (Wasm) and both standalone Wasm executables. Full checks only. |
| `node tests/test-factorization-library.mjs` | Compile each serialized `lib/generic.k` plan for all four targets and run the same `reverse` on two layouts. Full checks only. |
| `node factorization/check-products.mjs` | [Product envelopes](../factorization/PRODUCTS.md) in the interpreter and the factor, including shared nodes, unused alternatives and closure of visited open products. Run separately with `lean formal/ProductEnvelope.lean`. |
| `node tests/test-foreign-context.mjs` | [Foreign binding context](../foreign/README.md) fixtures and semantic model, included in the quick checks |
| `node tests/test-paper-examples.mjs` | Publication examples, including canonical hashes and the half adder |
| `node tests/test-doc-examples.mjs` | Textual value pipelines and JavaScript example, selected README, REPL, compiler, live uVM, kTVM, wire and codec examples |
| `node tests/code-derivation/product-envelope.mjs` | [Product envelopes](../DOCS/PRODUCT_ENVELOPES.md) across composition, shared nodes, recursive lists and explicit open headers. Included in the quick checks. |
| `node tests/code-derivation/pattern-operations.mjs` | [Structural patterns](../DOCS/PATTERN_OPERATIONS.md), sharing, cyclic graphs, contradictions and UTF-8 order in the quick checks |
| `node tests/code-derivation/pattern-model.mjs --exhaustive` | Independent comparison of the three operations on all 573,049 pairs with at most two nodes per operand over two labels. The quick checks run the one-label case. |
| `lean formal/ProductEnvelope.lean` | Conditional preservation of closed products at visited positions and availability of projected fields |
| `./formal/check-patterns.sh` | [Lean proofs](../DOCS/PATTERN_OPERATIONS.md#verification) of structural unification, minimization, canonical order, joint binding and preservation of value membership. Includes the product envelope proof. |
| `./formal/check-patterns.sh --c` | [C unifier](../DOCS/PATTERN_OPERATIONS.md#checking-the-c-unifier) and [native arena](../DOCS/PATTERN_OPERATIONS.md#checking-c-memory-operations) checked with Clang and Lean. Includes parser allocation and writes, local target resolution, rule interning, interleaved builder stores and transfer to the parser heap, product visit coverage, native stack and cache replay, and the worklist proof of principal unification or rejection. Checks 47 targeted cases, including minimization and canonical header bits, by default. Supply two K patterns for a single pair or `--small` for 3,721 ordered pairs. Requires the generated K parsers. |
| `./formal/check-memory.sh` | [Native and symbolic C memory checks](../DOCS/PATTERN_OPERATIONS.md#checking-c-memory-operations) for the two-pass parser, rule collisions, rehashing and recursive construction, native visit rejection, deep recursion, grammar frame growth and dispatch, cache guards and recursive returns, representative forest, edge scan, pending aliases, label identity, worklist order, late rejection, class arrays, numbering, header bits, native allocation and vector growth. Uses Clang, Node and CBMC 6.11.0. |
| [Lean check](../DOCS/SEMANTICS.md#mechanically-checked-results) | Abstract control lowering and the fixed-width uVM value layout |
| [Protocol checks](../harness/experiments/synchronization/README.md#provider-protocols) | Standalone Lean model, K and kTVM transition table, and finite scheduling examples |
| `npm run test:package -- /path/to/installed/@fraczak/k` | Packed installation, API, command help, codec pipeline, objects, and all six standalone engine and target combinations |

`npm publish` and `npm publish --dry-run` run `npm run prepare` before
`npm test` in `prepublishOnly`. This regenerates both parsers even when a
checkout still contains generated files from an earlier release.

The quick run fails after 55 seconds to leave time for npm startup and
cleanup. The full run has no runner time limit. CI runs it on pushes and
pull requests, followed by the separate backend, editor and installed-package
checks. Run Lean separately.

The main runner starts the longest suites early and runs up to four suites in
separate processes, limited by available CPU parallelism. It reports each suite's
output and duration together and stops starting new suites after a failure.
Append `-- --jobs 1` to either command to run one suite at a time with live output.

Within `test-factorization-executable.mjs`, up to eight builds run concurrently,
limited by available CPU parallelism. Each fixture runs both compiler CLIs for
native and Wasm with their default optimization settings. Separate Node workers
let V8 reuse the bundled Wasm compiler while keeping each build's arguments
and output files independent.

The full suite's browser tests build `repl.html` and perform headless
verification if Chromium is found. Without Chromium, that browser execution
portion is skipped. The quick uVM provider checks use `CLANG`, `CC` or
`clang` to compile C11. LLVM execution checks require Clang. Individual optional
checks report skips when their toolchain is unavailable.
The package smoke test requires Clang for the native standalone builds.

The packed scanner test in `ktvm/test-ktvm.mjs` compares aligned end
offsets with an independent enumeration of the payload languages.
It covers 900 two-node layouts and all 31 bit strings of length at most
four, including incomplete values and zero-bit recursion.

## Papers and reproduction

Run `make -C paper pdf` to build all three manuscripts with pdfLaTeX.
`node tests/test-paper-examples.mjs` extracts examples from the K language
paper. The documentation suite runs both reverse listings in the kTVM
specification. `node paper/replay-diagnostic.mjs` exercises late failure
in the transducer machine.

For the uVM paper, run `node harness/experiments/uvm-fusion.mjs` to check
the opening listing and compare the three adder configurations. Run
`node harness/experiments/uvm-guarded-ieee.mjs` for the binary64 provider.
These [experiments](../harness/experiments/README.md) run separately
from `npm test`. Timings depend on the host.

## Registration and organization

Root suites are explicitly registered in
[scripts/run-tests.mjs](../scripts/run-tests.mjs). Register each suite once.
Keep `quickTests` small enough to finish within a minute on a single worker.
Files ending in `.mjs` under [code-derivation/](code-derivation/) are discovered
automatically. The compact `core.mjs` table groups the elementary derivation
cases; shared helpers live outside the discovered directory.

| Area | Representative suites |
| --- | --- |
| Templates and routing | `test-named-patterns.mjs` |
| Derivation and envelope propagation | `code-derivation/` |
| Canonical identities | `test-hash-normalization.mjs` (including code fingerprints), `test-hash-fuzz.mjs` |
| Wire values and codecs | `test-textual-values.mjs`, `test-codecs.mjs`, `test-deep-wire-value.mjs`, `test-structural-values.mjs`, `test-trusted-wire.mjs` |
| Objects and portable export | `test-k-object.mjs`, `test-kir.mjs`, `test-validate-object.mjs` |
| Factoring polymorphic relations | `test-factorization.mjs`, `test-factorization-grammars.mjs`, `test-factorization-artifacts.mjs`, `test-factorization-native.mjs`, `test-factorization-executable.mjs`, `test-factorization-order.mjs`, `test-factorization-recursive.mjs`, `test-factorization-library.mjs` |
| Arithmetic benchmark compilation | `test-benchmark.mjs` checks IEEE imports and LLVM tail-call compaction on the benchmark's factorial program |
| Interactive state and browser UI | `test-repl.mjs`, `test-repl-html.mjs`, `test-tree-view.mjs` |
| Execution layers | `test-kvm.mjs`, `test-kvm-polymorphic.mjs`, `ktvm/test-ktvm.mjs`, `ktvm/test-conformance.mjs`, `ktvm/test-optimize.mjs`, `ktvm/wasm/test-wasm.mjs`, `ktvm/llvm/test-llvm.mjs`, `test-uvm.mjs`, `test-polymorphic-boundary.mjs`, `test-polymorphic-tdd.mjs`, `test-uvm-wire-providers.mjs`, `test-uvm-live-session.mjs`, `test-uvm-live.mjs`, `test-uvm-live-device.mjs`, `test-uvm-live-polymorphic.mjs`, `test-uvm-cpu-images.mjs` |
| Libraries | `test-generic.mjs`, `test-integer.mjs`, `test-ieee.mjs`, `test-djson.mjs`, `test-lib.mjs`, and example suites (`test-arithmetics.mjs`, `test-poly.mjs`, `test-ieee-arithmetic.mjs`, `test-djson-methods.mjs`) |
| JSON text parsing | `test-parse-json.mjs`: RFC 8259 grammar, Unicode escapes, binary64 rounding, Wasm, and CLI |

`test-hash-fuzz.mjs` uses a deterministic generator to check renaming and
definition-order invariance; it is not a general cryptographic collision test.

The [conformance fixtures](../conformance/) provide programs, input values,
expected values, and case descriptions reused by supported execution paths.
A rendered payload alone can hide envelope differences, so keep pattern
comparisons when checking structural correctness.

Arithmetic tests share CLI setup in `helpers/cli.mjs` and compare numerical
results with BigInt. The division matrix reuses one UVM Wasm runner per
projection for its ten operand pairs. Separate `k.mjs` cases cover both
projections with literal power-of-two and general divisors. The dedicated
codec and shell suites cover the codec command-line boundary.

## Adding coverage

Use assertions for expected values, schemas, and failures. Register a new
root suite explicitly, or add a derivation case in the discovered directory.
Run the main suite and the relevant backend/editor checks. Grammar edits also
require `npm run prepare`; generated parser files should not be hand-edited.
