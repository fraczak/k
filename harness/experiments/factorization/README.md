# Measuring a factored K relation

The [prototype](../../../factorization/README.md) compiles a relation before
the caller supplies an envelope. This experiment asks how much of a call
is spent adapting that envelope and how much is spent executing the same
closed factor on each machine.

## Reproduce

From a Git checkout with Node.js 22+ and the project dependencies installed,
run the following commands on an otherwise idle host. The compilers for both
Wasm targets come with the dependencies.

```sh
dir=harness/experiments/factorization
node "$dir/run.mjs" > run-a.json
node "$dir/run.mjs" > run-b.json
node "$dir/summarize.mjs" run-a.json run-b.json > comparison.tsv
```

For a shorter check use `--workload nth --warmup 0 --samples 1 --batch 1`.
The other workload names are `last_row`, `terminal`, `collect`, `mirror` and
`take_left`. Progress goes to stderr. Each invocation writes one JSON
report to stdout after all checks pass.

The summary accepts one or two reports. It prints the first quartile,
median and third quartile of per-call batch means in microseconds. With
two reports, `new/old` divides the second median by the first. Values below
one indicate less time. The comparison requires matching cases, phases,
sample counts, batch sizes, warm-up counts, external frame fingerprints
and outcomes. A candidate may change the internal representation. Check
the environment and compiler settings before interpreting differences.
For a change under study, measure the baseline and candidate on the same
host, repeat in reverse order and keep both comparisons.

## Native grammar comparison

