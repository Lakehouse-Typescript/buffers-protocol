# Changelog

## 0.1.1 (unreleased)

- **Breaking** Decode Proto3 messages without extension ranges without an empty `$extensions` set by default. Set `omitEmptyExtensions: false` to retain the previous shape.
- Expose decoding options in generated bindings, including specialized Proto3 decoding with empty extension sets omitted.
- Add TextFormat parsing and printing, including registered extensions, expanded Any values and unknown wire-field inspection.
- Add the `omitEmptyExtensions` runtime decoding option for Proto3 messages.
- Generate specialized binary codecs by default. Set `fastBinary: false` to use the standard codecs.
- Specialize direct encoding for common scalar-only Proto3 messages.
- Reuse the scalar decoder for eligible nested Proto3 messages.
- Reuse the signed 64-bit varint reader in the runtime decoder.
- Reuse cached field plans when decoding nested Proto3 messages.
- Skip the required-field walk for decoded Proto3 trees with no required fields or extensions.
- Decode imported message fields through the runtime in generated bindings.
- Generate specialized Proto3 oneof decoders, including nested and scalar variants.
- Generate specialized Proto3 oneof encoders and support strict optional-property checks in generated decoders.
- Preserve wire order when merging nested messages, oneofs, maps, groups and extensions.
- Select active oneof variants directly during runtime encoding and initialization checks.
- Validate the message tree once before encoding and check required fields as each message is written.
- Reuse that validation in generated nested writers.
- Bound runtime message recursion at 512 and retain independent copies of decoded and cloned byte fields.
- Preserve generated schema names that match JavaScript built-ins.
- Reuse map-entry descriptors and write map values directly into the output buffer.
- Generate specialized codecs for string-keyed scalar, open-enum and message maps.
- Extend specialized map codecs to boolean and integer keys.
- Preserve map entries with unknown closed-enum values as unknown fields.
- Specialize eligible Proto2 and Editions codecs, including explicit presence and closed enums.
- Decode ordinary fields directly in messages with extension ranges.
- Support Proto3 custom options on standard descriptor option messages.
- Preserve leading U+FEFF characters in decoded strings and plugin fields.
- Support Proto2 group extensions in source and compiler-plugin descriptors.
- Accept quoted floating-point values and URL-safe base64 in ProtoJSON.
- Validate ProtoJSON Unicode, float ranges and FieldMask paths.
- Ignore unknown enum names when `ignoreUnknownFields` is enabled.
- Support empty `Any` values in ProtoJSON.
- Apply last-value-wins semantics to duplicate ProtoJSON fields and oneof members. Set `rejectDuplicateFields` for strict parsing.
- Reuse field descriptors in generated bindings and limit binary field tags to five bytes.
- Add the upstream Protobuf conformance runner to the development workflow.

## 0.1.0

- Initial release of the Protocol Buffers compiler, typed generator, and runtime for TypeScript and JavaScript.
- Support Proto2, Proto3, and Editions with a standalone CLI and a `protoc` plugin.
- Include binary and ProtoJSON codecs, extension support, and generated TypeScript descriptors.
