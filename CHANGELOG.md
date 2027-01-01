# Changelog

All notable changes to this project will be documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).
This project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [12.0.1] — 2027-01-01

- Marshal polymorphic kVM Wasm carrier words directly and reuse immutable
  subpatterns. Restore arena allocations after failed calls and traps.
- Keep cached schema descriptors immutable and preserve the ability to
  specialize and factor a loaded object after evaluating it.
- Trampoline tail calls in the converged JavaScript evaluator and defer
  compiler imports for read-only object commands.
- Resolve pending kTVM match guards inline. Exact step quotas may differ
  from earlier releases.

## [12.0.0] — 2026-12-31 — Standalone compilation by factorization

- **Breaking change.** `ktvm-compile` and `uvm-compile` now produce a single
  [factored executable](DOCS/STANDALONE.md#ktvm-and-uvm-executables)
  for both closed and polymorphic signatures. Run the new native programs
  directly on wire envelopes, without `k-native-run` or a contract file.
  Use `k-wasm-run` or the common `k_*` exports for new Wasm modules.
  Both commands accept compatible envelopes by default. Use
  `--input-pattern` to require a specific closed layout. Kernel embedding
  APIs and the kVM command retain their existing interfaces.
- Add [`k-factorize`](factorization/README.md#export-three-artifacts) to
  export the monomorphic KIR-P factor and the input and output grammars
  as `factor.kir.json`, `input.cfg` and `output.cfg`.
- Separate [pattern unification, minimization and canonical ordering](DOCS/PATTERN_OPERATIONS.md).
  Preserve shared variables across both ports and keep each loaded
  object's type definitions independent.
- Precompute both grammars for closed signatures when the input header
  matches exactly. Reuse the uVM Wasm split cache across invocations.
- Fix symlinked CLI entry points, uVM continuation handling, kTVM kernel
  splitting and LLVM lowering. Use the same specialized kVM program in
  the Wasm and LLVM arithmetic benchmarks.
- Regenerate both parsers before running the npm publication checks.

## [11.0.0] — 2026-12-27 — Product envelopes and polymorphic compilation

- **Breaking change.** [Enveloped values](DOCS/PRODUCT_ENVELOPES.md) close
  every product reached by the payload before binding, including when
  the supplied header is open. Missing required fields cause a type error
  before ordered choice. Unvisited product nodes remain refinable. The
  wire format is unchanged. Rebuild version 2 polymorphic Wasm modules
  and native sidecars with their kernels. Version 3 uses direct fields.

- **Breaking change.** In [textual K values](DOCS/TEXTUAL_VALUES.md),
  `"hello"` now constructs a Unicode `string[]`. Write `hello` or `'hello'`
  for a unit variant. `k-print` and the JavaScript `printValue` API use
  the same notation. K relation source and the binary format are unchanged.

- Add an experimental [factorization API](factorization/README.md) for
  compiling a polymorphic relation once and adapting each incoming
  envelope. Compare kVM, kTVM and uVM against the reference interpreter.
- Preserve input bindings under unselected output tags in the interpreter
  and compiled execution. Keep open unions refinable during specialization.
- Fix kTVM handling of internal tags and pending guards on recursive calls.
- Document [foreign binding contexts](DOCS/FOREIGN_RELATIONS_DESIGN.md)
  and [provider protocols](foreign/README.md).
- Run quick checks on `npm test` and before publication. Run the full suite
  with `npm run test:full` and in CI.

## [10.0.0] — 2026-12-14 — uVM embedding and binary64 wire layout

- **Breaking change.** The `float64[]` fields `sign`, `exponent` and `fraction`
  become `0_sign`, `1_exp11` and `2_fraction`. The exponent and fraction now
  use two-digit labels in most-significant-bit order. This also changes the
  numeric schemas in the JSON codecs. Rebuild dependent K artifacts and
  re-encode stored frames that use the old schemas.

- Add uVM embedding APIs for optional closed-wire providers and required
  live imports, with request-scoped resource ownership, suspension and
  cancellation. Support trusted wire ingress for hosted calls and direct
  Wasm polymorphic carriers.
- Add CPU image transforms, PNG bindings and guarded binary64 multiplication.
- Add the [uVM paper](paper/uvm.pdf) and document the proposed
  [foreign binding context and resource write contracts](DOCS/FOREIGN_RELATIONS_DESIGN.md).

## [9.4.0] — 2026-12-09 — Trusted Wire Ingress

- Add `--trusted` (`{ trusted: true }`) wire-ingress mode across `k`, `k-vm`,
  `k-wasm`, `k-wasm-run`, `k-llvm`, `k-native-run`, standalone native binaries,
  `k-print`, `k-show`, and codec `--print` commands, keeping full `safe` payload
  validation as the default.
- Preserve `EOF` checks and `pattern[]` header / contract verification in both
  modes while skipping upfront payload scanning in `trusted` mode, enabling
  $O(1)$ lazy span ingress in UVM (`UVM_SPAN_LAZY_END`, proved disjoint from
  concrete input bit offsets in [formal/UVM.lean](formal/UVM.lean)), $O(1)$
  fixed-width framing in kTVM, and deferred opaque spans in the polymorphic
  handle adapter.
- Elide redundant `uvm_kin_init` and `drain_guard` payload scans on unused
  inputs in fused UVM `@kernel`s.
- Document the `safe` vs. `trusted` boundary contract and per-engine behavior in
  [WIRE_FORMAT.md](codecs/WIRE_FORMAT.md#ingress-validation-safe-and-trusted-modes)
  and [STANDALONE.md](DOCS/STANDALONE.md#safe-and-trusted-wire-ingress), link
  published papers in [README.md](README.md), and reuse UVM Wasm runners in the
  division arithmetic suite.

## [9.3.0] — 2026-12-06 — Polymorphic Relation Compilation

- Compile supported polymorphic relations once for kVM, kTVM, and UVM, then
  bind each input wire envelope at execution time. Wasm artifacts embed the
  relation contract for `k-wasm-run`. Native artifacts built with `--polymorphic`
  carry a companion contract file for the new `k-native-run` command.
- Use the shared wire adapter in `k` and both REPLs. The terminal and web REPLs
  reuse compiled Wasm kernels when compatible input schemas change.
- Preserve field absence in open product envelopes so an ordered alternative
  can handle a failed projection. Report a type error for incompatible closed
  input envelopes.
- Document [standalone usage](DOCS/STANDALONE.md) and the
  polymorphic execution model in the [UVM paper](paper/uvm.tex).

## [9.2.0] — 2026-12-04 — UVM and Standalone Compilers

- Add UVM with a shared C11 emitter for native and WebAssembly execution.
  Use `uvm-wasm` by default in the `k` command and both REPLs, with the same
  bundled WebAssembly compiler on Node.js and in the browser.
- Add `kvm-compile`, `ktvm-compile`, and `uvm-compile`. Each builds a native
  executable by default and accepts `--target=wasm` for WebAssembly.
- Validate UVM wire headers against the compiled input layout and use canonical
  UTF-8 field order in UVM and native kTVM.
- Preserve branch-local channel schemas, wait for every barrier guard, and drain
  the remaining input schema after fused kernels consume a prefix.
- Preserve literal labels in the type system, codecs, evaluator, and optimizer.
  Reject duplicate field mappings in kTVM multiplexer instructions.
- Run the full test suite with bounded parallelism. Use `npm test -- --jobs 1`
  for a serial run.
- Document the [standalone compilers](DOCS/STANDALONE.md) and
  [verification scope](DOCS/SEMANTICS.md). Check the quickstart and standalone
  examples in the test suite.

## [9.1.1] — 2026-11-29 — LLVM Runtime and Wire Fixes

- Keep retained values valid when the LLVM kVM tail-call compaction arena grows.
- Report native kVM failures on stderr and give codec users a clear error when
  stdin contains no k-wire data.
- Fix k-wire bit reads at offsets of 2³¹ bits and above.

## [9.1.0] — 2026-11-29 — Runtime Improvements and Published kTVM Paper

- Reuse LLVM arena blocks after same-block rollback in kVM, reducing repeated allocation.
- Forward validated wire for proven kVM WebAssembly identities and validate kTVM
  WebAssembly input in its existing channel buffer.
- Document the current kTVM implementation, schema derivatives, prime decomposition,
  specialization paths, and backend trade-offs in the reviewed compiler paper.
- Publish [kTVM: A Packed-Wire Execution Model and Compiler for K](https://zenodo.org/records/24653605)
  and link the preprint, PDF, and LaTeX source from the README.
- Add reproducible compiler performance baselines and update profiling tools and documentation.

## [9.0.0] — 2026-11-26 — kTVM Packed-Wire Transducer VM, Wasm & LLVM Backends, and PKIR Removal

- **Breaking Changes (PKIR Removal)**:
  - Remove the experimental PKIR layer (`pkir.mjs`, `access-table.mjs`, `DOCS/POLYMORPHIC_IR.md`, `tests/test-pkir.mjs`, `tests/test-access-table.mjs`) now that all execution backends (JS, kVM Wasm/LLVM, and kTVM JS/Wasm/LLVM) are natively polymorphic.
  - Remove `--pkir`, `.pkir` input handling, `:pkir`, `:engine pkir`, `usePKIR`, and `compile*FromPKIR` APIs across `backend-api.mjs`, `backends/wasm/`, `backends/llvm/`, `repl.mjs`, `browser/repl-browser.mjs`, `scripts/build-repl-html.mjs`, `package.json`, and `scripts/perf-*.mjs`.
- **kTVM Packed-Wire Transducer VM (`ktvm/`)**:
  - Introduce the standalone **kTVM** (`kTVM-P` / `kTVM`, `format: "k-tvm"`, v0.1) streaming pushdown transducer VM executing k relations directly over unmodified prefix-free `k-wire` bitstreams without materializing heap value trees.
  - Implement core IR, `.ktvmp`/`.ktvm` DSL parser/printer, JSON serialization, Moore schema minimization, static validator (SPSC linearity, dual `(prodSchema, consSchema)` checking, DAG acyclicity, and table-to-CFG bisimulation verification), boundary envelope specializer (`specializeKTVM`), `KIR-P → kTVM-P` lowering (`lower-kir.mjs`), and strictly iterative `BitDeque` reference VM (`vm.mjs`, `wire.mjs`).
  - Add verified `kTVM → kTVM` optimization pipeline (`ktvm/optimize/`): procedure deforestation, entry-guard `spec → switch` compilation, bounded short-bit unfolding, strict accumulator settlement (`after %tok`), CPS symbolic kernel fusion, TMC streaming with register/LIFO virtual-stack promotion, and L1-budgeted (64 KiB) SWAR bit-chunk/stack-chunk/FSM table synthesis via Howard's MWTR criterion.
- **kTVM WebAssembly & Native C/LLVM Backends (`ktvm/wasm/`, `ktvm/llvm/`)**:
  - Add `ktvm/wasm/` lowering concrete `kTVM` modules to validated `.wasm` binaries via WABT with zero JS tree marshaling at the wire boundary, reusable `<= 128b`-inline + segmented-slab `BitDeque` buffers, slab freelist reclamation, and static table data segments.
  - Add `ktvm/llvm/` lowering concrete `kTVM` modules to C99 compiled with `clang -O3` into standalone wire-to-wire native executables (register-cached fixed-width/self-looping DPDA, zero-`memset` inline-channel node slabs, eager `const_unit`/`wrap`/`splice` lowering, and batched slab reclamation).
  - Integrate `ktvm-wasm` into the terminal and browser REPLs (`--ktvm`, `:ktvm`, `:engine ktvm`, and interactive 3-way badge cycling `wasm → ktvm → js`), and add `ktvm`, `ktvm-wasm`, and `ktvm-llvm` lanes to `harness/cli.mjs` and the five `ktvm/` test suites to `npm test`.
- **Documentation & Packaging**:
  - Add [DOCS/KTVM_SPEC.md](DOCS/KTVM_SPEC.md) and the [kVM and kTVM comparison](DOCS/archive/KVM_VS_KTVM_COMPARATIVE_STUDY.md), document all execution backends and usage in [README.md](README.md), and update all architecture, REPL, file-format, backend, and test guides.
  - Tighten `.npmignore` (exclude `experiments/`, `DOCS/*.pdf`, `DOCS/ktvm-explainer.*`) and verify packed `ktvm/wasm/runtime.wat`, `ktvm/llvm/runtime.h`, and end-to-end kTVM Wasm execution in `scripts/test-package.mjs`.

## [8.9.0] — 2026-11-22 — Canonical Empty-Bit Zero Representation and BigInt-Free Integer Codec

- **Canonical Zero Representation (`{}|_` / `{}|_|+`)**:
  - Represent canonical unsigned zero in `bits[]` as empty `{}` tagged with `_` (`{}|_`) and signed zero in `int[]` as `{}|_|+` (`{"+":{"_":{}}}`), eliminating the redundant `'0'` bit tag across `lib/integer.k`, `lib/generic.k` (`trim_bits`), `lib/ieee.k`, `lib/djson.k`, and `codecs/djson.mjs` (`indexToBitPath(0) => []`).
  - Clean up `lib/*.k` formatting and internal helpers (`f64_trim_msb`, `dj_lsb_to_msb`, `dj_next_index`, `dj_pack_list`, `dj_parse_expect_val`).
- **BigInt-Free Integer Codec (`codecs/int.mjs`)**:
  - Replace `BigInt` parsing and printing in `codecs/int.mjs` with direct 20-bit-chunk conversion over base-10^9 limbs (`decimalToBits` and `printSingleInt`), validating bit tags and `_` leaf structure strictly.
- **Benchmarks & Tests**:
  - Add `scripts/perf-bigint-compare.mjs` for end-to-end decimal parse, consecutive squaring, and decimal print comparisons between JS `BigInt` and K backends (`llvm`, `llvm-pkir`, `wasm`, `pkir`, `kvm`, `js`).
  - Update `tests/test-generic.mjs`, `tests/test-structural-values.mjs`, and `tests/test-repl.mjs` for the canonical zero representation and refreshed `parse_json` content hash.

## [8.8.0] — 2026-11-13 — Standard Library Consolidation, Tail-Recursive Conventions, and Plain Dependency Comments

- **Standard Library Consolidation (`lib/`)**:
  - Reorganize standard library modules into four focused files (`lib/generic.k`, `lib/integer.k`, `lib/ieee.k`, `lib/djson.k`), replacing `lib/bit.k`, `lib/bits.k`, `lib/arithmetics.k`, `lib/list.k`, `lib/btrie.k`, and `lib/string.k`.
  - Make `lib/integer.k` completely self-contained with zero dependencies (defines `bit[]` and `bits[]` locally alongside arbitrary-precision signed integer arithmetic, Karatsuba `times`, `divmod`, `div`, `mod`, `gcd`, and `lcm`).
  - Rename `parseJson` to `parse_json` in `lib/djson.k` and align helper names and signatures across `lib/`.
  - Enforce uniform style and correctness conventions across all `lib/` modules: every `?`-suffixed relation is an identity filter (`?X -> ?X`), all recursive loops are strictly tail-recursive, internal helpers use `_`-prefixed names, discarded fields use descriptive `_<field>` labels, and redundant `()` compositions are removed.
  - Add dedicated per-library specification test suites (`tests/test-generic.mjs`, `tests/test-integer.mjs`, `tests/test-ieee.mjs`, `tests/test-djson.mjs`) and update browser REPL (`scripts/build-repl-html.mjs`), example files, and `k-vscode` tests.
- **Plain Comment Handling & Library Isolation**:
  - Remove `parseHeaderDirectives` and `parseHeaderUses` from `canonical-pattern.mjs`, `object.mjs`, `backend-api.mjs`, and `backends/llvm/src/cli.mjs` so `# --lib ...` comments are never parsed specially and remain strictly ordinary K comments across tests, scripts, and integration pipelines.
  - Strengthen scope binding and transitive library pattern forwarding in `index.mjs`, `compiler.mjs`, `canonical-pattern.mjs`, and `object.mjs`, including `--use` redefinition warnings and expanded coverage in `tests/test-library-isolation.mjs`.
- **Example Cleanup & Browser REPL Documentation**:
  - Remove obsolete `Examples/arithmetics.k` (superseded by `lib/integer.k`) and unused `Examples/esc.k`.
  - Include `Examples/nat.k` in the browser REPL VFS alongside the remaining examples and update the `repl.html` dropdown and Help reference.
- **Documentation Cleanup**:
  - Update `README.md`, `AGENTS.md`, `DOCS/CODECS.md`, `DOCS/FILE_FORMATS.md`, `DOCS/GETTING_STARTED.md`, `DOCS/PATTERNS.md`, `DOCS/REPL.md`, `objects/README.md`, and `tests/README.md` for the consolidated `lib/` structure, plain dependency comment convention, valid CLI pipelines, and fixed internal anchor links.

## [8.7.1] — 2026-11-08 — Content-Addressable Library Isolation and Scope Binding Fixes

- **Strict Content-Addressable Library Isolation**:
  - Loading a library with `--lib` makes relations and pattern templates available in memory strictly by their `@<hash>`. Friendly names (aliases recorded in library metadata) never enter compilation scope by default.
  - Fix unintended leakage of friendly names into compilation scope when importing libraries.
- **Explicit Scope Binding (`--use`)**:
  - Friendly names or aliases enter compilation scope only when explicitly requested via `--use <spec>` on the CLI or `useSpecs` in the API.
  - Preserve exact 1-to-1 source line numbers in diagnostics and AST nodes without synthetic text preambles.
- **Eliminate Symbol Renaming Across `lib/` Modules**:
  - Remove all `libname:localname` aliasing colons across `lib/*.k` header comments and bodies (`inc_bits`, `list_size`, etc.).
  - Allow standard libraries to load cleanly in the REPL (`:load`) when prerequisites are loaded in order, with zero aliasing magic.
- **Library Isolation Test Suite**:
  - Add `tests/test-library-isolation.mjs` verifying relation and pattern template isolation, hash-only access, explicit `--use`, exact line numbers, and sequential REPL `:load`.

## [8.7.0] — 2026-11-07 — Standard Library Modularization and In-Memory Library Loading

- **Standard Library Modularization into `lib/`**:
  - Reorganize core library modules from `Examples/` into a dedicated `lib/` directory:
    - `lib/bit.k`: Basic bit, boolean, and ternary ordering schemas (`bit[]`, `bool[]`, `order[]`).
    - `lib/bits.k`: Arbitrary-width bit sequences and 8-bit bytes (`bits[]`, `byte[]`).
    - `lib/arithmetics.k`: Arbitrary-precision signed integers (`int[]`) and arithmetic relations.
    - `lib/list.k`: Parametric linked lists (`list[X]`).
    - `lib/btrie.k`: Parametric binary tries and optional values (`opt[V]`, `btrie[V]`).
    - `lib/string.k`: ASCII bytes, Unicode codepoints, and strings (`ascii[]`, `unicode[]`, `string[]`).
    - `lib/ieee.k`: Binary64 IEEE 754 float types and conversion (`float64[]`).
    - `lib/djson.k`: Universal dynamic JSON schema and RFC 8259 parser (`djson[]`).
  - Remove all hardcoded content hashes (`@hash`) from standard library source files.
- **In-Memory Library Loading & Dependency Comments (`# --lib ... --use ...`)**:
  - Add leading `# --lib <dependency> --use <specs>` header comments to document library dependencies and symbol usage at the top of `.k` files without hardcoded hashes.
  - `# --lib` lines remain strictly human-readable comments (never synthesized as text preambles), preserving exact 1-to-1 source line numbers in diagnostics, AST nodes, and warnings.
  - `--lib <dependency.klib>` makes library relations and patterns available in memory indexed strictly by their content hashes (`@hash`); friendly names are never in scope by default.
  - `--use <spec>` explicitly brings requested friendly names or aliases into compilation scope in memory without modifying source text or line numbers.
- **Toolchain & REPL Integration**:
  - Pass `--lib` and `--use` directly into compiler options across `compileLibrary`, `compileObject`, `k.mjs`, `kvm.mjs`, LLVM, and Wasm backends.
  - REPL `:load` brings session library definitions into scope ambiently in memory.
  - Update all benchmarks, test harnesses, documentation, and shell pipelines to use `lib/` modules.

## [8.6.1] — 2026-11-04 — REPL `:all-patterns` and Shared-Graph Boundary Pattern Printing

- **REPL `:all-patterns` (alias `:all-pat`)**:
  - Add `:all-patterns` / `:all-pat` to list all canonical patterns keyed by
    hash — including patterns derived from relation definitions without named
    aliases — along with any aliases and their routing bindings
    (`-- p[X] = @[X,(...)], q[ZZZ] = @[ZZZ,ZZZ]`).
- **Canonical `:pat` Display**:
  - Update `:pat <name>` to always display the canonicalized pattern body with
    the alias's routing arguments (`aliasArgs`) substituted via
    `instantiateCanonicalFilter`.
- **Shared-Graph `:rel` Boundary Pattern Rendering & Default `max-pat-length`**:
  - When neither boundary pattern exceeds `max-pat-length`, `:rel <name>` prints
    the input and output boundary patterns from a single shared pattern graph
    (`patterns2filters`) so shared nodes reuse knot variables across input and
    output (e.g., `ww = ?<{}=X1 x, X1 y, X0 z>=X0 () ?X0;`).
  - When either boundary pattern exceeds `max-pat-length`, render both boundary
    patterns (unless a bare wildcard `?(...)` or bare open variable `?X0`) as
    standalone canonical `@hash[...]` pattern applications.
  - Increase default `max-pat-length` from `30` to `45` (the length of a
    `@hash` name).

## [8.6.0] — 2026-11-03 — Native JSON Parser, IEEE Library Split, and REPL Pattern Inspection

- **Native JSON Parsing & IEEE Library Split**:
  - Implement native JSON text parser (`parseJson` from `string[]` to `djson[]`)
    in `Examples/djson.k` with strict tail recursion and atomic character
    matching.
  - Split IEEE binary64 types and text conversion (`Examples/ieee.k`) from IEEE
    arithmetic operations (`Examples/ieee-arithmetics.k`), remove unused
    definitions, and document relation contracts.
  - Add go-to-definition and symbol navigation in `k-vscode`.
- **REPL Canonical Boundary Patterns & `:pat` Improvements**:
  - Render input and output boundary patterns in `:rel <name>` using canonical
    pattern names (`?@hash[...]`) when the inline pattern exceeds `maxPatLength`
    (default `30`), registering canonical patterns in session state for
    inspection via `:pat @hash`.
  - Add `:max-pat-length [num|none]` (alias `:maxPatLength`) runtime REPL
    command and `--max-pat-length=<num|none>` CLI flag.
  - Normalize `:pat` / `:pattern` arguments and tab-completion to strip a
    leading `?` (e.g., `:pat ?@hash`).

## [8.5.1] — 2026-10-31 — Fix Union Tail-Call Optimization in Wasm and LLVM Backends

- **Restrict Union Tail-Call Optimization to Final Branch (#3)**:
  - Fix unsound self-tail-call optimization on non-final union branches in
    `backends/wasm/src/kvm2wasm.mjs`, `backends/llvm/src/kvm2llvm.mjs`, and
    `backends/llvm/src/llvm.mjs`. Only the final branch (`i === N - 1`) of a
    union is in tail position; earlier branches must execute regular calls so
    that failure of a recursive call properly backtracks to subsequent branches
    with the original union input.
  - Extend `feedsSelfTailCall` (`tailCallInputTargets`) in
    `backends/wasm/src/kvm2wasm.mjs` so factored tail-recursive unions
    (`< { ... }, { ... } > self` in tail position) continue to forward product
    fields directly into `$tail_in_*` locals and jump to `$tail_loop` without
    intermediate arena allocation.

## [8.5.0] — 2026-10-28 — Documentation and Test Cleanup

- Replace the obsolete book, duplicated paper rendering, design plans, and
  completed work logs with a shorter documentation index, walkthrough, and
  current language/tool references. Preserve the published paper source and PDF.
- Consolidate repetitive test fixtures and derivation cases, replace print-only
  checks with assertions, and include the paper examples in the main suite.
  Paper tests now read examples from the LaTeX source.
- Reuse compiled dynamic JSON library definitions and shared arithmetic CLI
  setup while retaining numerical oracles and structural regression checks.
- Correct benchmark defaults and remove the obsolete standalone Wasm demo.
- Exclude generated browser VFS data and agent instructions from npm packages,
  declare the Node.js runtime minimum, and include the declared ISC license.
- Add package installation smoke checks, release CI, and a pre-publication test
  gate. Parser generation now stops if either grammar fails.
- Prefer Chrome for browser tests and skip unavailable browser launchers.

## [8.4.1] — 2026-10-23 — Strict Pattern Validation & Autohook Removal

### Strict Pattern Template Validation & Variable Distinction

- **Reject Undefined Pattern Applications**:
  - Prohibit undefined pattern template applications (`name[...]`).
    Previously, unexpanded `pattern_apply` AST nodes fell through
    `skeletonizeFilter` and were silently converted into open leaf
    variables (`X0`, `X1`), turning unresolved templates like
    `{ missing[] x }` into existential records.
  - In `canonical-pattern.mjs`, `skeletonizeFilter` now explicitly raises
    `Unknown pattern template '<name>[]'` when an unexpanded
    `pattern_apply` AST node is encountered, and
    `resolvePatternCanonicalInfo` propagates template expansion errors
    instead of silently swallowing them.
  - Leaf variable generation in the linear skeleton is strictly
    restricted to genuine variable nodes (`type === "name"` or untyped
    leaves).
- **Eager Definition-Time Validation**:
  - Introduced `validatePatternDefinitions` in `named-patterns.mjs` and
    integrated it into `annotate` in `index.mjs`, rejecting undefined
    templates, cyclic dependencies, and arity mismatches at module
    compile time, even if no relation references them.
- **Library Compilation Metadata**:
  - In `object.mjs`, compiled libraries directly preserve their canonical
    pattern filters and metadata, preventing AST desynchronization.

### Removal of Implicit Autohooks

- **Explicit Loading Across All Environments**:
  - Removed all implicit file autohooks and magic dependencies across
    the REPL (`repl.mjs`), LLVM CLI (`backends/llvm/src/cli.mjs`), and
    Wasm CLI (`backends/wasm/src/cli.mjs`).
  - Users and test suites must explicitly load dependencies (e.g.
    `Examples/arithmetics.k` before `Examples/poly.k`).

### Documentation

- Updated `DOCS/NAMED_PATTERNS.md`, `DOCS/PATTERNS.md`,
  `DOCS/CANONICAL_PATTERNS.md`, `DOCS/REPL.md`, and
  `DOCS/WEB_REPL_REQUIREMENTS.md`.

## [8.4.0] — 2026-10-23 — Linear Skeletons & Parameter Diagonalization

### Pure Linear Skeleton Model for Parameterized Patterns

- **Never Equalize Leaves in Canonical Templates**:
  - The canonicalizer derives a pure linear skeleton for all
    parameterized patterns, treating every open leaf position as an
    independent port (`X0, X1, X2, ...`).
  - Leaves are never unified in the canonical pattern graph,
    guaranteeing maximum template deduplication across all variations
    of a structural schema (records, products, sums).
- **Parameter Diagonalization in Aliases**:
  - Non-linear equality constraints across leaves are represented as
    diagonalized argument vectors (`aliasArgs`) on the alias definition
    itself rather than inside the canonical template graph:
    * `same_pair[T] = @hash[T, T];` (formal parameter equality)
    * `closed_same_pair[] = @hash[T, T];` (existential variable equality)
    * `p[X] = @hash[X, Y, Y];` (mixed formal and existential equality)
    * `p[] = @hash[X, X];` (pure existential equality)
  - When instantiated, shared existential variables are renamed to fresh
    unification variables (`_Y_np1`), enforcing structural equality at
    use-time with full type safety.
- **Canonical Sharing Across Diagonalizations**:
  - `pair[A, B]`, `same_pair[T]`, `closed_same_pair[]`, and `any_pair[]`
    all compile to and share the exact same canonical pattern graph and
    content hash (`@KqTBNkznjWWwync2Mm94XjCez63neJBJtgYcJJEE5kEm`).
  - `diag_p[] = { X x, X y }` shares the same canonical hash as
    `a[]`, `b[X]`, `c[X, Y]`, `d[Y, X]`.
- **Object File Persistence**:
  - Ahead-of-time `.klib` and `.ko` object files persist canonical
    deduplicated linear templates under `patterns[@hash]`, alias mappings
    under `patternAlias`, and diagonalized routing vectors in
    `meta[hash].origins[].aliasArgs`.
- **Documentation**:
  - Updated `DOCS/CANONICAL_PATTERNS.md` and
    `DOCS/OBJECT_FILE_AND_PATTERN.md`.

## [8.3.0] — 2026-10-22 — Content-Addressable Patterns & Aliasing

### Content-Addressable Canonical Patterns

- **Canonical Pattern Derivation & Minimal Automata**:
  - All pattern definitions compile to minimal regular tree automata
    identified by deterministic content-addressed hashes (`@hash`).
  - Canonical patterns take the full arity of all discovered variable
    nodes (e.g. `@hash[X0, X1] = {X0 x, X1 y};`).
  - Open wildcards `(...)` lower to open type holes equivalent to
    unbound variables, sharing canonical templates across definitions.
- **Named Patterns as Parameter Routing Aliases**:
  - Named patterns (`p[X] = {X x, Y y};`) are lexical aliases routing
    caller arguments to canonical parameter slots, padding unexposed
    internal ports with wildcards: `p[X] = @hash[X, (...)];`.
  - Isomorphic pattern permutations (`a[]`, `b[X]`, `c[X,Y]`, `d[Y,X]`)
    share the identical canonical hash, enabling deduplication.
  - Multi-level nested template applications and parameter reorderings
    resolve and decompile accurately.
- **Unification Preservation for Wildcards**:
  - Repeated internal existential variables in canonical templates
    preserve structural type-equality constraints when instantiated
    with wildcard arguments (`(...)`), preventing type pollution.
- **Knot Safety**:
  - The grammar strictly rejects parameter names that conflict with
    recursive knot variables (`= Knot`), preserving cycle semantics
    ($\mu$-fixpoints) and preventing recursion destruction.
- **REPL & Persistence**:
  - `:pats` lists all defined aliases and their canonical port routing.
  - `:pat <name>` decompiles and displays canonical definitions.
  - Saving to `.klib` preserves parameter and alias routing metadata
    origins without duplication.
- **Documentation**:
  - Authored `DOCS/CANONICAL_PATTERNS.md` and updated `README.md` and
    `DOCS/REPL.md`.

## [8.2.0] — 2026-10-21 — Canonical Pattern Decompilation & Parameters

### Interactive REPL & Tooling

- **Canonical Pattern Decompilation (`:pattern`, `:pat`)**:
  - `:pattern <name>` (or `:pat <name>`) prints the canonical pattern
    definition decompiled from its underlying minimal automaton,
    rather than echoing user-defined construction syntax.
  - Automatically erases author-chosen parameter and knot names,
    introducing canonical variables (`X0`, `X1`, `X2`, ...) in
    deterministic traversal (discovery) order.
  - Open type holes (`(...)`) are recorded as introduced parameters
    in the pattern header in discovery order:
    * `pair[X0, X1] = {X0 first, X1 second};  -- @hash`
    * `list[X1] = <{X1 car, X0 cdr} cons, {} nil>=X0;  -- @hash`
    * `same_pair[X0] = {X0 first, X0 second};  -- @hash`
    * `dict[X1, X2] = <{{X1 first, X2 second} car, X0 cdr} cons,`
      `{} nil>=X0;  -- @hash`
  - Added `patternGraphToCanonical` to `pretty.mjs` for decompiling
    pattern graphs with introduced canonical variables.
  - Supports direct pattern lookup by content-addressed hash
    (`:pattern @hash`, `:pat @hash`).
  - Displays canonical content-addressed digest comments (`-- @hash`).
  - Added comprehensive unit tests in `tests/test-repl.mjs`.
  - Updated documentation across `DOCS/REPL.md`,
    `DOCS/NAMED_PATTERNS.md`, and `DOCS/PATTERNS.md`.

## [8.1.0] — 2026-10-20 — Dynamic JSON Bit-Trie & json? Standard Library

### Dynamic JSON (djson) Consolidation

- **Unified Binary Bit-Trie Representation**:
  - Consolidated all dynamic JSON approaches onto the binary bit-trie
    implementation (`btrie[V]`), eliminating linear cons-lists and
    heap allocations in dynamic document navigation.
  - Standardized `Examples/djson.k` as the single dynamic JSON
    specification and `codecs/djson.mjs` (`k-djson`) as its codec.
  - Retired obsolete cons-list and Patricia trie dynamic JSON
    variants (`djson-btrie.k`, `djson-ptrie.k`, `djson-btrie.mjs`,
    `djson-ptrie.mjs`, `k-djson-btrie`, `k-djson-ptrie`).
- **Complete Standard Library on `json?`**:
  - Implemented standard dynamic JSON methods in `Examples/djson.k`
    operating directly on the universal `json?` type:
    * Object operations: `get`, `has?`, `set`, `del`
    * List operations: `nth`, `has_index?`, `set_nth`, `del_nth`,
      `push`
    * Enumerations: `keys`, `keys_raw`, `values`, `values_raw`
    * Cardinality: `length` (JSON float64 number), `length_nat`
      (`bits?`)
    * Type inspection: `type_of` and `is_*?` predicates

## [8.0.0] — 2026-10-20 — Named Patterns, Type Schemes & Trie Codecs

### Language & Type System

- **Named Patterns & Parameterized Schemes (`named-patterns.mjs`)**:
  - Introduced first-class syntax for closed named patterns:
    `byte[] = { bit 0, bit 1, ... };` and `bool[] = < bit false, ... >;`.
  - Added parameterized type schemes with explicit type variables:
    `list[X] = < X head, (list[X]) tail >;` and
    `pair[A, B] = { A first, B second };`.
  - Implemented monomorphic expansion with cycle detection and sharing.
  - Full object file support: `.ko` and `.klib` payloads serialize and
    deserialize named pattern tables alongside relations.

- **Standard Library & Examples Refactoring**:
  - Adopted named patterns throughout `core.k` (`bit[]`, `byte[]`,
    `pair[A, B]`, `either[A, B]`, `option[X]`).
  - Refactored `Examples/*.k` (`djson.k`, `arithmetics.k`, `bnat.k`,
    `nat.k`, `code.k`, `karatsuba-mult.k`, `poly.k`, `vhdl_to_k.k`)
    for clarity and conciseness using named patterns.

### Dynamic JSON Codecs

- **Bit-Trie Codec (`codecs/djson-btrie.mjs`, `k-djson-btrie`)**:
  - Added binary bit-trie dynamic JSON codec with variable-length
    bit prefixing for compact wire encodings.
  - Accompanied by formal K specification in `Examples/djson-btrie.k`.

- **Packed Nibble-Trie Codec (`codecs/djson-ptrie.mjs`)**:
  - Added packed 4-bit nibble trie codec (`k-djson-ptrie`) for
    optimized traversal.
  - Accompanied by formal K specification in `Examples/djson-ptrie.k`.

- **JSON Approaches Comparison & Benchmarks**:
  - Added comparative architecture and benchmark documentation in
    `DOCS/JSON_APPROACHES_COMPARISON.md`.
  - Added benchmark suite in `scripts/perf-djson.mjs` and
    `tests/bench-djson-tries.mjs`.

### Interactive REPL & Tooling

- **Pattern Inspection & Persistence in REPL**:
  - Added `:patterns` / `:pat` commands to inspect loaded patterns.
  - Display canonical type code / relation hashes:
    `name[] = ...  -- @hash`.
  - Added pattern lookup by `@hash` (`:pattern @hash`, `:pat @hash`).
  - Tab-completion support for pattern names and canonical `@hashes`.
  - Full pattern persistence across REPL sessions via `.klib` files.

---

## [7.2.0] — 2026-10-17 — Dynamic JSON Codec (djson) & Lazy Wire Decoding

### Features & Performance Improvements

- **Universal Dynamic JSON Codec (`codecs/djson.mjs`, `k-djson`)**:
  - Added a standalone dynamic JSON codec (`djson.mjs` / `k-djson`)
    based on a single 29-node recursive pattern `JSON = < number,
    string, bool, null, list, object >`, where arrays are encoded as
    arbitrary-length `cons`/`nil` lists and objects as `cons`/`nil`
    lists of `{ key, val }` pairs.
  - Kept the existing schema-specializing `json.mjs` (`k-json`) as an
    alternative record-oriented JSON codec.
  - Integrated `djson.mjs` into the CLI, REPL, and Web REPL (`repl.html`
    VFS).

- **Lazy Prefix-Free Wire Decoding & Fast Bitstream I/O**:
  - Implemented lazy wire decoding (`LazyGeneralProduct` and
    `LazyGeneralVariant`) with precomputed fixed-width bit sizes and
    static field offsets on pattern graphs.
  - Optimized bitstream reading/writing (`BitReader` / `BitWriter`) with
    word-level operations, pre-encoded closed pattern bytes, and direct
    bitstream-to-codepoint UTF-8 string decoding without intermediate
    AST allocations.

- **Stack-Safe & Bounded Value Rendering**:
  - Converted `valueToK`, `valueWithEnvelopeToK`, and wire serialization
    to iterative stack-safe algorithms with early character truncation
    (`maxChars`).
  - Added `:limit [num|none]` command and `--limit=<num>` CLI flag in
    `repl.mjs` (default: `4096` chars) and bounded DOM tree previews in
    `repl.html`.
  - Handled broken pipe (`EPIPE`) cleanly across codec CLI entrypoints.

## [7.1.0] — 2026-10-16 — Polymorphic K IR (PKIR) & CLI Standardization

### Features & Architecture Improvements

- **Polymorphic K IR (PKIR) & Access Table Engine**:
  - Implemented `pkir.mjs` providing an intermediate representation
    tailored for polymorphic relations with variant dispatch, projection
    tables, and partial function failure semantics.
  - Implemented `access-table.mjs` (`buildAccessTable`) for resolving
    field offsets and variant selectors across arbitrary schemas.
  - Added PKIR specialization (`specializePKIR`) eliminating dead
    branches and baking in direct physical offsets.
  - Supported PKIR execution and standalone executable generation across
    both WebAssembly and LLVM backends.
  - Added dedicated test suites: `tests/test-pkir.mjs`,
    `tests/test-access-table.mjs`, and `tests/test-polymorphic-tdd.mjs`.
  - Added specification and documentation in `DOCS/POLYMORPHIC_IR.md`
    and updated `DOCS/FILE_FORMATS.md`.

- **Web REPL (`repl.html`) & Wasm Integration**:
  - Enabled `.pkir` generation and lowering to WebAssembly in
    `repl.mjs` and `repl.html`.
  - Promoted Web REPL visibility in `README.md` (top banner,
    zero-install section, further reading).

- **Multi-Backend CLI Standardization & Help Completeness**:
  - Standardized CLI syntax, argument parsing, options, and help text
    (`-h` / `--help`) across tools in `backends/*/bin/` and
    `objects/`.
  - Consolidated `backends/llvm/bin/` (`k-llvm.mjs`, `k-llvm-build.mjs`,
    `k-llvm-compile.mjs`) to mirror `backends/wasm/bin/`.
  - Aligned `--lib` and `--export` options across LLVM, Wasm, and object
    tools.
  - Documented explicit defaults (such as cache directories, Clang
    optimization levels, and runtime modes) in CLI help texts.

- **Concurrent Multi-Backend Performance Benchmarks**:
  - Added concurrent `llvm` and `llvm-pkir` execution lanes across all
    performance suites (`perf:ieee`, `perf:int`, `perf:poly`,
    `perf:mult`).
  - Documented benchmark findings and throughput in `JOURNAL.md`.

## [7.0.2] — 2026-10-13 — LLVM Squaring Scaling & Backend Streamlining

### Features & Performance Improvements

- **Multiplication Algorithm Scaling Benchmark (LLVM & Multi-Backend)**:
  - Added successive squaring scale benchmark comparing standard long
    multiplication (`times`) and Karatsuba multiplication (`karatsuba`)
    across bit lengths doubling up to 7,650+ bits.
  - Added support for squaring execution and memory (peak RSS / heap)
    tracking across LLVM, WebAssembly, and interpreter lanes.
  - Aligned product field layouts and offset indexing in `kvm2llvm.mjs`.

### Bug Fixes & Compatibility

- **LLVM Open/Closed Pattern Compatibility on Wire Input**:
  - Allowed open and closed pattern compatibility when validating and
    unpacking wire inputs in the LLVM runtime (`krt.c` and
    `executable.mjs`).
  - Gracefully accepts framed inputs matching open-product schemas.

### Chores & Maintenance

- **Backend Streamlining (Wasm & LLVM Focus)**:
  - Removed legacy experimental ARM64 backend (`backends/arm64`) to focus
    on WebAssembly (portable) and LLVM (native) backends.
  - Updated documentation (`DOCS/FILE_FORMATS.md`,
    `DOCS/PROFILING_AND_TRACING.md`) and benchmark suites.
  - Enhanced pattern graph specialization and KIR monomorphization in
    `kir.mjs`.

## [7.0.1] — 2026-10-10 — Call-Graph Pattern Graph Specialization

### Bug Fixes & Backend Alignments

- **Pattern Graph Specialization Across Call Graphs**:
  - Implemented `specializeObjectRelations` in `kir.mjs` to propagate input
    schemas across relation call graphs via monomorphization.
  - Statically resolves field projection offsets for open product and
    polymorphic helper relations without dynamic fallback (`@k_product_get_n`).
  - Fixed WASM predicted field index calculation and aligned product header
    memory layout (`tagId` at header slots).
  - Resolved polymorphic list and open product projection alignment across
    LLVM, WASM, and Web REPL.
- **Filter Relation Naming Convention (`?` Suffix)**:
  - Standardized naming convention for all filter and schema relations to use
    the `?` suffix (e.g. `int?`, `bits?`, `bit?`, `string?`, `pattern?`,
    `bnat?`, `nat?`, `bool?`, matching `list?`).
  - Separated integer filter schema `int? = ?<...>` from constructor
    `int = nat | '+'` in `Examples/arithmetics.k`, removing symbol collision.

## [7.0.0] — 2026-10-10 — Unified Schemas, Relational Contracts, and Pure Syntax

### Breaking Language & Syntax Changes

- **Pure Relation Syntax (Removal of `$`)**:
  - Removed type declaration syntax (`$name = ...;`) and type expressions
    from the grammar (`parser.jison`).
  - All definitions in `.k` source files are now uniformly defined as
    relations: `name = relExpr;`.
  - Data shapes and types are defined as algebraic schemas via filter
    expressions (`?schema`) acting as partial identity relations.
  - Removed `:type` and `:types` REPL commands in favor of `:rel`,
    `:show`, and `:env`.

### Conceptual Architecture & Narrative

- **Schemas, Contracts, and Framed Payloads**:
  - **Schema**: Algebraic finite tree automata defining acceptable labeled
    tree payloads (replacing "codes" and "type patterns").
  - **Contract**: Connected $(input, output)$ schema graphs with shared
    vertices ($=X$) proving structure preservation across relations.
  - **Filter**: Syntactic operator `?schema` acting as a partial identity
    relation and inductive termination witness.
  - **Framed Payload `(schema, payload)`**: Universal self-describing
    wire framing representation.
  - **Canonical Schema**: Deterministic normal form of schema automata;
    hashes (`@hash`) serve as fixed-width content-addressable digests in
    the Schema Registry.

### Standard Library & Documentation

- **Library & Codec Migration**:
  - Updated `core.k`, `Examples/`, and test suites to pure relational
    syntax.
  - Updated string codecs and Web REPL VFS data.
- **Documentation Overhaul**:
  - Overhauled `README.md`, `DOCS/BIG_PICTURE.md`, `DOCS/DICTIONARY.md`,
    `DOCS/PATTERNS.md`, `DOCS/book.md`, and *The k Book* chapters 1–5.

---

## [6.10.6] — 2026-10-08 — Minimal Core Schema and REPL VFS Uploads

### Core Schema & Language

- **Minimal `core.k` Schema**:
  - Streamlined `core.k` to focus strictly on structural type schemas
    and pattern foundations.
  - Removed legacy bit arithmetic (`succ`, `plus`, `times`, constants
    `2`..`10`, and helpers `inv`, `concat`), achieving a 39% reduction
    in file size.
  - Retained `$bit`, `$bits`, `_`, `0`, `1`, `$string`, `$unicode`, and
    `$pattern` definitions intact for type derivation and codecs.

### Web REPL & VFS

- **VFS Namespace Flattening**:
  - Flattened VFS back to root filenames (`int.mjs`, `json.mjs`,
    `utf8.mjs`, `unit.mjs`, `ieee.mjs`), ensuring consistent resolution
    across browser and CLI environments.
- **Upload File Directly to VFS**:
  - Updated "Upload" action to strictly add uploaded files into the VFS
    without auto-loading or evaluating them as K code.
  - Enables uploading JavaScript codecs, JSON payloads, and test vectors.
  - Expanded file picker `accept` filter to allow `.mjs`, `.js`, and
    `.json` files.
  - Supported `:codec load` for `.js` codecs in the VFS explorer modal.

---

## [6.10.5] — 2026-10-08 — Adaptive Division and VFS Codecs

### Arithmetic & Algorithms

- **Adaptive Hybrid Division (`Examples/arithmetics.k`)**:
  - Implemented hybrid integer division that dynamically chooses between
    down-shift division ($|x| < 2|y|$) and restoring long division
    ($|x| \ge 2|y|$).
  - Down-shift division scales divisor $y$ up to match length of $x$,
    performing trial subtraction and down-shifting in $O(1)$ per step.
  - Crossover condition is evaluated structurally in $O(\min(|y|, |x|/2))$
    without prior length computations.
  - Added native number-theory operations: `mod`, Euclidean `gcd`, and
    `lcm`.
  - Refactored `arithmetics.k` to focus purely on arithmetic operations.

### Polymorphic Lists

- **Polymorphic List Library (`Examples/poly.k`)**:
  - Encapsulated list constructors and destructors (`list?`, `nil`,
    `cons`, `car`, `cdr`, `singleton`, `nil?`) directly in `poly.k`.
  - Updated benchmark suites (`harness/suites/poly.mjs`,
    `scripts/perf-poly.mjs`) to import only arithmetic symbols from
    `arithmetics.k`.

### Web REPL & Codecs

- **VFS Codec Subfolder Organization**:
  - Reorganized all codec files in the Virtual File System under the
    `codecs/` subfolder (`codecs/int.mjs`, `codecs/json.mjs`, etc.).
  - Added backward-compatible resolution in `repl-codecs.mjs`.
  - Added `karatsuba-mult.k` to the VFS and example picker in `repl.html`.

---

## [6.10.4] — 2026-10-06 — Karatsuba Multiplication, Multi-Backend Harness, and CLI Help

### Arithmetic & Algorithms

- **Karatsuba Multiplication (`Examples/karatsuba-mult.k`)**:
  - Implemented standalone, minimal Karatsuba integer multiplication with
    asymptotic time complexity $O(n^{\log_2 3}) \approx O(n^{1.585})$.
  - Utilizes unary counter (`$unat`) splitting with a 512-bit threshold
    switching to grade-school multiplication (`times_bits`) for small
    inputs.
  - Implements direct bit-level arithmetic (`plus_bits`, `minus_bits`,
    `times_bits`) and direct $2m$ bit shifting (`shift2_bits_u`).
  - Added dedicated test suite in `tests/test-karatsuba.mjs` verifying
    squaring cases and mixed-sign pair multiplications against BigInt
    oracle.

### Performance & Benchmarking

- **Multiplication Performance Harness**
  (`scripts/perf-multiplication.mjs`):
  - Added multi-backend performance runner comparing `times` and
    `karatsuba` across LLVM, Wasm, kVM, and JS engines.
  - Supports `--mode squaring` (doubling bit width per step) and
    `--mode sizes` (random operands of fixed bit lengths).
  - Includes per-step timeout protection and process RSS memory guards.
  - Added `npm run perf:mult` script in `package.json`.

### CLI Usability & Backend Enhancements

- **Unified `-h` and `--help` CLI Documentation**:
  - Added comprehensive option and environment variable documentation
    across all benchmark, performance, and test scripts in `scripts/`
    and `backends/*/scripts/`.
- **LLVM Direct `.kvm` Bytecode Compilation**:
  - Added `compileKVMToExecutable` in `backends/llvm/src/executable.mjs`,
    enabling direct binary compilation from lowered `.kvm` IR.
- **Runtime Mark Compaction Fixes**:
  - Updated LLVM runtime compaction tracking (`%k_rt_tail_mark`) to
    accurately preserve base and last compaction arena marks in
    tail loops.

---

## [6.10.3] — 2026-10-04 — Unified File Formats Specification and Documentation Modernization

### Documentation & Core Architecture

- **Unified File Formats Specification (`DOCS/FILE_FORMATS.md`)**:
  - Added comprehensive specification for all primary file formats: `.k`
    (source), `.ko` (executable object), `.klib` (library object), and
    `.kvm` (polymorphic register-IR template), plus target artifacts
    (`.wasm`, native binary).
  - Added Mermaid transformation flowchart mapping compilation, linking,
    specialization, and execution workflows across CLI tools.
- **AOT Type Checking & Canonical Content-Addressing**:
  - Formally specified that AOT type checking performs relation expansion,
    structural type derivation, and constraint convergence in advance.
  - Clarified canonical content-addressed hashes (`@hash`) vs. local aliases,
    confirming there is no global symbol namespace, and documented explicit
    `--export` semantics for `--lib`.
- **Relations as Values & Absence of Built-in Numbers**:
  - Documented that numerical literals do not exist in `k`; names like `5`
    or `10` are nullary relations mapping `${} -> $bits`. Arithmetic relations
    operate on signed integer variants (`$int`), converting via `5 int`.
  - Clarified stream transformers (open domain) vs. closed constant relations
    (unit input domain `${}`).
- **Documentation Reformatting**:
  - Systematically updated and wrapped prose across `README.md` and all
    documents in `DOCS/`, `codecs/`, `objects/`, and `tests/` to <= 74
    characters per line.

---

## [6.10.2] — 2026-10-03 — Stack-Safe Value Serializer for REPL and Web REPL

### REPL & Codecs

- **Stack-Safe `valueToK()` Serializer**: Rewrote `valueToK()` in `codecs/runtime/show-value.mjs` using an explicit iterative worklist stack instead of JavaScript call-stack recursion. This prevents `RangeError: Maximum call stack size exceeded` crashes when displaying or previewing large, deep data structures (such as long lists) in the terminal REPL and Web REPL (`repl.html`).
- **Web REPL Tests**: Added end-to-end browser tests in `tests/test-repl-html.mjs` verifying list sorting (`poly.k`) and 10,000-element tail-loop compaction in `repl.html` under the `wasm` engine.

---

## [6.10.1] — 2026-10-02 — Fix Compaction Mark Reset and False Tail Calls in LLVM & WASM Backends

### LLVM & WebAssembly Backends

- **Compaction Mark Reset**: Fixed an issue in both LLVM (`krt.c`) and WebAssembly (`kvm2wasm.mjs`) where tail-loop compaction never reset the baseline arena mark after compacting live objects. Once the threshold was reached, compaction was erroneously triggered on every subsequent iteration, turning $O(N)$ execution into $O(N^2)$ and causing call-stack overflow on large inputs.
- **Product Branch Tail-Call Fix**: Fixed LLVM lowering in `kvm2llvm.mjs` where recursive calls inside product constructor fields were incorrectly classified as self-tail calls.

---

## [6.10.0] — 2026-10-02 — Dual Evaluation Engines (WASM & JS) and REPL Command Modernization

### REPL & Evaluation Engines

- **Dual Evaluation Engines**: The REPL now supports two evaluation modes:
  - `wasm` (default): Lowers expressions via polymorphic kVM to WebAssembly AOT bytecode for near-native performance, tail-call optimization, and stack safety.
  - `js`: Direct tree-walking JavaScript interpreter evaluating parsed relations via `run_rel` with pattern constraints for instant interpretation without compilation latency.
- **Engine Switching & CLI**:
  - REPL commands `:engine [wasm|js]`, `:wasm`, and `:js` dynamically inspect or switch the active evaluation engine.
  - CLI options `--engine=wasm`, `--engine=js`, `--wasm`, and `--js` added to `k-repl`.
  - Active engine displayed in execution timing annotations (`/* comp: Xms, exec: Yms (wasm) */` or `(js)`).
- **Web REPL (`repl.html`) Integration**:
  - Added clickable navbar engine badge (`wasm-in-process` <-> `js-in-process`) for one-click engine toggling in the browser.
  - Exported `getEngine()` and `setEngine()` on `window.kRepl`.
- **Command Modernization**:
  - Removed deprecated REPL commands: `:run expr`, `:eval expr`, `:time expr`, and `:t name`.
  - Renamed `:codes` to `:types` (listing type aliases).
  - Renamed `:d name` to `:rel name` (displaying relation definitions).

---

## [6.9.0] — 2026-10-01 — Reusable Codecs, Dynamic Pattern Derivation & Unified SDK

### Codecs & Type System

- **Dynamic Pattern Derivation**: All codecs derive their closed pattern graphs through `k`'s type system from filter and type expressions via `patternFromFilter`. Handwritten property-list JSON arrays have been completely eliminated from codecs.
- **Unified Codec SDK**: Added `codecs/runtime/codec-sdk.mjs` exporting a standard CLI harness (`runCodecCLI`), `Value` API, wire codecs, and `patternFromFilter`.
- **Recipe-Based REPL Codecs**: Refactored the REPL to use explicit recipe-driven input syntax (`:input <codec.mjs> [text]`) and multi-codec output formatting. Removed universal catch-all fallback and ungrounded types.
- **Self-Contained Web REPL VFS**: The browser REPL compiler (`scripts/build-repl-html.mjs`) bundles verified codecs into zero-import ES modules for the virtual file system, delegating `patternFromFilter` dynamically to the browser's bundled `k` engine.
- **Dead Code Clean-Up**: Removed dead files (`ieee-pattern.mjs`, `test-codec.mjs`, `typeFromValue.mjs`, `example-pipeline.mjs`).

---

## [6.5.0] — 2026-09-22 — Tail-loop arena compaction & OOM diagnostics

### WebAssembly Backend

- Added threshold-based arena compaction in self-tail-recursive loops to reclaim dead scratch space, allowing deep computations (e.g. multi-thousand-bit arithmetic) without exhausting linear memory.
- Added explicit Out-Of-Memory error reporting (`OutOfMemoryError`), tracking allocation failure and 32-bit offset overflow via exported runtime globals.

### Runtime & REPL

- Replaced recursive traversal in `codecs/runtime/show-value.mjs` and `Value.mjs` with iterative loops, eliminating `Maximum call stack size exceeded` errors when rendering deep variant chains.

### Examples

- Converted arithmetic helper functions in `Examples/arithmetics.k` to tail-recursive relations.

---

## [6.2.3] — 2026-06-03 — Unified k compiler output

### Toolchain

- Unified `k-compile` so it can emit `.ko`, `.klib`, and `.kvm` output.
- Removed the separate `k-compile-lib` binary; use `k-compile ... .klib`.
- Added inline source snippet input to `k-compile`, matching the `k` CLI style.

---

## [6.1.0] — 2026-05-20 — CLI aliases and help

### Toolchain

- Renamed the REPL entry point to `repl.mjs` and the installed binary to `k-repl`.
- Unified installed command names around the `k-` prefix and source basenames.
- Added `-h` / `--help` support across executable CLI scripts.
- Added public aliases in `Examples/ieee.k` for `add`, `sub`, `mul`, `div`, comparisons, and `neg`.

### Documentation

- Reworked the README around typed data transformations, contributor entry points, and the IEEE example.
- Updated CLI references across documentation to the current installed command names.

---

## [6.0.0] — 2026-05-12 — First public release

### Language & Runtime

- First-class partial functions over algebraic data types (products and tagged unions).
- Three combinators: composition `(f g)`, merge `<f, g>`, product `{f l1, g l2}`.
- Pattern-based type derivation with filter expressions (`?<...>`, `?{...}`).
- Canonical (hash-addressed) code names — two structurally equivalent codes always produce the same hash.
- Content-addressed object files (`.ko` / `.klib`) for compiled modules.

### Type System

- Finite tree automaton type representation (`codes.mjs`).
- Graph-based constraint propagation via `TypePatternGraph`.
- SCC-aware convergence with configurable strategy (`auto` / `single_pass` / `fixed_point`).
- `compileStats` API for inspecting convergence behavior per SCC.

### Toolchain

- `k` — CLI executor: reads binary pattern+value stream, applies a k script, writes result.
- `k-repl` — interactive interpreter with tab-completion.
- `k-compile` / `k-decompile` — object file compilation and decompilation.
- `k-compile-lib` / `k-extract-aliases` — library compilation and alias extraction.

### Codec Pipeline

- Binary format: serialized pattern graph followed by value encoded under that pattern.
- JSON codec, UTF-8/UTF-16 string codec, IEEE 754 codec.
- Polymorphic codec streams: pattern carried in-memory through projections and constructors.

### Node.js Library API

- `k.compile(source, options?)` — returns a runnable JS function.
- `k.annotate(source, options?)` — type-checks and returns annotated AST with `compileStats`.
- `k.run(expression, value)` — evaluate a single expression against a value.

---

[8.0.0]: https://github.com/fraczak/k/releases/tag/v8.0.0
[7.2.0]: https://github.com/fraczak/k/releases/tag/v7.2.0
[7.1.0]: https://github.com/fraczak/k/releases/tag/v7.1.0
[7.0.2]: https://github.com/fraczak/k/releases/tag/v7.0.2
[7.0.1]: https://github.com/fraczak/k/releases/tag/v7.0.1
[7.0.0]: https://github.com/fraczak/k/releases/tag/v7.0.0
[6.10.6]: https://github.com/fraczak/k/releases/tag/v6.10.6
[6.10.5]: https://github.com/fraczak/k/releases/tag/v6.10.5
[6.10.4]: https://github.com/fraczak/k/releases/tag/v6.10.4
[6.10.3]: https://github.com/fraczak/k/releases/tag/v6.10.3
[6.10.2]: https://github.com/fraczak/k/releases/tag/v6.10.2
[6.10.1]: https://github.com/fraczak/k/releases/tag/v6.10.1
[6.10.0]: https://github.com/fraczak/k/releases/tag/v6.10.0
[6.9.0]: https://github.com/fraczak/k/releases/tag/v6.9.0
[6.5.0]: https://github.com/fraczak/k/releases/tag/v6.5.0
[6.2.3]: https://github.com/fraczak/k/releases/tag/v6.2.3
[6.1.0]: https://github.com/fraczak/k/releases/tag/v6.1.0
[6.0.0]: https://github.com/fraczak/k/releases/tag/v6.0.0