To measure only the two [grammar runners](../../../factorization/README.md#native-grammars)
on these workloads, use the following commands with a C11 compiler and
Node-API headers installed.

```sh
node harness/experiments/factorization/grammars.mjs > forward.tsv
node harness/experiments/factorization/grammars.mjs --reverse > reverse.tsv
```

The script compiles all entries into one module, reports its build and
load time separately, then checks exact action words and final bit offsets.
Each case uses the same grammar and packed frame on both runners. Timings
include the native input snapshot and callback batches. A counter consumes
the actions on both sides. Binding, handle allocation, resolution, recoding
and the closed factor are outside this measurement. The table gives median
microseconds per run over 21 batches after eight warm-ups. The runners
alternate first position. `--reverse` reverses case order and the initial
runner. A ratio below one favors native execution for that grammar.

## What is timed

[run.mjs](run.mjs) builds a plan once per relation, then compiles each
engine once for that plan. It creates the relation's inputs only after
those builds. Setup times in `setupNs` include compiler initialization on
first use, and Wasm instantiation where applicable. Source parsing and
library loading precede setup. Treat these single observations separately
from the repeated calls.

| Phase | One call |
| --- | --- |
| `source` | Eagerly decode the actual input, run the K interpreter and encode success under the interpreter's result pattern |
| `bind` | Unify the effective input pattern with the signature and derive the output pattern |
| `prepare` | Read the frame, close visited products, bind, generate both [simple grammars](../../../factorization/README.md#simple-functions), run the input grammar and allocate handles |
| `*.run` | Consume a prepared frame and return a closed frame or ordinary failure, including the engine's wire interface |
| `restore` | Run the output grammar, resolve the returned handles, recode their spans under the unified output pattern and frame the result. Omitted on failure |
| `*.execute` | Start from the original frame and time preparation, execution and any restoration together |

The `bind` measurement is a diagnostic within `prepare`. Use `execute` for
total time. The measurements are independent and their medians need not
add up. The report records the byte length, exact payload bit count and
SHA-256 of each frame. A remainder handle can cover several labelled spans
or none, so the report counts handles and spans separately.

`kir` is the direct interpreter of the closed factor with unfolding
depth 128. `ktvm` and `kvm` are the JavaScript machines. `kvmWasm` runs
the kVM factor in a Wasm arena. Both kVM runners use the same host-side
closed-value decoder and encoder. `uvmWasm` passes the closed frame to
the generated uVM wire driver and checks that no reference-counted objects
remain after each call. These measurements include their respective data
transfers. They cover in-process execution only.

The baseline skips the kTVM optimizer, uVM product port unboxing and uVM
peephole rewrites. The bundled C compiler uses `-O0`. The standard machine
representations, scheduling, call handling and memory management remain
in effect. Node runs with its usual JavaScript and Wasm compilation tiers.

## Controls

Before timing, every engine must agree with the direct interpreter on
the closed status and bytes, and with the source K interpreter on the
complete external result. The default run then warms up with five batches
and measures nine more, each of six calls. Each round rotates both case
order and phase order. The clock covers the calls and storing their
results. Every result is checked after the batch, including warm-up calls.

The [inputs](workloads.mjs) use the [recursive examples](../../../tests/fixtures/factorization-recursive.k)
and an indexed selector. Several cases deliberately hold one quantity fixed.

| Cases | Comparison |
| --- | --- |
| `nth` | First, last and out-of-range selection. Holding the last index fixed, replace 32 bits by 32 units or 32 lists of 32 bits |
| `last_row` | Return a full node with or without three extra fields that straddle the listed fields |
| `terminal` | Forward an unlisted tag. Unification adds `end`, widening the tag from one bit to two |
| `collect` | Rebuild a list of 8 or 32 items. Extra fields change the stored spans but leave the result unchanged |
| `mirror` | Swap branches recursively in a balanced tree with 16 tips |
| `take_left` | Recode the chosen tag under the union of two distinct open tag sets for the same variable |

## Initial baseline

[Run A](../baselines/factorization-arm64-a.json) and
[run B](../baselines/factorization-arm64-b.json) used separate Node.js
22.23.4 processes on the same ARM64 Linux host. Both reports identify the
same source tree, including local changes over `ea4162a`. Each cell below
gives the two medians in microseconds, A / B. The raw reports include
all phases, including the direct KIR-P and JavaScript kTVM controls.

These timings predate [value-determined product closure](../../../DOCS/PRODUCT_ENVELOPES.md).
The recorded workloads have the same frames and outcomes under that rule.
Measure a fresh baseline before comparing the cost of processing headers
with open products.

### Where the time goes for `nth`

Selecting the last of 32 elements always produces **the same 387-bit
closed input payload and 12-bit closed output payload**. The frame
digests agree byte for byte across all three layouts. The actual input
payload ranges from 65 to 2,145 bits.

| Element pattern | Bind | Prepare including bind | kVM JS run | kVM Wasm run | uVM Wasm run | Restore |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `{}` | 268 / 246 | 414 / 424 | 198 / 187 | 410 / 378 | 41 / 43 | 24 / 24 |
| `bit[]` | 303 / 311 | 503 / 652 | 195 / 188 | 405 / 417 | 40 / 38 | 28 / 29 |
| `items[bit[]]` | 472 / 581 | 1,421 / 1,423 | 188 / 186 | 316 / 418 | 42 / 42 | 54 / 54 |

The additional work for nested values appears mainly in preparation.
Even when only one element is returned, preparation walks every element.
Timing differences for identical closed frames also show the scale of
measurement variation. For example, the nested case took 316 and 418 µs
in kVM Wasm. Those two observations used the same bytes and program.

### Complete requests

| Case | Source K | kVM JS | kVM Wasm | uVM Wasm |
| --- | ---: | ---: | ---: | ---: |
| `nth/bit-32-first` | 245 / 263 | 661 / 775 | 877 / 899 | 504 / 590 |
| `nth/bit-32-last` | 10,543 / 11,373 | 798 / 782 | 942 / 919 | 662 / 577 |
| `nth/bit-32-miss` | 10,906 / 10,648 | 756 / 793 | 892 / 835 | 573 / 572 |
| `nth/nested-32-last` | 15,607 / 15,246 | 1,688 / 1,447 | 2,002 / 1,780 | 1,405 / 1,417 |
| `last_row/extra-32` | 789 / 777 | 1,144 / 1,090 | 1,455 / 1,355 | 981 / 864 |
| `terminal/unlisted-32` | 892 / 903 | 958 / 911 | 1,320 / 1,451 | 873 / 817 |
| `collect/plain-32` | 7,971 / 8,122 | 909 / 907 | 1,278 / 1,333 | 726 / 653 |
| `collect/extra-32` | 7,834 / 8,589 | 1,196 / 1,251 | 1,481 / 1,552 | 965 / 894 |
| `mirror/tips-16` | 3,573 / 3,573 | 1,017 / 984 | 1,234 / 1,325 | 875 / 773 |
| `take_left/widen-tag` | 313 / 305 | 598 / 573 | 487 / 509 | 380 / 510 |

The source interpreter wins on the first selection and on `last_row/extra-32`.
Factoring pays off on the deep selection and rebuilding examples here.
For the next study, measure binding and the payload walk separately
before changing the handle representation. Keep small and failing calls
in the comparison so a gain on deep traversals cannot hide a regression.
