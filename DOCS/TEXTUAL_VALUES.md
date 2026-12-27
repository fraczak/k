# Textual K values

`k-parse` and `k-print` translate between readable trees and the binary
[schema+payload stream](../codecs/WIRE_FORMAT.md).

This notation describes values at the boundary of a K program. The syntax
of K relations is unchanged. Use [codecs](CODECS.md#codec-commands) such
as `k-json` and `k-int` for external JSON and numeric meanings.

## Strings and labels

| Value notation | K value |
| --- | --- |
| `hello` or `'hello'` | Unit variant with the tag `hello` |
| `'hello world'` | Unit variant whose tag contains a space |
| `"hello world"` | A `string[]` containing eleven Unicode scalar values |
| `""` | The empty `string[]` |
| `nil` | A unit variant tagged `nil` |
| `42` | A unit variant tagged `42` |

In a value position, double quotes construct an ordinary
[`list[unicode[]]`](../core.k) with the same pattern as `k-utf8`.
No primitive string type is needed. In a label position, such as the
key in `{"full name":"Łódź",mode:static}`, either kind of quote delimits
the label. The postfix form `{"Łódź" 'full name', static mode}` describes
the same product. Bare labels start with an ASCII letter, digit or
underscore. Subsequent characters may also include `?` and `!`.

When updating older `.kv` files, replace double-quoted **tags** with bare
or single-quoted labels. For example, if `static` is a tag, change
`{"mode":"static"}` to `{"mode":static}`. The key can keep its quotes.

Double-quoted literals accept JSON escapes, including surrogate pairs.
Single-quoted labels also accept `\'` for an apostrophe. Unpaired
surrogates are invalid. The parser preserves the scalar sequence exactly.

```sh
printf '%s\n' '[hello,"hello","Łódź 🦉",nil,""]' |
  node codecs/k-parse.mjs | node codecs/k-print.mjs
```

This prints `[hello,"hello","Łódź 🦉",nil,""]`. The printer follows the
carried pattern at each position. An empty string and the tag `nil` share
the same value tree. Under `string[]` it prints `""`. Under an ordinary
list or a bare tag pattern it prints `nil`. The printer keeps structural
notation for other lists and for characters whose encoding would change
if written as a literal. Use `k-print --debug` for a JSON dump of the
pattern and tree.

## JavaScript

```js
import { parseValue, printValue } from "@fraczak/k";

const value = parseValue('{mode:static,title:"Łódź"}');
console.log(printValue(value));
```

This prints `{mode:static,title:"Łódź"}`. The printer uses the pattern to
choose the notation. `JSON.stringify(value)` serializes only the tree,
so it gives the same result for `parseValue('""')` and `parseValue('nil')`.

The package's `run(script, data)` also calls `parseValue` when `data` is a
JavaScript string. To pass arbitrary text as a K string, use
`run(script, JSON.stringify(text))`. Passing `'hello'` directly supplies the
tag `hello`.

## Trees and shorthand

Products map labels to child values. Variants select a tag and payload.
The empty product `{}` is the unit leaf.

```text
{}
{x:{},y:{}}
{succ:{succ:{zero:{}}}}
```

An atomic label abbreviates a unit variant. The last tree can also be
written as `{succ:{succ:zero}}`.

Square-bracket notation such as `[a,b]` abbreviates a tree with numeric labels
`0` and `1`. It denotes an indexed product. A one-element array has the same
singleton ambiguity described below. K lists use `cons` and `nil`.

The corresponding K relation constructs the successor tree as follows.

```k
{} |zero |succ |succ
```

`k-print` emits boundary notation, with shorthand where available.
The REPL renders the relation-style value and its envelope instead.

## Singleton ambiguity

A single-child tree such as `{"item":{}}` could mean either a singleton
product or a variant. Its pattern decides which.

Outside string literals, the parser derives these patterns by default.

- Empty nodes become closed products.
- Multiple children form closed products.
- Single children form open unions.

Use an open product filter when you need to convert the parsed singleton into
a product. Fully closed patterns validate the existing product/variant kind
without that conversion.

## Commands

Run the examples from the repository root.

```sh
printf '%s\n' '{"x":{},"y":{}}' |
  node codecs/k-parse.mjs | node codecs/k-print.mjs
```

This prints `{x:{},y:{}}`. To encode a singleton product, use

```sh
printf '%s\n' '{"item":{}}' |
  node codecs/k-parse.mjs --input-type '?{ {} item, ... }' |
  node codecs/k-print.mjs
```

This prints `{item:{}}`. The open input pattern selects the product
interpretation. The emitted header contains the closed product `{{} item}`.
Use `node codecs/show.mjs` in the pipeline to inspect the envelope on
stderr while passing the frame to `k-print`.

`--input-type` accepts a filter script or file.
`--input-pattern` accepts a property-list pattern as JSON or a file.
Supply at most one of these options. `k-parse` reads a value from a file
if given a filename, or from stdin otherwise.

`k-print` decodes the carried pattern and payload before rendering.
The text by itself may not retain all envelope distinctions, so compare
patterns as well as rendered payloads when checking conformance.

For source programs and compiled artifacts, see [file formats](FILE_FORMATS.md).
