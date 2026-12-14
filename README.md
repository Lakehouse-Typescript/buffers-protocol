# buffers-protocol

Protocol Buffers for TypeScript and JavaScript: a schema compiler, typed
generator, runtime, and `protoc` plugin for Proto2, Proto3, and Editions.

The project targets modern Node.js and browsers. Generated messages use plain
TypeScript objects, and 64-bit integer fields use `bigint` so their full wire
range stays precise.

## Install

```sh
npm install buffers-protocol
```

## Development

```sh
npm install
npm run build
npm test
```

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
