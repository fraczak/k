# kVM and kTVM measurements from November 2026

This historical study first appeared in commit `ca4387c` on 26 November
2026. The tables record one run across 19 cases and a separate persistent
list benchmark. The exact measured revision was not recorded. The compiler,
memory management and wire adapters have since changed. The failures below
describe that run. For the three-engine comparison see the
[uVM paper](../../paper/uvm.pdf). For repeatable experiments see the
[profiling guide](../PROFILING_AND_TRACING.md).

## 1. What the study compared

kVM used pointer-linked values in an arena. kTVM passed packed bits
between transducers. These choices shift work between wire conversion,
field access, buffering and scheduling. The
[architecture guide](../ARCHITECTURE.md#artifacts-and-execution-layers)
describes the current execution paths.

## 2. Empirical Results

### 2.1 End-to-End Timing & Memory Across All Four Workload Families

The Wasm columns measure different things. kVM reports linear memory
size. kTVM reports live bit-buffer bytes and nodes, or rollbacks in the
JSON table. The latter figures exclude the rest of the linear-memory
pool, initially 16 MiB and 19 MiB on `s^9`. A ratio between these
columns would not measure a reduction in total memory.

Native timings include one process invocation. Native memory is peak
resident set size (RSS) from `/usr/bin/time -v`. Additional kTVM counts
give live buffer bytes and nodes.

#### A. Deep Streaming Bitstreams (`lsb_add`, `lsb_trim`)

| Workload (`in → out`) | kVM Wasm (Mem) | kTVM Wasm (Live Buf / Nodes) | kVM LLVM (Peak RSS) | kTVM LLVM (Peak RSS / Live Buf / Nodes) |
|---|---:|---:|---:|---:|
| `lsb_add` 512b (`270 → 136 B`) | `10.12 ms` (`256 KiB`) | **`1.83 ms`** (`1.0 KiB` / 4) | `4.85 ms` (`5.32 MiB`) | **`4.15 ms`** (**`1.20 MiB`** / `1.0 KiB` / 2) |
| `lsb_add` 4,096b (`2.0 → 1.0 KiB`) | *Stack overflow* | **`1.23 ms`** (`8.0 KiB` / 4) | `5.55 ms` (`10.59 MiB`) | **`4.71 ms`** (**`1.34 MiB`** / `8.0 KiB` / 2) |
| `lsb_add` 16,384b (`8.0 → 4.0 KiB`) | *Stack overflow* | **`4.17 ms`** (`32.0 KiB` / 4) | `11.10 ms` (`35.27 MiB`) | **`4.50 ms`** (**`1.34 MiB`** / `32.0 KiB` / 2) |
| `lsb_add` 65,536b (`32 → 16 KiB`) | *Stack overflow* | **`12.69 ms`** (`128 KiB` / 4) | *SIGSEGV* (`108.9 MiB`) | **`5.34 ms`** (**`1.47 MiB`** / `128 KiB` / 2) |
| `lsb_trim` 500b (`133 → 71 B`) | `4.31 ms` (`128 KiB`) | **`2.61 ms`** (`256 B` / 5) | `3.96 ms` (`5.35 MiB`) | `4.78 ms` (**`1.22 MiB`** / `256 B` / 1) |
| `lsb_trim` 2,000b (`508 → 258 B`) | *Stack overflow* | **`0.42 ms`** (`1.0 KiB` / 5) | `3.50 ms` (`5.46 MiB`) | `4.20 ms` (**`1.22 MiB`** / `1.0 KiB` / 1) |
| `lsb_trim` 16,000b (`4.0 → 2.0 KiB`) | *Stack overflow* | **`2.13 ms`** (`8.0 KiB` / 5) | `6.54 ms` (`16.71 MiB`) | **`3.98 ms`** (**`1.34 MiB`** / `8.0 KiB` / 1) |

#### B. Polymorphic Structural Lists (`Examples/poly.k`)

| Workload (`in → out`) | kVM Wasm (Mem) | kTVM Wasm (Live Buf / Nodes) | kVM LLVM (Peak RSS) | kTVM LLVM (Peak RSS / Live Buf / Nodes) |
|---|---:|---:|---:|---:|
| `poly.length` $L=200$ (`476 → 16 B`) | `11.67 ms` (`448 KiB`) | **`9.18 ms`** (`1.3 KiB` / 44) | `5.23 ms` (`7.35 MiB`) | `5.55 ms` (**`1.47 MiB`** / `1.1 KiB` / 26) |
| `poly.length` $L=1000$ (`2.7 KiB → 16 B`) | `37.08 ms` (`1.25 MiB`) | **`22.89 ms`** (`8.0 KiB` / 44) | **`6.28 ms`** (`11.96 MiB`) | `8.90 ms` (**`1.47 MiB`** / `8.0 KiB` / 26) |
| `poly.reverse` $L=200$ (`476 → 476 B`) | `17.17 ms` (`64 KiB`)* | **`2.44 ms`** (`10.0 KiB` / 407) | **`3.60 ms`** (`5.32 MiB`) | `4.35 ms` (**`1.34 MiB`** / `9.2 KiB` / 355) |
| `poly.reverse` $L=1000$ (`2.7 → 2.7 KiB`) | `63.75 ms` (`320 KiB`)* | **`3.81 ms`** (`51.0 KiB` / 2,007) | **`3.90 ms`** (`7.38 MiB`) | `5.09 ms` (**`1.97 MiB`** / `47.1 KiB` / 1,755) |
| `poly.split_by` $L=200$ (`485 → 494 B`) | `24.50 ms` (`320 KiB`)* | **`9.41 ms`** (`6.2 KiB` / 248) | **`5.55 ms`** (`7.37 MiB`) | `6.68 ms` (**`1.47 MiB`** / `6.1 KiB` / 234) |
| `poly.split_by` $L=1000$ (`2.7 → 2.7 KiB`) | `74.95 ms` (`1.25 MiB`)* | **`27.73 ms`** (`29.7 KiB` / 1,048) | **`5.43 ms`** (`10.31 MiB`) | `15.59 ms` (**`1.72 MiB`** / `31.6 KiB` / 1,034) |

*\*Note: kVM Wasm's serialized output wire on polymorphic `reverse` / `split_by` is `9,904 B` at $L=1000$ vs. `2,784 B` for kTVM (`3.56×` smaller wire payload) due to KVM emitting unspecialized open-schema envelopes.*

#### C. Deep Divide-and-Conquer Karatsuba Arithmetic (`lib/integer.k`)

| Workload (`in → out`) | kVM Wasm (Mem) | kTVM Wasm (Live Buf / Nodes) | kVM LLVM (Peak RSS) | kTVM LLVM (Peak RSS / Live Buf / Nodes) |
|---|---:|---:|---:|---:|
| `times` 64b×64b (`51 → 45 B`) | **`5.88 ms`** (`1.13 MiB`) | `7.36 ms` (`3.3 KiB` / 137) | `5.20 ms` (`7.68 MiB`) | **`4.90 ms`** (**`1.65 MiB`** / `2.9 KiB` / 92) |
| `times` 256b×256b (`147 → 141 B`) | **`11.41 ms`** (`1.50 MiB`) | `26.66 ms` (`5.9 KiB` / 204) | `12.81 ms` (`10.05 MiB`) | **`8.66 ms`** (**`1.65 MiB`** / `5.4 KiB` / 136) |
| `times` 1024b×1024b (`531 → 525 B`) | **`103.01 ms`** (`3.88 MiB`) | `177.26 ms` (`12.2 KiB` / 285) | `91.33 ms` (`15.73 MiB`) | **`46.73 ms`** (**`1.65 MiB`** / `11.5 KiB` / 192) |
| `s^9` (`987654321^512`, `21 → 3,838 B`) | **`2,021 ms`** (`41.75 MiB`) | `4,665 ms` (`55.2 KiB` / 361) | `3,629 ms` (`48.48 MiB`) | **`1,136 ms`** (**`1.72 MiB`** / `53.4 KiB` / 242) |

#### D. Speculative RFC 8259 JSON Parsing (`lib/djson.k` `parse_json`)

| Workload (`in → out`) | kVM Wasm (Mem) | kTVM Wasm (Live Buf / Rollbacks) | kVM LLVM (Peak RSS) | kTVM LLVM (Peak RSS / Live Buf / Nodes) |
|---|---:|---:|---:|---:|
| `djson` 29 B (`471 → 817 B`) | `66.06 ms` (`320 KiB`) | **`17.38 ms`** (`4.7 KiB` / 1) | *Runtime error (exit 3)* | **`6.18 ms`** (**`3.22 MiB`** / `4.5 KiB` / 149) |
| `djson` 60 objs (`4.3 → 3.9 KiB`) | `626.40 ms` (`2.63 MiB`) | **`499.10 ms`** (`21.6 KiB` / 60) | *Runtime error (exit 3)* | **`89.83 ms`** (**`3.22 MiB`** / `21.3 KiB` / 170) |

---

### 2.2 Persistent Multi-Op `poly` Harness (`harness/cli.mjs`)

Each iteration included `reverse`, `concat`, `split_by`, `get_nth` and
`length`. The evaluation and total columns are independently reported
measurements. For native kTVM at $L=1{,}000$, the reported evaluation
time exceeds the total by 0.068 ms. The data do not support deriving
a precise boundary cost by subtraction.

| Suite Size | Backend | Total Mean (ms/iter) | Pure Eval (ms/iter) | Min (ms) | Relative Total Speed |
|---|---|---:|---:|---:|---:|
| **$L = 200$** | `wasm-in-process` (kVM Wasm) | `47.344` | `0.655` | `41.609` | 1.00× |
| **$L = 200$** | `ktvm-wasm-opt` (kTVM Wasm) | **`10.985`** | `10.722` | `10.499` | **4.31× faster vs. kVM Wasm** |
| **$L = 200$** | `llvm` (kVM LLVM persistent) | **`1.614`** | **`1.382`** | `1.259` | **2.04× faster vs. kTVM LLVM** |
| **$L = 200$** | `ktvm-llvm-opt` (kTVM LLVM persistent) | `3.298` | `2.707` | `3.101` | 1.00× |
| **$L = 1,000$** | `wasm-in-process` (kVM Wasm) | `271.819` | `2.955` | `251.680` | 1.00× |
| **$L = 1,000$** | `ktvm-wasm-opt` (kTVM Wasm) | **`56.307`** | `54.738` | `54.423` | **4.83× faster vs. kVM Wasm** |
| **$L = 1,000$** | `llvm` (kVM LLVM persistent) | **`5.567`** | **`3.321`** | `5.215` | **3.10× faster vs. kTVM LLVM** |
| **$L = 1,000$** | `ktvm-llvm-opt` (kTVM LLVM persistent) | `17.252` | `17.320` | `16.999` | 1.00× |

---

## 3. Interpreting this run

- **List operations.** At 1,000 elements, the persistent Wasm harness
  reported 271.819 ms for kVM and 56.307 ms for kTVM. The corresponding
  native times were 5.567 ms and 17.252 ms. The small kVM Wasm evaluation
  time relative to its total suggests examining the cost of crossing
  the JavaScript and Wasm boundary.
- **Deep recursion.** Several kVM calls exhausted the Wasm stack. Native
  kVM also failed on the largest addition. kTVM completed those cases.
  These input sizes describe the tested programs and environments.
  They do not set a general recursion limit.
- **Repeated squaring.** On `s^9`, kTVM took less time on the native
  target and more on Wasm. Native kTVM used 1.72 MiB peak RSS compared
  with 48.48 MiB for kVM. The measurements do not isolate the effects
  of lookup tables, allocation, or scheduling.
- **JSON parsing.** Both Wasm engines finished. Native kVM exited with
  status 3 on both cases, so the native comparison has only one time
  per input.

Native `perf` samples gave a further indication of where kTVM spent time.

| Workload | Node and channel management | Scheduler and dispatch | Schema traversal | Table arithmetic |
| --- | ---: | ---: | ---: | ---: |
| `s^9` | ~34% | ~13% | ~11% | ~7% |
| JSON, 60 objects | ~29% | ~14% | ~25% | Unreported |

These are selected sample categories. The [paired compiler experiments](../../harness/experiments/README.md)
vary individual passes to investigate some of these costs.
