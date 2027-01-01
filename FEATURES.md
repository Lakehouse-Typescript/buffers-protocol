# Buffers Protocol features

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Guide](GUIDE.md)

## Compile schemas

- Parse Proto2, Proto3 and Editions files and resolve their imports.
- Use the source locations in compiler diagnostics to find and resolve type references.

## Generate TypeScript

- Generate typed messages with the compiler or its `protoc` plugin.
- Represent 64-bit integer fields with `bigint` to retain precision.

## Exchange messages

- Encode and decode binary messages using generated code or runtime descriptors.
- Convert messages to ProtoJSON or TextFormat for text-based workflows.

[Generated code](README.md#generated-code) · [Schema descriptors](README.md#schema-descriptors) · [Report compiler errors](README.md#report-compiler-errors)
