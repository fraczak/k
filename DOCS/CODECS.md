# Using and writing codecs

A codec converts between external data and a K value with a pattern.
The shell tools exchange [binary wire frames](../codecs/WIRE_FORMAT.md).
The [REPL](REPL.md) uses the same codec modules directly.

A foreign adapter can use a codec at an explicit conversion boundary.
For example, the [selection experiment](../harness/experiments/handles/README.md)
checks that a selected value is a list of K integers, prints it with
[the integer codec](../codecs/int.mjs), checks the signed 32-bit range
and constructs the provider's `Int32Array`. It parses the final result
back into a K list for export. The provider defines its own representation.
A live handle to its storage cannot be sent as a k-wire value.

## Codec commands

Run the modules with `node` from the repository root or use the installed
commands after `npm link`. Each command supports `--help`.

| Installed command | Module from the repository root | Purpose |
| --- | --- | --- |
| `k-parse` | `codecs/k-parse.mjs` | Encode a [textual K value](TEXTUAL_VALUES.md) as a wire frame |
| `k-print` | `codecs/k-print.mjs` | Render a wire frame as a textual K value |
| `k-show` | `codecs/show.mjs` | Print the value and filter to stderr and forward the frame unchanged on stdout |
| `k-unit` | `codecs/unit.mjs` | Produce unit without reading stdin, or print it |
| `k-int` | `codecs/int.mjs` | Convert decimal integers and integer lists to and from signed bit trees |
| `k-ieee` | `codecs/ieee.mjs` | Convert floating-point text to and from binary64 records |
| `k-utf8` | `codecs/utf8.mjs` | Convert UTF-8 text to and from the Unicode scalar list `string[]` |
| `k-utf16` | `codecs/utf16.mjs` | Convert UTF-16 bytes to and from the same `string[]` representation |
| `k-json` | `codecs/json.mjs` | Derive a schema per document, mapping objects to products and arrays to indexed products |
| `k-djson` | `codecs/djson.mjs` | Use one recursive JSON schema with binary tries for objects and arrays |

The external codecs (`k-unit` through `k-djson`) use `--parse` to encode
data and `--print` to decode it. This round trip prints `42`.

```sh
printf '42\n' | node codecs/int.mjs --parse | node codecs/int.mjs --print
```

For Unicode text, `k-parse` reads the literal `"Łódź"` and `k-utf8 --parse`
reads the raw text `Łódź`. Both produce the same `string[]` frame.
`k-print` includes the quotes on output. `k-utf8 --print` emits the text itself.

