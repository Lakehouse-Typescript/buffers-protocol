# Buffers Protocol — Protocol Buffers for TypeScript

Compile Protocol Buffers schemas and generate typed message codecs for TypeScript and JavaScript. Use the schema compiler, runtime, or `protoc` plugin with Proto2, Proto3, and Editions.

Node.js 20+ · [`buffers-protocol` on npm][lh-pkg] · [Ecosystem][lh-hub]

[Quick start](#quick-start) · [Schema descriptors](#schema-descriptors) · [Features](https://github.com/Lakehouse-Typescript/buffers-protocol/blob/main/FEATURES.md) · [Generated code](#generated-code) · [ProtoJSON](#protojson) · [TextFormat](#textformat) · [Development](#development) · [License](#license)

The project targets modern Node.js and browsers. Generated messages use plain
TypeScript objects, and 64-bit integer fields use `bigint` so their full wire
range stays precise.

## Install

```sh
npm install buffers-protocol
```

## Quick start

Use the [generated code](#generated-code) path for a schema you ship with
your application. For schemas supplied at runtime, use the [schema descriptors](#schema-descriptors).

Describe your messages in `proto/shop.proto`:

```proto
syntax = "proto3";
package shop.v1;

enum OrderStatus {
  ORDER_STATUS_UNSPECIFIED = 0;
  ORDER_STATUS_PAID = 1;
}

message Order {
  int64 id = 1;
  string customer = 2;
  OrderStatus status = 3;
  repeated string items = 4;
  oneof payment {
    string card_token = 5;
    int64 invoice_number = 6;
  }
}
```

Generate `generated/shop_pb.ts` from it:

```sh
npx buffers-protocol generate --proto-path proto --out-dir generated proto/shop.proto
```

Save the following as `order.mts` beside the `generated` directory. With
Node.js 22.18 or later, run `node order.mts`. The first two lines are
`7n Ada` and `tok_1`. In the JSON line, the 64-bit ID is the string `"7"`,
which preserves integer precision across JSON consumers.

```ts
import { Order, OrderStatus } from './generated/shop_pb.ts';

const order = Order.create({
  id: 7n,
  customer: 'Ada',
  status: OrderStatus.ORDER_STATUS_PAID,
  items: ['book'],
  payment: { case: 'cardToken', value: 'tok_1' },
});

const bytes = Order.encode(order);
const decoded = Order.decode(bytes);

console.log(decoded.id, decoded.customer); // 7n Ada
if (decoded.payment?.case === 'cardToken') console.log(decoded.payment.value); // tok_1
console.log(JSON.stringify(Order.toJson(decoded)));
```

For a `tsc` build that emits JavaScript, import `./generated/shop_pb.js`.

### Compile a schema at runtime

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

`cloneMessage()` also copies nested messages, maps, and repeated fields, so the
updated message can be changed independently of the decoded value.

## ProtoJSON

```ts
import { parseMessageJson, stringifyMessage } from 'buffers-protocol/runtime';

const json = stringifyMessage(schema, 'Order', order);
const parsed = parseMessageJson(schema, 'Order', json);
```

`fromJson` and `toJson` do the same with values that are already parsed. Prefer
`parseMessageJson` for JSON text: it reads unquoted 64-bit integers exactly,
which `JSON.parse` rounds.

The last value wins when a field or a oneof occurs twice. Set
`rejectDuplicateFields: true` to reject such input. Duplicate keys in the text
can only be found by `parseMessageJson`.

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

## License

Apache License 2.0. See [LICENSE](LICENSE).

[lh-pkg]: https://www.npmjs.com/package/buffers-protocol
[lh-hub]: https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs
