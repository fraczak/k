# Documentation

Start with [Getting started](GETTING_STARTED.md) for a complete walkthrough,
or [try the browser REPL](https://fraczak.github.io/k/).

## Language and tools

| Guide | Contents |
| --- | --- |
| [Relations, documents and execution](RELATIONS.md) | Pairs of values, closed instances of a signature, converses and the direction of evaluation |
| [Patterns and relations](PATTERNS.md) | Core syntax, filters, named patterns, scope, and canonical identity |
| [REPL](REPL.md) | Session state, loading, codecs, engines, and exports |
| [File formats and tools](FILE_FORMATS.md) | [Object commands](FILE_FORMATS.md#object-commands), source, libraries and kVM artifacts |
| [Standalone binaries](STANDALONE.md) | Native and Wasm compilers, polymorphic entry points and runners |
| [Embedding uVM](STANDALONE.md#embedding-interfaces) | Implemented wire providers, live imports, suspension and CPU images |
| [Textual values](TEXTUAL_VALUES.md) | Unicode strings, tags, singleton ambiguity, and the JavaScript parser and printer |
| [Using and writing codecs](CODECS.md) | [Codec commands](CODECS.md#codec-commands), module contract and a complete example |
| [Wire format](../codecs/WIRE_FORMAT.md) | Pattern framing, binary payload encoding, and safe vs. trusted ingress |
| [Factorization](../factorization/README.md) | The common kTVM and uVM executable layout, the monomorphic factor and both envelope transformations |
| [Product envelopes](PRODUCT_ENVELOPES.md) | How a value closes visited products before unification and when unselected alternatives stay open |
| [Glossary](DICTIONARY.md) | The vocabulary used in these guides |

## Foreign relations

Start with [a polymorphic selector](../harness/experiments/handles/README.md).
It runs `second` on ordinary k-wire input and on resources already held
by the host, then composes selection with two foreign calls.

1. [Representation contracts](FOREIGN_RELATIONS_DESIGN.md#representation-contracts)
   explain when a compiled relation can use immediate bits, a span or a
   typed handle, and which observations must remain possible.
2. [Foreign binding context](../foreign/README.md) specifies canonical names,
   binding time, provider ABI and resource write contracts. See the
   [list example](../foreign/README.md#a-first-example) and [K pattern](../foreign/context.k).
3. [Provider protocols for K](../foreign/protocols.pdf) ([source](../foreign/protocols.tex))
   explain how calls coordinate through shared and newly created locations.
   See the [proofs](SEMANTICS.md#provider-protocols) and
   [scheduling experiments](../harness/experiments/synchronization/README.md#provider-protocols).

The [current embedding APIs](STANDALONE.md#embedding-interfaces) take
bindings directly from the host. The [implementation plan](FOREIGN_RELATIONS_DESIGN.md#evidence-and-remaining-work)
distinguishes working mechanisms from proposed compiler and loader support.

## Papers

| Paper | Repository copy | Scope |
| --- | --- | --- |
| [K: the programming language](https://zenodo.org/records/23652382) | [PDF](../paper/k-paper.pdf) · [Source](../paper/k-paper.tex) | Language, contracts, and canonical definitions |
| [kTVM: A Packed-Wire Execution Model and Compiler for K](https://zenodo.org/records/24653605) | [PDF](../paper/k-transducer-compiler.pdf) · [Source](../paper/k-transducer-compiler.tex) | Transducers, specialization, splicing and optimization |
| Integrating Transducers into a Procedural Virtual Machine for General-Purpose Processors | [PDF](../paper/uvm.pdf) · [Source](../paper/uvm.tex) | Structural execution, synchronous kernels and foreign calls |

The first two papers describe their published revisions. They use
“document” for a tree interpreted under a schema and “partial function”
for a pure relation read from left to right. These guides make the
closed schema part of the [document](RELATIONS.md#values-and-documents)
and treat single-valuedness as a property of that reading. The language
paper's “concurrent choice” is called “ordered choice” here. A product
supplies the same input to every field. An implementation can evaluate
those fields sequentially.

## Implementation

- [Compiler and runtime](ARCHITECTURE.md)
- [Semantics and compiler verification](SEMANTICS.md)
- [Contract derivation](TYPE_DERIVATION.md)
- [Pattern unification, minimization and canonical order](PATTERN_OPERATIONS.md)
- [KIR-P export](KIR_V1.md)
- [kVM execution](KVM_EXECUTION_MODEL.md)
- [kTVM packed-wire transducer VM](KTVM_SPEC.md)
- [Profiling and benchmarks](PROFILING_AND_TRACING.md) and [reproducing experiments](../harness/experiments/README.md)
- [WebAssembly backend](../backends/wasm/README.md)
- [LLVM backend](../backends/llvm/README.md)

For contributions, read [AGENTS.md](../AGENTS.md) and the
[test guide](../tests/README.md). See also the
[VS Code extension](../k-vscode/README.md) and [release history](../CHANGELOG.md).

## Archive

- [kVM and kTVM measurements from November 2026](archive/KVM_VS_KTVM_COMPARATIVE_STUDY.md)