Choose `k-json` when a program can use the fields of a particular document
directly. Choose `k-djson` when it needs one schema across documents, as
in the [JSON library example](#ieee-and-json-libraries).

## Module contract

The runtime stores the pattern in `value.pattern`. On the wire, the
[frame header](../codecs/WIRE_FORMAT.md#pattern-framing) encodes that
pattern under the fixed `pattern[]` schema defined in [core.k](../core.k).
The wire format does not bring those definitions into a K program's scope.
See [library names and scope](FILE_FORMATS.md#library-names-and-scope)
for how to import them.

A standard text codec exports two functions and may include help text.

- `parse(text)` returns a `Value` with a pattern and throws on invalid input.
- `print(value)` returns external text and throws if it cannot represent the value.
- `doc` describes the syntax and representation.

The REPL identifies a codec by its file name. Input uses a selected codec.
Output tries all loaded codecs and displays each successful rendering.

Import helpers from `codecs/runtime/codec-sdk.mjs`:

| Helper | Purpose |
| --- | --- |
| `Value.product` / `Value.variant` | Construct structural values |
| `isProduct` / `isVariant` | Recognize values structurally |
| `withPattern` | Attach a pattern to a value |
| `patternFromFilter` | Derive a normalized pattern from k source |
| `encodeToWire` / `decodeWire` | Convert enveloped values to/from binary streams |
| `decodeWireLazy` | Decode with bitstream-backed value access |
| `runCodecCLI` | Entrypoint detection, flags, stdin/stdout, and wire conversion |

For external buffers use `decodeWire(buffer, { trusted: false })`.
The [low-level decoder](../codecs/WIRE_FORMAT.md#javascript-decoder)
can skip full validation when called without options. Open product
markers still require a walk to determine which products occur. The CLI runner
requests validation by default.

Use `patternFromFilter` to derive fixed schemas from K source. Codecs whose structure depends on external input,
such as JSON, can derive document-specific patterns.

A codec may return an open product pattern with a complete product
value. In the REPL and on k-wire, [the value fixes its fields](PRODUCT_ENVELOPES.md)
before relation binding. The [encoder](../codecs/WIRE_FORMAT.md#witness-derived-patterns)
records every actual field in the header.

## Complete example

Save this as `codecs/yesno.mjs`. It maps `yes`/`no` to unit variants under
the boolean schema:

```js
#!/usr/bin/env node
import {
  Value, isProduct, isVariant, withPattern, patternFromFilter, runCodecCLI
} from "./runtime/codec-sdk.mjs";

const BOOL_PATTERN = patternFromFilter("?< {} false, {} true >");
export const doc = "Boolean codec: accepts yes or no.";

export function parse(text) {
  const word = text.trim();
  const tag = word === "yes" ? "true" : word === "no" ? "false" : null;
  if (!tag) throw new Error("expected yes or no");
  return withPattern(Value.variant(tag, Value.product({})), BOOL_PATTERN);
}

export function print(value) {
  if (!isVariant(value) || !isProduct(value.value) ||
      Object.keys(value.value.product).length !== 0) {
    throw new Error("expected a boolean unit variant");
  }
  if (value.tag === "true") return "yes";
  if (value.tag === "false") return "no";
  throw new Error("expected true or false");
}

runCodecCLI(import.meta.url, { parse, print, doc });
```

From the repository root:

```sh
printf 'yes\n' | node codecs/yesno.mjs --parse |
  node codecs/yesno.mjs --print
```

This prints `yes`. In the REPL:

```text
:codec load codecs/yesno.mjs
:input yesno.mjs yes
```

The REPL displays the structural value and `yesno.mjs: yes`.

## CLI behavior

`runCodecCLI(import.meta.url, { parse, print, doc })` acts only when the module
is invoked as the entrypoint:

- `--parse` reads external input and writes a binary schema+payload stream.
- `--print` validates and reads that stream in `safe` mode (or skips upfront
  payload validation when combined with `--trusted`) and writes the external
  rendering.
- `-h` / `--help` writes usage and `doc`.
- Errors go to stderr and cause a nonzero exit.

Text rendering normally adds a newline. Modules handling binary external input
can set `readBuffer: true`; `addNewline: false` suppresses the output newline.
A zero-argument `parse` can produce a value without reading stdin, as the unit
codec does.

The pattern is selected from the parsed value, a module-supplied pattern, or
witness derivation. General wire semantics are specified in
[WIRE_FORMAT.md](../codecs/WIRE_FORMAT.md).

## IEEE and JSON libraries

`lib/djson.k` supplies operations such as `get`, `nth`, `set`,
`del`, `push`, `keys`, and `values` for the `k-djson` representation.

`lib/integer.k` and `lib/ieee.k` each define their own bit patterns
and can be compiled independently. `lib/generic.k` uses text patterns
from `core.k`. `lib/djson.k` combines definitions from all three of
`core.k`, `lib/generic.k` and `lib/ieee.k`. Its `number[]` uses the IEEE
`float64[]` representation.

In the REPL, load `core.k`, `lib/generic.k`, `lib/ieee.k`, then
`lib/djson.k`. On the CLI, pass each library to the next compilation
with `--lib`. In the example below, compiling IEEE with the preceding
library carries its definitions forward for JSON. IEEE itself needs
no imports.

`lib/ieee.k` contains the binary64 representation, constructors, classification
predicates (`zero_float64?`, `finite_float64?`, `inf_float64?`, `nan_float64?`),
negation (`negate_float64`), and rational/integer conversions
(`ratio_to_float64`, `bits_to_float64`). Its `float64[]` fields (`0_sign`,
`1_exp11` with MSB-to-LSB bit fields `00`..`10`, and `2_fraction` with
MSB-to-LSB bit fields `00`..`51`) sort in UTF-8 byte order so that the 64 payload
bits on `k-wire` appear in IEEE-754 big-endian word order. Heavy floating-point
arithmetic is in `Examples/ieee-arithmetics.k`; load that file after
`lib/ieee.k` when arithmetic is needed. IEEE text parsing and formatting are
handled at boundaries by `codecs/ieee.mjs`, while JSON decimal number parsing
lives inside `lib/djson.k`.

`lib/djson.k` defines `parse_json`: `string[]` → `djson[]`, entirely in k.
It consumes one complete RFC 8259 JSON document, including nested containers,
Unicode escapes, and decimal numbers rounded to binary64. Invalid JSON, unpaired
surrogate escapes, and numbers that overflow to infinity are undefined.
For example, decode UTF-8 to a k string, then parse that string in k:

```sh
node objects/compile.mjs core.k /tmp/core.klib
node objects/compile.mjs --lib /tmp/core.klib \
  --use 'byte[] ascii[] bmp_hi_common[] bmp_hi_private_use[] plane0[] plane_02_10[] unicode[] string[]' \
  lib/generic.k /tmp/generic.klib
node objects/compile.mjs --lib /tmp/generic.klib lib/ieee.k /tmp/ieee.klib
node objects/compile.mjs --lib /tmp/ieee.klib \
  --use 'bit[] bits[] list[] byte[] ascii[] bmp_hi_common[] bmp_hi_private_use[] plane0[] plane_02_10[] unicode[] string[]' \
  --use 'bool[] false? true? order[] lt? eq? gt? opt[] reverse trim_bits inc_bits btrie[] btrie_empty btrie_get btrie_set btrie_del btrie_entries_raw btrie_max_key btrie_bfs_values string_to_bits bits_to_string' \
  --use 'sign[] float64[] pos_zero neg_zero finite_float64? ratio_to_float64' \
  lib/djson.k /tmp/djson.klib
printf '%s' '{"answer":42}' | node codecs/utf8.mjs --parse |
  node k.mjs --lib /tmp/djson.klib --use parse_json 'parse_json' |
  node codecs/djson.mjs --print
```

This prints `{"answer":42}`. The parser and the output codec use the same recursive JSON schema.

The IEEE library can also convert bit sequences directly to `float64[]` and
format them with `codecs/ieee.mjs`:

```sh
node codecs/unit.mjs --parse |
  node k.mjs --lib /tmp/ieee.klib --use bits_to_float64 '{} |_ |0 |1 |0 |1 |0 |1 bits_to_float64' |
  node codecs/ieee.mjs --print
```

The result is `42`. For arithmetic, compile the optional layer against the same IEEE library
using explicit `--use` bindings:

```sh
node objects/compile.mjs --lib /tmp/ieee.klib \
  --use 'bit[] sign[] exp11[] frac52[] float64[] all_ones_exponent? exp0 finite_float64? frac0 inf_float64? nan_float64? neg_inf neg_zero negate_float64 pos_inf pos_zero qnan zero_exponent? zero_float64?' \
  Examples/ieee-arithmetics.k /tmp/ieee-arithmetics.klib
```

## Browser bundling and verification

`scripts/build-repl-html.mjs` bundles a curated set of codecs as self-contained
ES modules in the virtual filesystem. The browser shim supplies pattern
derivation and disables CLI entrypoint behavior. It loads modules through Blob
URLs without exposing codec runtime helper files in the VFS.

A new codec needs explicit inclusion in that build to be available in the
standalone browser REPL.

Check valid and invalid input, round trips, shape rejection in `print`, CLI
help, and REPL loading. Existing examples are in `tests/test-codecs.mjs` and
`tests/test-repl.mjs`. Run `npm run test:full` to check both after changing codec behavior.
