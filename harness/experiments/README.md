# Compiler experiments

These scripts run from the repository root in a source checkout with
Node.js 22+, project dependencies and Clang. The npm package excludes
this directory. See the [profiling guide](../../DOCS/PROFILING_AND_TRACING.md)
for other benchmarks.

## Factoring polymorphic relations

`node harness/experiments/factorization/run.mjs > results.json` checks
six relations against the K interpreter and times the common envelope
transformations and closed factors on kVM, kTVM and uVM. The
[experiment guide](factorization/README.md) includes two baseline runs
and a comparison command.

## Polymorphic selection and foreign calls

`node harness/experiments/handles/run.mjs` runs one compiled selector on
wire spans and live resources, then composes selection with two foreign
calls. It also checks the payload and projection of all 256 bytes under
a one-field wrapper. The [experiment report](handles/README.md) explains
where the provider's concrete representation becomes necessary.

## Ordering foreign calls

`node harness/experiments/synchronization/run.mjs` checks unit tapes,
token arbitration in K, and dispatch to suspending uVM Wasm imports.
The [experiment report](synchronization/README.md) includes the schedules,
failure cases and limits of the current host interface.

`node harness/experiments/synchronization/protocols.mjs` checks the
[provider protocol model](synchronization/README.md#provider-protocols)
on two independently routed semaphores.

## Reproducing the uVM paper

```sh
node harness/experiments/uvm-fusion.mjs
node harness/experiments/uvm-guarded-ieee.mjs
node harness/experiments/uvm-compare.mjs --workload lsb_add > addition.json
```

- `uvm-fusion.mjs` rotates three configurations, warms each with three
  calls and times 21 more. It emits one JSON line per configuration
  with times in milliseconds and event counts. Two final lines report
  the `keep_sum` listing read from [the manuscript](../../paper/uvm.tex).
  The script checks every output frame against a sum computed with
  JavaScript `BigInt` and checks for unreleased reference-counted objects.
- `uvm-guarded-ieee.mjs` compares ten input pairs against the interpreter
  and checks provider acceptance, decline and lookup by canonical name.
  The timing loop uses only admitted pairs, one multiplication per
  request. The empty registry measures fallback through the same hosted
  module. The chained example in Appendix D illustrates composition and
  is outside this timing loop. See the [guard argument](../../DOCS/FOREIGN_RELATIONS_DESIGN.md#equivalence-on-the-exact-normal-domain).
- `uvm-compare.mjs` compares complete engines. Use `--target llvm,wasm`,
  `--vm uvm,kvm,ktvm` and `--workload` to select cases. The full matrix
  includes JSON parsing. For the full matrix or the `append` and
  `identity` cases, pass `--append-k path/to/append.k`. The default path
  refers to a sibling benchmark directory outside the repository.
  Copy the `append` and `reverse` definitions from `appendProgram` in
  [the uVM suite](../../tests/test-uvm.mjs) into that file. Omit the final
  standalone `reverse` expression because the harness compiles a library.
  Progress goes to stderr.
  The JSON report distinguishes failed cells from completed runs.

## kTVM compiler bottleneck experiments

The suite compiles the K libraries and uses temporary native executables. Progress and compiler diagnostics go to stderr. The JSON on stdout contains the environment, compiler revision, raw samples, sizes, pass settings (by variant name below), and counters.

```sh
node harness/experiments/bottlenecks.mjs > results.json
node harness/experiments/summarize.mjs results.json
```

For a targeted comparison, add `--workload add`, `multiply`, `identity`, `reverse`, or `json`. The default is three warm-up batches and nine measured batches of four calls each. Override with `--warmup`, `--samples`, or `--batch`. Run the entire suite twice in fresh processes on an otherwise idle host. Keep the two reports separate so run-to-run drift is visible.

## What each comparison tests

| Experiment | Matched cases | What to inspect |
|---|---|---|
| Arithmetic fusion and tables | The streaming fixture's `lsb_add` at 64 and 512 digits per operand. Compare default with a 4 KiB budget, tables disabled, and both fusion and tables disabled. | Table bytes, lookups, Wasm steps, and time on each target. Comparing the last two configurations measures the fusion pipeline, including its dependent cleanup. Identical selected tables under two budgets provide a timing control. |
| Multiplication | Standard-library `times` on dense, deterministic 64- and 128-bit operands, default and tables disabled. | Whether the reduction in steps yields a comparable reduction in elapsed time once recursive calls, intermediate nodes and scanning are included. |
| Packed-list traversal | Identity and generic `reverse` receive the same lists. Compare 32 and 128 elements of eight digits each, then 128 elements of 64 digits each. Repeat reversal with recursive unfolding disabled. | The identity run measures the wire boundary with almost no evaluator work. Holding length fixed while increasing width separates work per element from work per encoded bit. Record decode, evaluation and framing independently. |
| Ordered choice | Parse an array of one or eight identical two-field JSON objects, with integer and Unicode string values. At eight objects, replace every numeric literal `1` by `0` or `7` without changing frame sizes. Compare default with unfolding disabled. A separate truncated document must fail. | For each static choice, count completed speculative attempts, rollbacks, largest saved input, and total bits restored. Compare these with total node allocations and native evaluation time. Run `node paper/replay-diagnostic.mjs` for the complementary late-failure control. |
| Time to build | On the same uncached specialization, measure lowerer, optimizer, validator, Wasm emission/assembly/instantiation, C emission, and Clang. Compile the default JSON parser's **same C source** at `-O1` and `-O3`. | Compare build time and subsequent native request time together. For a short-lived tool, the number of requests per build determines whether extra compilation pays for itself. |

## Timing and correctness

- The runner compiles each relation and schema once per process, with the lowerer's cache disabled, and gives each optimizer configuration a fresh copy of that module. Both targets consume the same validated optimized module. The build clock starts after source-library preparation. Each build-stage figure is one observation per process.
- Wasm reuses one instance per variant. The measured call takes a complete wire frame and returns a complete frame. Variant order rotates across batches. Native execution uses the existing persistent `--server` trace protocol. Each variant and input starts a process, warms it up, then records decode, evaluation, and encode times from inside the process. The native total sums those phases for each batch before computing the median. Native decode includes input validation and copying. Native encode includes output framing and cleanup. IPC, process startup, and oracle checks are outside the native clock. Compare variants within each target.
- The arithmetic oracle uses JavaScript `BigInt`; reversal uses the host array's reverse order; JSON uses `JSON.parse` and K's JSON codec. The runner checks the output schema against the closed relation contract or the expected list schema and checks the complete output frame on every measured call. Every JSON variant must also return ordinary partial failure with no native output for the truncated input. A failed check stops the run.
- An **untimed** JavaScript reference execution records allocated nodes, calls to each node stepper, frequently spawned procedures, and replay at each choice. Site names give the procedure and a zero-based choice ordinal in the optimized module. A site's peak is the largest sum of logical replay lengths across that branch's taps when its attempt settled; restored bits count local rollbacks. These figures describe work on the reference VM. Time attribution on the compiled targets requires their own phase timings or a sampled CPU profile.
- The summary gives medians and interquartile ranges of per-call **batch means**. The raw files retain each batch and per-target counters. There are no elapsed-time pass/fail thresholds. For a candidate patch, repeat on the same host and inputs, reverse baseline/candidate run order on a second pair, and report both runs. Keep a correctness or resource regression visible even when the median improves.

## v9.0.0 baseline and investigation order

Two runs on ARM64 Linux with Node 22.23.1 and Clang 23.1.5 used the defaults above. The table gives the two run medians in execution order. Each JSON input in the table is 612 wire bytes and produces 913 wire bytes. The raw files contain every measured batch for both compiler targets and all variants. [Run A](baselines/v9.0.0-arm64-a.json) · [Run B](baselines/v9.0.0-arm64-b.json)

| Default workload | Wasm wire time, µs (A / B) | Native wire phases, µs (A / B) | Nodes allocated in the reference VM |
|---|---:|---:|---:|
| JSON, eight objects, digit 0 | 3,425 / 3,473 | 692 / 697 | 16,064 |
| JSON, eight objects, digit 1 | 8,969 / 10,956 | 1,955 / 2,144 | 52,360 |
| JSON, eight objects, digit 7 | 9,037 / 9,246 | 2,062 / 2,031 | 54,016 |
| Identity, 128 × 64 digits | 274 / 290 | 45.7 / 46.3 | 2 |
| Reverse, 128 × 64 digits | 621 / 627 | 119 / 113 | 746 |
| Multiply, 128-bit operands | 2,839 / 2,751 | 685 / 675 | 13,832 |

For **repeated execution**, the order below weighs the size of the observed cost and how directly a matched control identifies it. The suite assigns no production traffic weights. The measured differences are opportunities to investigate; a proposed change earns its place by improving the same cases on a new run.

1. **Specialize exact integer-to-binary64 conversion.** The zero-mantissa branch in `lib/djson.k` returns signed zero directly. For the eight `1` literals the reference VM spawned `f64_div_steps` 424 times and `f64_lsb_sub_step` 832 times. With `7` the counts were 424 and 872. Start at `dj_decimal_to_float64` and its call to `ratio_to_float64` with denominator one. Test specialization for exactly representable integers against the existing general path. Require lower helper counts **and** lower elapsed time for nonzero literals. Check negative zero, both sides of the binary64 precision boundary, halfway rounding, fractions, exponents, overflow and malformed input.
2. **Reduce packed-input validation and copying.** Widening list elements from 8 to 64 digits at length 128 leaves identity at two Wasm steps. Native input preparation alone grows from 5.6–6.2 µs to 38.2–38.8 µs, about 84% of the wide identity request. In `ktvm_run_wire`, the native runner loads the payload into a temporary deque and validates it while copying it into the root channel. Prototype validation directly over the immutable input bytes. Re-run identity and reverse with the same frames and require unchanged rejection of truncation, invalid tags and nonzero padding. For reverse, time the evaluator separately; its additional cost warrants measuring field visits before allocating an offset index.
3. **Reduce repeated arithmetic helper dispatch.** With tables disabled in both variants, the 512-digit addition takes 597–602 µs native without fusion and 9.0–9.3 µs with fusion. Addition already benefits from this pass. For 128-bit multiplication, the reference VM still spawns the two measured `lsb_add` specializations 510 times in total and `lsb_mul_small` 269 times. Inspect those callers for an avoidable call or channel boundary. Compare the default module with the proposed change on both operand sizes; record allocations, wall time and code size. Use multiplication's own timings to decide whether the same technique pays there.

For **time to first result after a native build**, investigate the build policy first. On identical generated JSON C, Clang took 9.91 / 9.84 s at `-O3` and 7.53 / 8.47 s at `-O1`. The eight-object `1` case was faster with `-O3` in both runs. Dividing the extra build time by the per-request saving gives about 20,700 requests in A and 3,200 in B. That spread makes a universal cutoff premature. Compare the existing compiler flags under the intended artifact lifetime or reuse a compiled artifact, and keep build time out of steady-state results.

**Lower priority on these inputs.** The eight-object parser restored 16 bits across eight rollbacks, with a peak of two bits at the rolling-back site. Its other completed choice peaked at eight bits. The late-failure diagnostic remains a reason to measure replay on other inputs. The 4 KiB and default 64 KiB budgets both selected 4,096 table bytes for addition. A larger global budget has little basis here. Keep the existing tables as a control: disabling tables raised Wasm time on 128-bit multiplication in both runs.

## uVM selection over opaque list elements

```sh
node harness/experiments/uvm-opaque-list.mjs --target wasm
node harness/experiments/uvm-opaque-list.mjs --target llvm
```

The prototype compiles a K selector once per target. The JavaScript adapter
checks the input's `list[X]` envelope, scans each element into a bit span, and
passes the selector only index requests and integer handles. It uses the
returned handles to assemble a list under the original envelope, including
unused alternatives in the element schema. The checks cover reordering,
duplication, nested elements, zero-bit elements, and invalid input.

`compileOpaqueListSelector({ target })` returns a reusable runner whose
`select(wire, indices)` accepts a list frame and zero-based indices. The
compiled artifact runs the selection. The JavaScript adapter performs the
envelope binding and wire adaptation for this prototype.
