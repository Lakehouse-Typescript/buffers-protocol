# buffers-protocol

Protocol Buffers for TypeScript and JavaScript: a schema compiler, typed
generator, runtime, and `protoc` plugin for Proto2, Proto3, and Editions.

[Quick start](#install) · [Development](#development) · [License](#license)

The project targets modern Node.js and browsers. Generated messages use plain
TypeScript objects, and 64-bit integer fields use `bigint` so their full wire
range stays precise.

## Install

```sh
npm install buffers-protocol
```

## Quick start

```ts
import { compileProtoFiles, createMessage, decodeMessage, encodeMessage, parseProto } from 'buffers-protocol';

const schema = compileProtoFiles([
  parseProto('syntax = "proto3"; message Order { string id = 1; }', 'orders.proto'),
]);
const order = createMessage(schema, 'Order', { id: 'order-123' });
const bytes = encodeMessage(schema, 'Order', order);
const received = decodeMessage(schema, 'Order', bytes);
```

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

ProtoJSON parsing uses the last value for duplicate fields and oneof members.
Set `rejectDuplicateFields: true` to reject duplicates and conflicting oneof
members. Use `parseMessageJson()` when duplicate keys in the original JSON
text need to be detected.

The compiler accepts `.proto` source files directly. The `protoc-gen-protobuf-typescript`
plugin also accepts standard `CodeGeneratorRequest` messages, so generated
bindings fit into existing Protocol Buffers workflows.
Comments from `.proto` source and descriptor `SourceCodeInfo` are available on
schema spans and appear as JSDoc on generated files, types, fields, enum values,
services, and methods. Plugin diagnostics use the original line and column when
the request includes source information.

Use the CLI to generate bindings directly from source files:

```sh
npm exec -- buffers-protocol generate --proto-path proto --out-dir generated proto/api.proto
```

Generated bindings specialize eligible Proto2, Proto3 and Editions messages.
They support scalar fields, explicit presence, enums, oneofs, and recursive or
repeated length-delimited messages. Imported fields can use the runtime codec
while the surrounding message keeps its generated codec. Maps support string,
boolean and integer keys with scalar, enum or message values. Map keys use their string
representation in the TypeScript object. Proto3 custom options can extend the
standard Protobuf option messages. Generated decoders also handle ordinary fields
in messages with extension ranges. The standard codec handles registered
extensions, required fields, groups, unknown fields and duplicate singular
messages when needed. Both paths preserve wire validation and the same message representation.

The runtime preserves map entries containing unknown closed-enum values in
`unknownFieldsSymbol`. Set `preserveUnknownFields: false` to omit those entries
when decoding.

The runtime specializes encoding for common scalar-only Proto3 messages and
decoding for scalar fields in nested Proto3 messages. The standard decoder
handles other fields and wire cases.

Runtime and generated decoding omit empty `$extensions` sets on Proto3 messages
without extension ranges by default. Messages with extensions retain their
extension storage. Set `omitEmptyExtensions: false` to retain empty sets in
decoded objects. Generated `decode` methods accept the same options as
`decodeMessage`. Creation retains the usual representation.

```ts
import { decodeMessage } from 'buffers-protocol/runtime';
import { Order } from './generated/orders_pb.js';

const message = decodeMessage(schema, 'orders.Order', bytes, {
  omitEmptyExtensions: false,
});

const generatedMessage = Order.decode(bytes, { omitEmptyExtensions: false });
```

Use `--fast-binary=false`, `fastBinary: false` or `fast_binary=false` to
generate the standard codecs and reduce the size of the generated bindings.

Encoding, decoding and initialization checks use a default nesting limit of 100.
The runtime APIs accept a `recursionLimit` up to `MAX_MESSAGE_RECURSION` (512).
Larger limits use that maximum. Cyclic message objects produce a `WireFormatError`.

## TextFormat

Read and write [Protobuf TextFormat](https://protobuf.dev/reference/protobuf/textformat-spec/)
with the same schema and message objects used by the binary and ProtoJSON APIs.

```ts
import { parseMessageText, stringifyMessageText } from 'buffers-protocol/runtime';

const message = parseMessageText(schema, 'orders.Order', 'id: 42');
const text = stringifyMessageText(schema, 'orders.Order', message);
```

TextFormat supports registered extensions and MessageSet type names.
Parsing accepts `maxBytes` and `recursionLimit`. Printing accepts
`recursionLimit`, `expandAny` for registered message types, and
`printUnknownFields` for wire-field inspection.

The npm package exposes the `protoc-gen-protobuf-typescript` plugin. When its
executable is on `PATH`, `protoc` discovers it by name:

```sh
protoc --proto_path=proto --protobuf-typescript_out=. proto/api.proto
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

Generated APIs provide `get<Field>`, `has<Field>`, and `clear<Field>` helpers
for fields with explicit presence. Getters return the stored value or its
protobuf default while `has<Field>` reports whether the field is present.
Extension reads follow the same model: `ExtensionSet.get()` and `.has()` expose
stored presence, while `getExtensionValue(schema, message, extension)` returns
the stored value or its protobuf default without changing presence.

Binary encoding validates field names, map objects, and oneof selections. Set a oneof with
its group name and a `{ case, value }` object, using a field name from the group
as `case`.

When you edit a decoded message and forward it to a newer service, use
`cloneMessage()` to retain unknown wire fields along with extensions and
oneof state:

```ts
import { cloneMessage, encodeMessage } from 'buffers-protocol/runtime';

const updated = cloneMessage(schema, 'orders.Order', decodedOrder);
updated.status = 'shipped';
const bytes = encodeMessage(schema, 'orders.Order', updated);
```

`cloneMessage()` also copies nested messages, maps, and repeated fields, so the
updated message can be changed independently of the decoded value.

## License

Apache License 2.0. See [LICENSE](LICENSE).
