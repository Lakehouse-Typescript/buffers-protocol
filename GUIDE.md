# Protocol Buffers schemas, codecs and diagnostics

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Features](FEATURES.md)

[Compile a schema at runtime](#compile-a-schema-at-runtime) · [Generated code](#generated-code) · [ProtoJSON](#protojson) · [TextFormat](#textformat) · [Schema descriptors](#schema-descriptors) · [Numeric batches](#numeric-batches)

## Compile a schema at runtime

Use `buffers-protocol/compiler` to parse and link a schema once. Reuse it
with `buffers-protocol/runtime` to encode and decode each message.

```ts
import { compileProtoFiles, parseProto } from 'buffers-protocol/compiler';
import { createMessage, decodeMessage, encodeMessage } from 'buffers-protocol/runtime';

const schema = compileProtoFiles([
  parseProto('syntax = "proto3"; message Order { string id = 1; }', 'orders.proto'),
]);
const order = createMessage(schema, 'Order', { id: 'order-123' });
const bytes = encodeMessage(schema, 'Order', order);
const received = decodeMessage(schema, 'Order', bytes);
console.log(received.id); // order-123
```

## Generated code

The CLI reads `.proto` source files directly. To use `protoc` instead, put the
`protoc-gen-protobuf-typescript` executable of this package on `PATH`:

```sh
protoc --proto_path=proto --protobuf-typescript_out=. proto/shop.proto
```

The compiler bundles the standard Google Protocol Buffers `.proto` sources
from v37.0, including well-known types, `descriptor.proto`, compiler plugin
definitions, and Edition feature options. These imports are available through
the compiler API and CLI without additional source files.

Generated message types reflect field presence. Implicit scalar fields, maps,
and repeated fields are available with their protobuf defaults. Fields with
explicit presence and oneof groups are optional. Proto2 required fields and
Editions `LEGACY_REQUIRED` fields are required in factory inputs and checked by
the generated runtime methods. Field properties use lowerCamel names where
they are unique; colliding names retain distinct proto names.

Nested type names flatten with underscores. Stable numeric suffixes keep
generated exports distinct when protobuf names flatten to the same name.
Schema types can also use JavaScript built-in names such as `Object`, `Map` and
`Uint8Array`. Generated bindings keep those export names.

Generated APIs provide `get<Field>`, `has<Field>`, and `clear<Field>` helpers
for fields with explicit presence. Getters return the stored value or its
protobuf default while `has<Field>` reports whether the field is present.
Extension reads follow the same model: `ExtensionSet.get()` and `.has()` expose
stored presence, while `getExtensionValue(schema, message, extension)` returns
the stored value or its protobuf default without changing presence.

Binary encoding validates field names, map objects, and oneof selections. Set a oneof with
its group name and a `{ case, value }` object, using a field name from the group
as `case`.

When writing binary, ProtoJSON or TextFormat, use `"true"` and `"false"` for
boolean map keys. Write integer keys as decimal strings within the declared
range, such as `"0"`, `"-2"` or `"9007199254740993"`. Aliases such as `"01"`
and `"-0"` raise `WireFormatError` because two entries could otherwise become
one. String keys keep their spelling. Regenerate existing fast binary codecs
to apply these checks.

Comments from `.proto` files appear as JSDoc on generated files, types, fields,
enum values, services and methods.

Each message has its own encoder and decoder. Use `--fast-binary=false`,
`fastBinary: false` or `fast_binary=false` to generate smaller files that use
the codec of the runtime instead. Both write the same bytes and read the same
messages.

### Decoding options

Generated `decode` methods accept the same options as `decodeMessage`.

For schemas without extension ranges, decoding omits `$extensions` by default.
Set `omitEmptyExtensions: false` to include an empty set.

```ts
const message = Order.decode(bytes, { omitEmptyExtensions: false });
```

The decoder keeps unrecognized fields, fields with a different wire type and
unknown values of closed enums in `unknownFieldsSymbol`. The encoder writes
them back on the next round trip. Set `preserveUnknownFields: false` to drop them.

Encoding, decoding and initialization checks use a default nesting limit of 100.
The runtime APIs accept a `recursionLimit` up to `MAX_MESSAGE_RECURSION` (512).
Larger limits use that maximum. Cyclic message objects produce a `WireFormatError`.

### Budget a nested message

For `message Node { Node child = 1; }`, two nested empty children encode as
`0a 02 0a 00`. Pass `{ maxBytes: 4 }` to `decodeMessage` for the whole tree.
With a three-byte budget the decoder reports a size error at the root before parsing. With four bytes and
`recursionLimit: 1`, the decoder reaches the second child and the
`WireFormatError.fieldPath` array contains `["child", "child"]`.

### Copying messages

The copying, ProtoJSON, and TextFormat snippets extend the runtime example
that calls `compileProtoFiles`. Append each snippet separately to that example.

When you edit a decoded message and forward it to a newer service, use
`cloneMessage()` to retain unknown wire fields along with extensions and
oneof state:

```ts
import { cloneMessage } from 'buffers-protocol/runtime';

const updated = cloneMessage(schema, 'Order', received);
updated.id = 'order-456';
const forwarded = encodeMessage(schema, 'Order', updated);

console.log(received.id); // order-123
console.log(decodeMessage(schema, 'Order', forwarded).id); // order-456
```

Generated bindings provide the same deep copy as `Order.clone(received)`.
Both APIs copy nested messages, maps, repeated fields, byte arrays and the
original extension storage shape. Each copy owns its unknown wire fields.

### Forwarding across schema versions

Use the same reader schema to decode, clone, edit and encode a binary message.
For example, an older service using the generated shop bindings from the README
can update the customer while carrying newer fields through to the next reader.

```ts
import { Order } from './generated/shop_pb.js';

export function renameCustomer(bytes: Uint8Array, customer: string): Uint8Array {
  const updated = Order.clone(Order.decode(bytes));
  updated.customer = customer;
  return Order.encode(updated);
}
```

A merged payload can contain several alternatives of a `oneof`. The
[last case on the wire wins](https://protobuf.dev/programming-guides/proto3/#oneof-features).
For example, if a future payment token precedes a known card, the card stays
selected after a customer edit. The opposite order keeps the future token
selected. Use a schema with all the alternatives when editing payment itself.

Adapters that project plain objects can carry the original non-enumerable
`unknownFieldsSymbol` array through each message by reference. It holds the
raw wire fragments and their order relative to known oneof cases. Use
`cloneMessage()` for an independent copy before editing.

## ProtoJSON

```ts
import { parseMessageJson, stringifyMessage } from 'buffers-protocol/runtime';

const json = stringifyMessage(schema, 'Order', order);
const parsed = parseMessageJson(schema, 'Order', json);
```

`fromJson` and `toJson` do the same with values that are already parsed. Prefer
`parseMessageJson` for JSON text: it reads unquoted 64-bit integers exactly,
which `JSON.parse` rounds.

Enum fields accept declared names and decimal integers such as `1` and `"1"`.
A custom JSON name takes precedence over a quoted integer. Closed enums
require a declared number on input and output, including for `0`. Open
enums preserve other signed 32-bit numbers. With `ignoreUnknownFields`, an
unrecognized enum name leaves the last recognized value in place.

Use `{ emitDefaultValues: true }` to include implicit scalar defaults and
empty lists and maps, even on partial objects. Explicit fields retain their
presence. A present empty wrapper such as `{ paid: {} }` for a `BoolValue`
prints as `{"paid":false}`.

By default, the last value wins for repeated keys, alternate spellings of a
field and competing members of a `oneof`. Pass `{ rejectDuplicateFields: true }`
to `parseMessageJson` to check the original text, including keys inside maps,
`Struct` objects and `Any` envelopes.

On input, `parseMessageJson` and `fromJson` normalize integer map keys.
For example, `"01"` and `"1"` refer to the same integer key and to two distinct
string keys. For an integer map, `rejectDuplicateFields` rejects that pair.

## TextFormat

Read and write [Protobuf TextFormat](https://protobuf.dev/reference/protobuf/textformat-spec/)
with the same schema and message objects used by the binary and ProtoJSON APIs.

```ts
import { parseMessageText, stringifyMessageText } from 'buffers-protocol/runtime';

const message = parseMessageText(schema, 'Order', 'id: "order-123"');
const text = stringifyMessageText(schema, 'Order', message);
```

TextFormat supports registered extensions and MessageSet type names.
Parsing accepts `maxBytes` and `recursionLimit`. Printing accepts
`recursionLimit`, `expandAny` for registered message types, and
`printUnknownFields` for wire-field inspection.

## Schema descriptors

Schema descriptors preserve Proto2 defaults and Editions defaults on singular
non-oneof fields with explicit presence. Byte defaults use `Uint8Array` to
retain their exact octets, and string defaults are validated as UTF-8.

Descriptors read from `protoc` retain each serialized options message as
`rawOptionsBytes` on a `$protobuf_options_wire` entry. Tooling can inspect custom,
standard, and Edition-specific option data from generated schema descriptors.
Enum and enum value options are available on `EnumDescriptor.options` and
`EnumDescriptor.valueOptions`; oneof options are available on
`MessageDescriptor.oneofOptions`.
Generated runtime descriptors contain runtime-retained option data by default,
while source-retained options remain available during compilation and plugin
customization. Set `includeSourceOptions: true` in `generateTypeScript`, pass
`--include-source-options` (or `--include-source-options=true`) to the CLI, or
set the plugin parameter `include_source_options=true` to include
source-retained data in generated descriptors.

For Edition 2024 and later, the CLI resolves `import option` definitions for
custom option compilation while keeping generated modules focused on selected
schemas and their regular imports.

Comments and source positions are available on the spans of a compiled schema.
Generated descriptors leave them out. Errors of the `protoc` plugin use the
original line and column when the request includes source information.

## Numeric batches

After building, run `node scripts/benchmark-numeric-batch.mjs` to measure
25,000-row batches with repeated fixed32, sint32 and uint32 fields.
The [benchmark](scripts/benchmark-numeric-batch.mjs) compares fresh
`Array.from` conversions with reusing three fixed-length arrays and reports
encoding, decoding and typed-array output times separately. It checks every
value against the input columns. For fixed-length batches, refill the arrays
after the synchronous encoder returns. For a shorter final batch, resize
each array to the current row count before encoding.

Run `node scripts/benchmark-wide-varints.mjs` to time 300,000 values in each
of four width distributions and decode 50,000 shipment records with packed
`int64` identifiers and microsecond timestamps. The benchmark verifies every
decoded column against its original `bigint` values outside the timed interval.

## Report compiler errors

Use the same diagnostic branch for source text and linked files.

```ts
import { tryParseProto, tryCompileProtoFiles } from 'buffers-protocol/compiler';

const parsed = tryParseProto('syntax = "proto3"; message Item {}', 'item.proto');
const result = parsed.ok ? tryCompileProtoFiles([parsed.file]) : parsed;
if (result.ok) console.log(result.schema);
else for (const issue of result.diagnostics) console.log(issue.code, issue.location);
```

`parseProto` handles syntax first. For parsed files, use `compileProtoFiles` to throw on linking errors, or `tryCompileProtoFiles` to display the same diagnostics in an editor. A successful result includes the schema and warnings.

```ts
import { compileProtoFiles, parseProto, ProtoCompileError, tryCompileProtoFiles } from 'buffers-protocol/compiler';

const files = [parseProto('syntax = "proto3"; message Order { Missing item = 1; }', 'order.proto')];
try {
  compileProtoFiles(files);
} catch (error) {
  if (!(error instanceof ProtoCompileError)) throw error;
  console.log(error.diagnostics[0]?.code);
}
const result = tryCompileProtoFiles(files);
if (!result.ok) console.log(result.diagnostics[0]?.code);
// Both calls report unresolved-type.
```

## Narrow caught errors

Import `isProtoDiagnostic` from `buffers-protocol` or
`buffers-protocol/errors`. `isProtoDiagnostic(error, 'invalid-syntax')`
narrows `error.code` to `'invalid-syntax'`. Pass several values to match any
of them, or just `error` to match the class.

## Development

```sh
npm install
npm run build
npm test
```

Run the upstream Protobuf conformance suite with `npm run test:conformance`.
The script verifies and builds the pinned upstream sources in a temporary
directory. It requires CMake, Ninja, a C++ compiler, curl, unzip and SHA-256
tools. Linux x86-64 uses the pinned `protoc` download. Set `PROTOBUF_PROTOC`
to a `protoc` 35.1 executable on other platforms. Set
`PROTOBUF_CONFORMANCE_DIR` to reuse a build directory across runs.
The runner includes recommended cases and enables strict duplicate-field
parsing for the suite's duplicate-key checks.

### Check binary round trips

Include a leading `U+FEFF` in a string field and in a map key. The wire
fixtures preserve both values and check that decoded bytes remain independent
of the input buffer.

```sh
npm run build
node --test test/wire.test.mjs
```
