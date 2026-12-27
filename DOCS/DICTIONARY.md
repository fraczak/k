# Glossary

These terms are used throughout the [documentation](README.md).

| Term | Meaning |
| --- | --- |
| **Relation** | A set of ordered pairs of values. For a fixed instance, a pure K expression relates each left value to at most one right value. |
| **Converse** | The relation obtained by exchanging the two values in every pair. The [converse of a projection](RELATIONS.md#converse) can be multivalued. |
| **Value** | A finite tree built from products and tagged variants. |
| **Document** | A pair `(P, v)` with `P` a closed pattern and `v` a value of `P`. |
| **Product** | A finite map from labels to values. A product expression applies every field relation to the same input. Openness is a property of a product pattern. |
| **Variant** | One tag and its payload. A union schema lists possible tags; `\|tag` constructs a variant. |
| **Unit** | The empty product `{}`. |
| **Ordered choice** | `<f, g, ...>` tries arms in source order. Only ordinary failure permits the next arm to run. |
| **Schema** | A structural description of products and tagged unions, possibly recursive. |
| **Pattern** | A graph of schema constraints, including open positions and shared variables. Closed, fully determined patterns describe concrete schemas. |
| **Filter** | A relation `?P` that constrains the schema and leaves the payload unchanged. |
| **Named pattern** | A template declared as `name[A, ...] = P;` and instantiated as `name[argument, ...]`. |
| **Knot** | A binding `P = X` that makes occurrences of `X` refer back to a node in a recursive pattern. |
| **Envelope** | A pair `(P, v)` of a pattern and a value encoded under that pattern. The header can contain open products and unions. |
| **Effective pattern** | [The pattern used for binding](PRODUCT_ENVELOPES.md). Close precisely the product nodes reached by the payload. Preserve the remaining constraints and graph sharing. |
| **Signature** | The joint pattern graph derived for a relation, also called its contract. The roots constrain the two sides. Shared nodes express equality of patterns. Values at those nodes can differ. |
| **Closed instance** | A pair of closed patterns satisfying the signature together, including all sharing constraints. |
| **Canonical skeleton** | The normalized structure of a named pattern with a separate port for each open leaf position. |
| **Routing vector** | Arguments connecting caller parameters, repeated variables, and wildcards to a canonical skeleton's ports. |
| **Content hash** | The `@hash` of a normalized definition. Named-pattern constraints also depend on their routing arguments. |
| **Alias** | A local friendly name for a canonical relation or pattern. |
| **Wire stream** | The binary representation of an envelope followed by a payload encoded under it. |
| **Codec** | A translator between an external representation and enveloped K values. |
| **Contract derivation** | Compiler propagation and unification of pattern constraints, with fixed-point iteration for recursive relation groups. |
| **Specialization** | Adapting a relation or execution artifact to a particular input envelope. The KIR-P, kVM, and kTVM passes use different mechanisms. |
| **Partial failure** | Ordinary undefinedness during execution, distinct from a schema contradiction or system error. |
| **Object / library** | Stored compiled definitions: `.ko` has an entry relation; `.klib` has no main entry. |
| **KIR-P** | Portable relation and pattern export from compiled objects. |
| **kVM** | Register-based execution representation, with polymorphic templates and specialized artifacts. |
| **kTVM** | Transducers over packed channels with a demand-driven scheduler. |
| **uVM** | Structural control and synchronous transducer kernels sharing a tagged value representation. |
| **Carrier** | The layout or transport used across a boundary. A compiled polymorphic carrier has a closed layout. In a binding, `wire` and `live` select how the complete call travels. |
| **Representation contract** | Proposed agreement on how an implementation carries a value and supports each required observation, conversion and lifetime. |
| **Immediate** | A small value whose bits fit directly in a machine word. |
| **Span** | A range of bits in a retained buffer, interpreted under a pattern. A polymorphic adapter may give it a private index. |
| **Handle** | A typed reference that a live session resolves to a resource. Its numeric representation has no portable K meaning. |
| **Provider** | A host implementation of an operation. A required import supplies a foreign relation. An optional provider can substitute for an existing K body. |
| **Lease** | A request's claim on a live resource. A queued operation needs its own reference until completion or safe cancellation. |
| **Write set** | Proposed upper bound on the input resource positions a provider may overwrite. The adapter must preserve all observable input versions. |

A contract's input pattern constrains the input schema. The relation can
still be undefined for individual values that satisfy the pattern.

Canonicalization normalizes structural graphs; the implementation does not
provide general semantic equality of programs. For patterns, distinguish the
canonical skeleton from the routing constraints of an alias.

See [patterns](PATTERNS.md), [file formats](FILE_FORMATS.md),
[compiler architecture](ARCHITECTURE.md), and the
[foreign binding design](FOREIGN_RELATIONS_DESIGN.md).
