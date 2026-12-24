import assert from "node:assert/strict";
import test from "node:test";
import { compileProtoFiles, generateTypeScript, parseProto, ProtoCompileError, tokenizeProto, wellKnownProtoSources } from "../dist/index.js";

test("parses and links the bundled Google Protocol Buffers source set", () => {
  const files = [...wellKnownProtoSources].map(([name, source]) => parseProto(source, name));
  const schema = compileProtoFiles(files);
  assert.equal(files.length, 20);
  assert.ok(schema.messages.has("google.protobuf.FileDescriptorProto"));
  assert.ok(schema.messages.has("google.protobuf.Api"));
  assert.ok(schema.messages.has("google.protobuf.compiler.CodeGeneratorRequest"));
});

test("lexer decodes protobuf string escapes and skips comments", () => {
  const tokens = tokenizeProto(`// header\noption\n/* body */ "line\\n\\x41\\u03bb"`, "escape.proto");
  assert.deepEqual(tokens.slice(0, 2).map((token) => token.text), ["option", '"line\\n\\x41\\u03bb"']);
  assert.equal(tokens[1].value, "line\nAλ");
  assert.equal(tokens.at(-1).kind, "eof");
});

test("matches protoc octal and leading-zero numeric literal rules", () => {
  const schema = compileProtoFiles([parseProto(`
    syntax = "proto2";
    message Values {
      optional int32 octal = 1 [default = 010];
      optional float exponent = 2 [default = 0e2];
    }
  `)]);
  const fields = schema.messages.get("Values").fields;
  assert.equal(fields[0].defaultValue, 8);
  assert.equal(fields[1].defaultValue, 0);

  assert.throws(() => parseProto('syntax = "proto3"; message M { int32 value = 08; }'), /leading zero must be in octal/);
  assert.throws(() => parseProto('syntax = "proto2"; message M { optional int32 value = 1 [default = 08]; }'), /leading zero must be in octal/);
  assert.throws(() => parseProto('syntax = "proto2"; message M { optional float value = 1 [default = 00.5]; }'), /octal numbers must be integers/);
});

test("parses Proto3 declarations, maps, oneofs, options, imports, and services", () => {
  const file = parseProto(`
    syntax = "proto3";
    package sample.v1;
    import public "common.proto";
    option java_package = "org.example";

    enum State { STATE_UNKNOWN = 0; STATE_READY = 1; }
    message Request {
      string request_id = 1 [json_name = "id"];
      map<string, State> states = 2;
      oneof payload {
        bytes raw = 3;
        string text = 4;
      }
      message Detail { int64 count = 1; }
      Detail detail = 5;
    }
    service Lookup {
      rpc Get (Request) returns (Request.Detail);
      rpc Watch (stream Request) returns (stream Request);
    }
  `, "sample.proto");

  assert.equal(file.syntax, "proto3");
  assert.equal(file.packageName, "sample.v1");
  assert.deepEqual(file.imports.map((item) => [item.path, item.modifier]), [["common.proto", "public"]]);
  assert.equal(file.options[0].value, "org.example");
  const request = file.declarations.find((item) => item.kind === "message");
  assert.equal(request.fields[1].mapKeyType, "string");
  assert.equal(request.fields[1].type, "State");
  assert.equal(request.oneofs[0].fields[0].oneof, "payload");
  assert.equal(request.messages[0].name, "Detail");
  const service = file.declarations.find((item) => item.kind === "service");
  assert.equal(service.methods[1].clientStreaming, true);
  assert.equal(service.methods[1].serverStreaming, true);
});

test("parses Proto2 groups, required fields, extensions, and negative enum values", () => {
  const file = parseProto(`
    syntax = 'proto2';
    package legacy;
    message Envelope {
      required int32 id = 1;
      optional group Header = 2 { optional string source = 1; }
      extensions 100 to max;
      extend Envelope { optional string trace = 101; }
    }
    enum Signed { ZERO = 0; NEGATIVE = -1; }
  `, "legacy.proto");

  const message = file.declarations.find((item) => item.kind === "message");
  assert.equal(message.fields[0].label, "required");
  assert.equal(message.fields[1].name, "header");
  assert.equal(message.fields[1].group.name, "Header");
  assert.equal(message.extensionRanges[0].start, 100);
  assert.equal(message.extensionRanges[0].end, 536_870_911);
  assert.equal(message.extensionRanges[0].verification, "unverified");
  assert.deepEqual(message.extensionRanges[0].declarations, []);
  assert.equal(message.extends[0].fields[0].number, 101);
  const enumeration = file.declarations.find((item) => item.kind === "enum");
  assert.equal(enumeration.values[1].number, -1);
});

test("preserves source comments as spans and generated TypeScript documentation", () => {
  const file = parseProto(`// File documentation.\r
syntax = "proto3";\r
// Message documentation.\r
message Documentation {\r
  /**\r
   * Field documentation.\r
   * A second line.\r
   */\r
  string display_name = 1; // Inline field note.\r
  oneof payload {\r
    // Oneof variant note.\r
    bytes raw = 2;\r
  }\r
}\r
// Color type documentation.\r
enum Color {\r
  // Unknown color value.\r
  COLOR_UNKNOWN = 0;\r
}\r
`, "documentation.proto");

  const message = file.declarations.find((declaration) => declaration.kind === "message");
  const field = message.fields.find((declaration) => declaration.name === "display_name");
  const variant = message.fields.find((declaration) => declaration.name === "raw");
  assert.equal(file.span.leadingComments, "File documentation.");
  assert.equal(message.span.leadingComments, "Message documentation.");
  assert.equal(field.span.leadingComments, "Field documentation.\nA second line.");
  assert.equal(field.span.trailingComments, "Inline field note.");
  assert.equal(variant.span.leadingComments, "Oneof variant note.");
  assert.equal(variant.span.start.line, 12);
  const color = file.declarations.find((declaration) => declaration.kind === "enum");
  assert.equal(color.span.leadingComments, "Color type documentation.");
  assert.equal(color.values[0].span.leadingComments, "Unknown color value.");

  const output = generateTypeScript(compileProtoFiles([file]))[0].content;
  assert.match(output, /\* File documentation\./);
  assert.match(output, /\* Message documentation\./);
  assert.match(output, /\* Field documentation\.\n[ \t]+\* A second line\./);
  assert.match(output, /\* Inline field note\./);
  assert.match(output, /\* Oneof variant note\./);
  assert.match(output, /\/\*\*\n \* Color type documentation\.\n \*\/\nexport const Color/);
  assert.match(output, /\/\*\*\n \* Color type documentation\.\n \*\/\nexport type Color/);
  assert.match(output, /\/\*\*\n   \* Unknown color value\.\n   \*\/\n  "COLOR_UNKNOWN"/);
});

test("keeps blank-separated documentation paragraphs detached from declarations", () => {
  const file = parseProto(`// First detached file paragraph.
// Continued file paragraph.

// Second detached file paragraph.

// Attached file documentation.
syntax = "proto3";

// Detached message paragraph.

// Attached message documentation.
message Notes {}
`, "detached-comments.proto");
  const message = file.declarations[0];

  assert.deepEqual(file.span.leadingDetachedComments, [
    "First detached file paragraph.\nContinued file paragraph.",
    "Second detached file paragraph.",
  ]);
  assert.equal(file.span.leadingComments, "Attached file documentation.");
  assert.deepEqual(message.span.leadingDetachedComments, ["Detached message paragraph."]);
  assert.equal(message.span.leadingComments, "Attached message documentation.");

  const output = generateTypeScript(compileProtoFiles([file]))[0].content;
  assert.match(output, /\/\*\*\n \* First detached file paragraph\.\n \* Continued file paragraph\.\n \*\n \* Second detached file paragraph\.\n \*\n \* Attached file documentation\.\n \*\/\nexport const protobufFileDescriptor/);
  assert.match(output, /\/\*\*\n \* Detached message paragraph\.\n \*\n \* Attached message documentation\.\n \*\/\nexport interface Notes/);
});

test("attaches comments before first declarations, visibility modifiers, and field labels", () => {
  const firstDeclaration = parseProto(`// Bare message documentation.
message Bare {}
`, "bare.proto");
  assert.equal(firstDeclaration.span.leadingComments, undefined);
  assert.equal(firstDeclaration.declarations[0].span.leadingComments, "Bare message documentation.");
  const generated = generateTypeScript(compileProtoFiles([firstDeclaration]))[0].content;
  assert.equal((generated.match(/^\s+\* Bare message documentation\.$/gm) ?? []).length, 2);

  const proto2 = parseProto(`syntax = "proto2";
message Legacy {
  // Legacy field documentation.
  optional string name = 1;
  // Group field documentation.
  optional group Header = 2 {}
}
`, "legacy-comments.proto");
  const field = proto2.declarations[0].fields[0];
  const groupField = proto2.declarations[0].fields[1];
  assert.equal(field.span.leadingComments, "Legacy field documentation.");
  assert.equal(field.span.start.line, 4);
  assert.equal(field.span.start.column, 3);
  assert.equal(groupField.span.leadingComments, "Group field documentation.");
  assert.equal(groupField.span.start.column, 3);

  const editions = parseProto(`edition = "2024";
// Exported message documentation.
export message Public {
  // Local enum documentation.
  local enum Internal { INTERNAL_UNSPECIFIED = 0; }
}
`, "visibility-comments.proto");
  const publicMessage = editions.declarations[0];
  assert.equal(publicMessage.span.leadingComments, "Exported message documentation.");
  assert.equal(publicMessage.enums[0].span.leadingComments, "Local enum documentation.");
});

test("parses Edition 2024 imports and symbol visibility, and Edition 2026 files", () => {
  const file = parseProto(`
    edition = "2024";
    import option "custom_options.proto";
    option features.default_symbol_visibility = STRICT;
    export message Public {
      local enum Internal { INTERNAL_ZERO = 0; }
    }
  `, "edition.proto");

  assert.equal(file.edition, 2024);
  assert.equal(file.imports[0].modifier, "option");
  assert.equal(file.declarations[0].visibility, "export");
  assert.equal(file.declarations[0].enums[0].visibility, "local");
  assert.equal(parseProto('edition = "2026"; message Current {}').edition, 2026);
});

test("reports source-aware lexical and syntax errors", () => {
  assert.throws(() => parseProto('message X { string value = 1; ', "broken.proto"), /broken\.proto:1:/);
  assert.throws(() => parseProto('message X { string value = 1 [packed = ;]; }'), /Expected/);
  assert.throws(() => tokenizeProto('message X { /* no close'), /not terminated/);
});

test("rejects malformed lexical literals and retains comment attachment", () => {
  const tokens = tokenizeProto('first\n\n// detached\n\n/* attached */ second // trailing\n// eof', "comments.proto");
  assert.equal(tokens[0].text, "first");
  assert.equal(tokens[1].text, "second");
  assert.equal(tokens[1].leadingComments, "attached");
  assert.equal(tokens[1].leadingDetachedComments[0], "detached");
  assert.match(tokens.at(-1).trailingComments, /eof/);
  assert.equal(tokenizeProto('"😀"')[0].value, "😀");
  assert.equal(tokenizeProto(".5")[0].text, ".5");

  for (const [source, expected] of [
    ["@", /Unexpected character/],
    ["0x", /hexadecimal digit/],
    ["1e+", /Expected exponent digits/],
    ['"line\nbreak"', /raw newline/],
    ['"unterminated', /String literal is not terminated/],
    ['"\\x"', /Hex escapes require/],
    ['"\\u12"', /Unicode escapes require/],
    ['"\\ud800"', /outside the scalar range/],
    ['"\\q"', /Unknown string escape/],
    ['"\\', /Incomplete string escape/],
  ]) {
    assert.throws(() => tokenizeProto(source, "invalid.proto"), expected, source);
  }
});

test("links field types and applies Proto2 and Proto3 presence and packing rules", () => {
  const schema = compileProtoFiles([
    parseProto(`
      syntax = "proto3";
      package linked;
      message Child { string value = 1; }
      enum State { STATE_UNSPECIFIED = 0; STATE_READY = 1; }
      message Record {
        int32 implicit_value = 1;
        optional int32 explicit_value = 2;
        repeated int32 samples = 3;
        Child child = 4;
        State state = 5;
      }
    `, "linked.proto"),
    parseProto(`
      syntax = "proto2";
      package legacy;
      message Record {
        optional int32 optional_value = 1;
        required int32 required_value = 2;
        repeated int32 samples = 3;
      }
    `, "legacy.proto"),
  ]);

  const proto3 = schema.messages.get("linked.Record");
  assert.equal(proto3.fieldsByName.get("implicit_value").presence, "implicit");
  assert.equal(proto3.fieldsByName.get("explicit_value").presence, "explicit");
  assert.equal(proto3.fieldsByName.get("samples").packed, true);
  assert.equal(proto3.fieldsByName.get("child").presence, "explicit");
  assert.deepEqual(proto3.fieldsByName.get("state").type, { enum: "linked.State" });
  const proto2 = schema.messages.get("legacy.Record");
  assert.equal(proto2.fieldsByName.get("optional_value").presence, "explicit");
  assert.equal(proto2.fieldsByName.get("required_value").presence, "required");
  assert.equal(proto2.fieldsByName.get("samples").packed, false);
});

test("validates Proto2 default types, enum values, and integer ranges", () => {
  const valid = compileProtoFiles([parseProto(`
    syntax = "proto2";
    enum Color { RED = 0; BLUE = 1; }
    message Defaults {
      optional int32 minimum = 1 [default = -2147483648];
      optional uint32 maximum = 2 [default = 4294967295];
      optional int64 wide_minimum = 3 [default = -9223372036854775808];
      optional uint64 wide_maximum = 4 [default = 18446744073709551615];
      optional float ratio = 5 [default = 1e100];
      optional double infinity = 6 [default = -inf];
      optional bytes raw = 7 [default = "\\xff"];
      required Color color = 8 [default = BLUE];
      optional sint32 zigzag = 9 [default = -2147483648];
      optional sfixed32 signed_fixed = 10 [default = 2147483647];
      optional fixed32 unsigned_fixed = 11 [default = 4294967295];
      optional sint64 wide_zigzag = 12 [default = -9223372036854775808];
      optional sfixed64 wide_signed_fixed = 13 [default = 9223372036854775807];
      optional fixed64 wide_unsigned_fixed = 14 [default = 18446744073709551615];
      optional string text = 15 [default = "ok"];
      optional bool enabled = 16 [default = true];
    }
  `, "default_values.proto")]);
  assert.equal(valid.messages.get("Defaults").fieldsByName.get("minimum").defaultValue, -(2 ** 31));
  assert.equal(valid.messages.get("Defaults").fieldsByName.get("infinity").defaultValue, -Infinity);
  assert.equal(valid.messages.get("Defaults").fieldsByName.get("color").defaultValue, 1);
  assert.deepEqual(valid.messages.get("Defaults").fieldsByName.get("raw").defaultValue, new Uint8Array([0xff]));

  const invalidFields = [
    ['optional int32 value = 1 [default = "abc"];', /must be an integer/],
    ['optional int32 value = 1 [default = 3.0];', /must be an integer/],
    ['optional int32 value = 1 [default = +3];', /leading plus sign/],
    ['optional double value = 1 [default = +3.0];', /leading plus sign/],
    ['optional string value = 1 [default = 5];', /must be a string/],
    ['optional bool value = 1 [default = 1];', /true or false/],
    ['optional int32 value = 1 [default = 2147483648];', /permitted range/],
    ['optional uint32 value = 1 [default = -1];', /cannot have a negative default/],
    ['optional uint32 value = 1 [default = -0];', /cannot have a negative default/],
    ['optional int64 value = 1 [default = 9223372036854775808];', /permitted range/],
    ['optional uint64 value = 1 [default = 18446744073709551616];', /permitted range/],
    ['optional Color value = 1 [default = MISSING];', /has no value named/],
    ['optional Color value = 1 [default = 0];', /must name an enum value/],
    ['optional Child value = 1 [default = Child];', /cannot have a default value/],
    ['repeated int32 value = 1 [default = 1];', /cannot declare a default value/],
    ['optional int32 value = 1 [default = 1.0];', /must be an integer/],
  ];

  for (const [field, expected] of invalidFields) {
    const source = `syntax = "proto2"; enum Color { RED = 0; } message Child {} message M { ${field} }`;
    assert.throws(() => compileProtoFiles([parseProto(source, "invalid_default.proto")]), expected, field);
  }

  assert.throws(() => compileProtoFiles([parseProto(
    'syntax = "proto2"; message M { optional int32 value = 1 [default = 1, default = 2]; }',
    "duplicate_default.proto",
  )]), /more than once/);
  const oneofDefault = compileProtoFiles([parseProto(
    'syntax = "proto2"; message M { oneof selection { int32 value = 1 [default = 1]; } }',
    "oneof_default.proto",
  )]);
  assert.equal(oneofDefault.messages.get("M").fieldsByName.get("value").defaultValue, 1);
  assert.throws(() => compileProtoFiles([parseProto(
    'syntax = "proto3"; message M { optional int32 value = 1 [default = 1]; }',
    "proto3_default.proto",
  )]), /cannot declare a default value/);

  const invalidSyntax = `syntax = "proto2"; message M { optional string value = 1 [default = -"x"]; }`;
  assert.throws(() => parseProto(invalidSyntax, "invalid_default.proto"), /sign can only precede a numeric value/);
});

test("validates defaults on Proto2 extensions and parses negative infinity", () => {
  const valid = parseProto(`
    syntax = "proto2";
    message Host { extensions 100 to max; }
    extend Host { optional int32 count = 100 [default = 7]; }
  `, "extension_defaults.proto");
  assert.equal(compileProtoFiles([valid]).extensions.get("count").field.defaultValue, 7);

  const invalid = parseProto(`
    syntax = "proto2";
    message Host { extensions 100 to max; }
    extend Host { optional int32 count = 100 [default = "seven"]; }
  `, "invalid_extension_default.proto");
  assert.throws(() => compileProtoFiles([invalid]), /must be an integer/);
  assert.throws(() => parseProto('syntax = "proto2"; message M { optional double value = 1 [default = +inf]; }'), /plus sign/);
});

test("preserves byte defaults and validates string default encoding", () => {
  const schema = compileProtoFiles([parseProto(`
    syntax = "proto2";
    message Defaults {
      optional bytes raw = 1 [default = "\\xC3" "\\xBF" "\\xff"];
      optional string text = 2 [default = "\\xC3" "\\xBF"];
    }
  `, "literal_defaults.proto")]);
  const defaults = schema.messages.get("Defaults");
  assert.deepEqual(defaults.fieldsByName.get("raw").defaultValue, Uint8Array.of(0xc3, 0xbf, 0xff));
  assert.equal(defaults.fieldsByName.get("text").defaultValue, "ÿ");

  assert.throws(() => compileProtoFiles([parseProto(`
    syntax = "proto2";
    message InvalidString { optional string text = 1 [default = "\\xff"]; }
  `, "invalid_utf8_default.proto")]), /valid UTF-8/);
});

test("supports Editions defaults when field presence is explicit", () => {
  const schema = compileProtoFiles([parseProto(`
    edition = "2023";
    message Defaults {
      int32 count = 1 [default = 7];
      bytes raw = 2 [default = "\\xff"];
    }
  `, "edition_defaults.proto")]);
  const defaults = schema.messages.get("Defaults");
  assert.equal(defaults.fieldsByName.get("count").presence, "explicit");
  assert.equal(defaults.fieldsByName.get("count").defaultValue, 7);
  assert.deepEqual(defaults.fieldsByName.get("raw").defaultValue, Uint8Array.of(0xff));

  assert.throws(() => compileProtoFiles([parseProto(`
    edition = "2023";
    option features.field_presence = IMPLICIT;
    message InvalidDefaults { int32 count = 1 [default = 7]; }
  `, "implicit_edition_default.proto")]), /cannot declare a default value/);
});

test("accepts extension and reserved ranges that span the implementation-reserved field numbers", () => {
  const schema = compileProtoFiles([parseProto(`
    syntax = "proto2";
    message Legacy { extensions 100 to max; }
    message NoFields { reserved 1 to max; }
  `, "legacy_ranges.proto")]);

  assert.equal(schema.messages.has("Legacy"), true);
  assert.equal(schema.messages.has("NoFields"), true);
});

test("rejects extension field number collisions across imported definitions", () => {
  const base = parseProto(`syntax = "proto2"; package shared; message Container { extensions 100 to 200; }`, "base.proto");
  const first = parseProto(`syntax = "proto2"; package first; import "base.proto"; extend shared.Container { optional int32 left = 100; }`, "first.proto");
  const second = parseProto(`syntax = "proto2"; package second; import "base.proto"; extend shared.Container { optional int32 right = 100; }`, "second.proto");
  assert.throws(() => compileProtoFiles([base, first, second]), /reuses number 100/);
});

test("parses and verifies Edition extension declarations", () => {
  const base = parseProto(`
    edition = "2023";
    package base;
    message Container {
      extensions 100 to 102 [
        verification = DECLARATION,
        declaration = { number: 100, full_name: ".extensions.trace", type: "string" },
        declaration = { number: 101, full_name: ".extensions.payload", type: ".extensions.Payload" },
        declaration = { number: 102, full_name: ".extensions.old", type: "int32", reserved: true }
      ];
    }
  `, "base.proto");
  const declarations = base.declarations[0].extensionRanges[0].declarations;
  assert.equal(base.declarations[0].extensionRanges[0].verification, "declaration");
  assert.deepEqual(declarations.map(({ number, fullName, type, reserved }) => [number, fullName, type, reserved]), [
    [100, ".extensions.trace", "string", false],
    [101, ".extensions.payload", ".extensions.Payload", false],
    [102, ".extensions.old", "int32", true],
  ]);
  assert.deepEqual(declarations.map(({ span }) => [span.start.line, span.start.column]), [[7, 9], [8, 9], [9, 9]]);

  const definitions = parseProto(`
    edition = "2023";
    package extensions;
    import "base.proto";
    message Payload { string data = 1; }
    extend base.Container {
      string trace = 100;
      Payload payload = 101;
    }
  `, "extensions.proto");
  const schema = compileProtoFiles([base, definitions]);
  assert.equal(schema.extensions.has("extensions.trace"), true);
  assert.equal(schema.extensions.has("extensions.payload"), true);
  assert.throws(() => compileProtoFiles([base, parseProto(`
    edition = "2023";
    package extensions;
    import "base.proto";
    extend base.Container { int32 old = 102; }
  `, "reserved.proto")]), /reserved by base\.Container/);
  assert.throws(() => compileProtoFiles([base, parseProto(`
    edition = "2023";
    package extensions;
    import "base.proto";
    extend base.Container { int32 wrong_type = 100; }
  `, "mismatch.proto")]), /does not match declaration|has type int32/);
});



test("locates Edition extension declaration errors at the declaration", () => {
  const source = [
    'edition = "2023";',
    "message Host {",
    "  extensions 100 to 101 [",
    "    verification = DECLARATION,",
    '    declaration = { number: 99, full_name: "wrong", type: "unknown" }',
    "  ];",
    "}",
  ].join("\n");
  assert.throws(
    () => compileProtoFiles([parseProto(source, "declaration-location.proto")]),
    /declaration-location\.proto:5:5: Extension declaration/,
  );
});

test("applies edition feature settings and validates definitions", () => {
  const schema = compileProtoFiles([parseProto(`
    edition = "2024";
    package options;
    option features.field_presence = IMPLICIT;
    message Sample {
      repeated int32 expanded = 1 [features.repeated_field_encoding = EXPANDED];
      int32 implicit_value = 2;
      Child child = 3 [features.message_encoding = DELIMITED];
    }
    message Child {}
    message ScopeOverrides {
      int32 local_value = 1 [features.field_presence = IMPLICIT];
      repeated int32 expanded_values = 2 [features.repeated_field_encoding = EXPANDED];
    }
  `, "options.proto")]);
  const message = schema.messages.get("options.Sample");
  assert.equal(message.fieldsByName.get("implicit_value").presence, "implicit");
  assert.equal(message.fieldsByName.get("expanded").packed, false);
  assert.equal(message.fieldsByName.get("child").messageEncoding, "delimited");
  const scopeOverrides = schema.messages.get("options.ScopeOverrides");
  assert.equal(scopeOverrides.fieldsByName.get("local_value").presence, "implicit");
  assert.equal(scopeOverrides.fieldsByName.get("expanded_values").packed, false);

  assert.throws(() => compileProtoFiles([parseProto(`
    syntax = "proto3";
    message Invalid { string first = 1; int32 second = 1; }
  `, "invalid.proto")]), ProtoCompileError);
  assert.throws(() => compileProtoFiles([parseProto(`
    syntax = "proto3";
    message Invalid { Missing value = 1; }
  `, "missing.proto")]), /Unknown field type/);
  assert.throws(() => compileProtoFiles([parseProto(`
    edition = "2024";
    message Invalid { optional int32 value = 1; }
  `, "optional-edition.proto")]), /implicit singular cardinality/);
});

test("validates Edition feature names and field applicability", () => {
  const invalid = [
    ['repeated int32 values = 1 [features.field_presence = EXPLICIT];', /Repeated fields can't specify field presence/],
    ['int32 value = 1 [features.repeated_field_encoding = EXPANDED];', /Only repeated fields can specify repeated field encoding/],
    ['int32 value = 1 [features.message_encoding = DELIMITED];', /Only message fields can specify message encoding/],
    ['int32 value = 1 [features.utf8_validation = NONE];', /Only string fields can specify UTF-8 validation/],
    ['int32 value = 1 [features.not_a_real_feature = VALUE];', /Unknown Edition feature/],
  ];
  for (const [field, expected] of invalid) {
    assert.throws(() => compileProtoFiles([parseProto(`edition = "2023"; message Invalid { ${field} }`, "invalid-feature.proto")]), expected);
  }
  assert.throws(() => compileProtoFiles([parseProto('syntax = "proto2"; message Invalid { optional int32 value = 1 [packed = true]; }', "packed-option.proto")]), /packed option can only be specified/);

  const custom = parseProto(`
    edition = "2024";
    import option "google/protobuf/go_features.proto";
    option features.(pb.go).api_level = API_OPAQUE;
    message Record { string name = 1; }
  `, "custom-features.proto");
  const schema = compileProtoFiles([custom]);
  assert.equal(schema.files.get("custom-features.proto").options[0].name, "features.(pb.go).api_level");
  assert.doesNotThrow(() => compileProtoFiles([parseProto(`
    edition = "2026";
    message Limits { int32 value = 1 [features.enforce_proto_limits = PROTO_LIMITS2026]; }
  `, "field-limits-feature.proto")]));
});

test("applies naming style overrides to their declaration names", () => {
  const schema = compileProtoFiles([parseProto(`
    edition = "2024";
    message lower_message {
      option features.enforce_naming_style = STYLE_LEGACY;
      oneof BadChoice {
        option features.enforce_naming_style = STYLE_LEGACY;
        string value = 1;
      }
    }
    enum lower_enum {
      option features.enforce_naming_style = STYLE_LEGACY;
      ZERO = 0;
    }
    service lower_service {
      option features.enforce_naming_style = STYLE_LEGACY;
      rpc lower_method (Request) returns (Response);
    }
    message Request {}
    message Response {}
  `, "style-overrides.proto")]);
  assert.equal(schema.messages.has("lower_message"), true);
  assert.equal(schema.enums.has("lower_enum"), true);
  assert.equal(schema.services.has("lower_service"), true);
});

test("links imported symbols through public imports and enforces visibility", () => {
  const definitions = parseProto(`
    edition = "2024";
    package shared;
    export message Public { string value = 1; }
    local message Private { string value = 1; }
  `, "shared.proto");
  const client = parseProto(`
    edition = "2024";
    package app;
    import "shared.proto";
    message Use { shared.Public value = 1; }
  `, "app.proto");
  const schema = compileProtoFiles([definitions, client]);
  assert.equal(schema.messages.get("app.Use").fields[0].type.message, "shared.Public");
  assert.throws(() => compileProtoFiles([definitions, parseProto(`
    edition = "2024";
    package app;
    import "shared.proto";
    message Use { shared.Private value = 1; }
  `, "private-client.proto")]), /local to shared\.proto/);
  assert.throws(() => compileProtoFiles([definitions, parseProto(`
    edition = "2024";
    package app;
    message Use { shared.Public value = 1; }
  `, "unimported.proto")]), /must be imported/);
});

test("honors Edition 2026 schema size limits and message overrides", () => {
  const oversizedFields = Array.from({ length: 1501 }, (_, index) => `int32 f${index} = ${index + 1};`).join("\n");
  const oversized = parseProto(`edition = "2026"; message Large { ${oversizedFields} }`, "large.proto");
  assert.throws(() => compileProtoFiles([oversized]), /limit of 1500 fields/);
  const allowed = parseProto(`
    edition = "2026";
    message Large {
      option features.enforce_proto_limits = LEGACY_NO_EXPLICIT_LIMITS;
      ${oversizedFields}
    }
  `, "large-allowed.proto");
  assert.equal(compileProtoFiles([allowed]).messages.get("Large").fields.length, 1501);
});

test("reports duplicate declarations and invalid schema combinations", () => {
  const invalid = (source, expected) => {
    let error;
    try { compileProtoFiles([parseProto(source)]); } catch (caught) { error = caught; }
    assert.ok(error instanceof ProtoCompileError);
    if (expected !== undefined) assert.match(error.message, expected);
  };

  invalid('syntax = "proto3"; message Same {} message Same {}', /declared more than once/);
  invalid('syntax = "proto2"; message Set { option message_set_wire_format = "yes"; }', /must be a boolean/);
  invalid('syntax = "proto3"; message Set { option message_set_wire_format = true; }', /not supported in Proto3/);
  invalid('syntax = "proto2"; message Set { option message_set_wire_format = true; optional string value = 1; }', /cannot have fields/);
  invalid('syntax = "proto3"; message M { extensions 100 to 200; }', /Extension ranges are available in Proto2/);
  invalid('syntax = "proto2"; message M { extensions 100 to 200; extensions 150 to 250; reserved 175 to 180; }', /overlaps/);
  invalid('syntax = "proto2"; enum Empty {}', /must declare at least one value/);
  invalid('syntax = "proto2"; enum E { option allow_alias = "yes"; ZERO = 0; ONE = 1; }', /allow_alias option must be a boolean/);
  invalid('syntax = "proto2"; enum E { ZERO = 0; ALSO_ZERO = 0; }', /repeated without allow_alias/);
  invalid('syntax = "proto2"; enum E { ZERO = 0; TOO_BIG = 2147483648; }', /outside the int32 range/);
  invalid('syntax = "proto2"; enum E { ZERO = 0; reserved 2; reserved "HIDDEN"; HIDDEN = 2; }', /reserved/);
  invalid('syntax = "proto3"; service S { rpc Get (Missing) returns (AlsoMissing); }', /unknown message type/);
  invalid('syntax = "proto3"; message M { string first = 1 [json_name = "same"]; string second = 2 [json_name = "same"]; }', /JSON name/);
  invalid('syntax = "proto3"; message M { string value = 1 [json_name = "first", json_name = "second"]; }', /declares json_name more than once/);
  invalid('edition = "2024"; message bad_name { string BadField = 1; }', /should begin with a capital letter|lower_snake_case/);

  const duplicateFile = parseProto('syntax = "proto3"; message Only {}', "duplicate.proto");
  let duplicateError;
  try { compileProtoFiles([duplicateFile, duplicateFile]); } catch (caught) { duplicateError = caught; }
  assert.ok(duplicateError instanceof ProtoCompileError);
  assert.match(duplicateError.message, /provided more than once/);
});

test("covers parser diagnostics, aggregate constants, groups, services, and declarations", () => {
  const groupFile = parseProto(`
    syntax = "proto2";
    option aggregate = { name: 1, [extension.value]: <enabled: true>, combined: [1, true, "text"], values: [] };
    message Outer {
      optional group Header = 1 {
        option deprecated = true;
        message Nested {}
        enum State { ZERO = 0; }
        oneof choice { string name = 2; }
        extend Outer { optional int32 nested_extension = 3; }
        reserved 4 to 5;
        extensions 6 to 7;
        optional string value = 8;
      }
    }
    service Api {
      option deprecated = true;
      rpc Stream (stream Outer) returns (stream Outer) { option deprecated = true; }
      rpc Unary (Outer) returns (Outer);
    }
  `, "grammar.proto");
  assert.equal(groupFile.declarations.find((declaration) => declaration.kind === "service").methods[0].clientStreaming, true);
  assert.equal(groupFile.declarations.find((declaration) => declaration.kind === "message").messages[0].enums[0].name, "State");
  assert.deepEqual(parseProto(`edition = "2024"; message Reserved { reserved HIDDEN, RETIRED; }`).declarations[0].reservedNames, ["HIDDEN", "RETIRED"]);

  for (const source of [
    `message M {} syntax = "proto3";`,
    `syntax = "proto4";`,
    `edition = "2023"; import option "options.proto";`,
    `edition = "2024"; import weak "old.proto";`,
    `unknown;`,
    `syntax = "proto3"; message M { oneof choice { optional int32 value = 1; } }`,
    `edition = "2024"; message M { local int32 value = 1; }`,
    `syntax = "proto3"; service S { unknown; }`,
    `syntax = "proto3"; service S { rpc Get (1) returns (Missing); }`,
    `syntax = "proto3"; message M { int32 value = 9007199254740992; }`,
    `syntax = "proto3"; message 1 {}` ,
    `syntax = "proto2"; option values = [1];`,
    `syntax = "proto2"; option aggregate = { name 1 };`,
  ]) {
    assert.throws(() => parseProto(source, "invalid-grammar.proto"), Error, source);
  }

  const invalidExtensionDeclarations = [
    `unknown: true`,
    `number: 100, number: 100, full_name: ".pkg.ext", type: "int32"`,
    `number: 100`,
    `number: 100, full_name: ".pkg.ext", type: "int32", reserved: "yes"`,
    `1`,
  ];
  for (const declaration of invalidExtensionDeclarations) {
    assert.throws(() => parseProto(`syntax = "proto2"; message M { extensions 100 to 200 [declaration = { ${declaration} }]; }`), Error, declaration);
  }
  assert.throws(() => parseProto(`syntax = "proto2"; message M { extensions 100 to 200 [verification = MAYBE]; }`), /verification must be/);
  assert.throws(() => parseProto(`syntax = "proto2"; message M { extensions 100 to 200 [other = true]; }`), /Unsupported extension range option/);
  assert.throws(() => parseProto(`syntax = "proto2"; message M { extensions 100 to 200 [declaration = 1]; }`), /must be an aggregate/);
});

test("covers linker enum, import, visibility, defaults, and extension validation paths", () => {
  const invalid = (files, expected) => assert.throws(() => compileProtoFiles(files), ProtoCompileError, expected);
  assert.doesNotThrow(() => compileProtoFiles([parseProto(`edition = "2024"; option features.default_symbol_visibility = EXPORT_ALL; message M {}`)]));

  const malformedOptionImport = parseProto(`edition = "2024"; import option "options.proto";`);
  malformedOptionImport.edition = 2023;
  invalid([malformedOptionImport], /requires Edition 2024/);
  invalid([parseProto(`edition = "2024"; import option "options.proto"; import "regular.proto";`)], /follow regular imports/);

  invalid([parseProto(`syntax = "proto3"; enum Open { FIRST = 1; }`)], /must begin with a zero value/);
  const manyValues = Array.from({ length: 1701 }, (_, index) => `VALUE_${index} = ${index};`).join("\n");
  invalid([parseProto(`edition = "2026"; enum Large { ${manyValues} }`)], /limit of 1700 values/);
  invalid([parseProto(`syntax = "proto2"; message M { enum Conflict { ZERO = 0; } optional int32 Conflict = 1; }`)], /conflicts with another declaration/);

  const invalidUtf8 = parseProto(`syntax = "proto2"; message M { optional string value = 1 [default = "valid"]; }`);
  invalidUtf8.declarations[0].fields[0].options[0].value = "\ud800";
  invalidUtf8.declarations[0].fields[0].options[0].stringValueBytes = undefined;
  invalid([invalidUtf8], /valid UTF-8/);
  assert.equal(compileProtoFiles([parseProto(`syntax = "proto2"; message M { optional int64 value = 1 [default = 1]; }`)]).messages.get("M").fields[0].defaultValue, 1n);

  const publicFile = parseProto(`edition = "2024"; package shared; message Public {} message Outer { message Nested {} }`, "shared.proto");
  const client = parseProto(`edition = "2024"; package app; import "shared.proto"; message Use { shared.Public value = 1; }`, "client.proto");
  assert.equal(compileProtoFiles([publicFile, client]).messages.get("app.Use").fields[0].type.message, "shared.Public");
  invalid([publicFile, parseProto(`edition = "2024"; package app; import "shared.proto"; message Use { shared.Outer.Nested value = 1; }`, "nested-client.proto")], /local to shared.proto/);
  const strictFile = parseProto(`edition = "2026"; package strict; export message Outer { message Nested {} }`, "strict.proto");
  invalid([strictFile, parseProto(`edition = "2026"; package app; import "strict.proto"; message Use { strict.Outer.Nested value = 1; }`, "strict-client.proto")], /local to strict.proto/);

  invalid([parseProto(`syntax = "proto3"; extend Missing { optional int32 value = 1; }`)], /Unknown extension target/);
  invalid([parseProto(`syntax = "proto2"; extend Missing { optional int32 value = 1; }`)], /Unknown extension target/);
  const extensionErrors = parseProto(`
    syntax = "proto2";
    package ext;
    message Host { int32 occupied = 1; reserved 140 to 150; extensions 100 to 120 [verification = DECLARATION]; }
    extend Host {
      required int32 required_value = 100;
      optional int32 duplicate = 101;
      optional int32 duplicate = 102;
      optional int32 repeated_number_a = 103;
      optional int32 repeated_number_b = 103;
      optional int32 undeclared = 104;
      optional int32 outside_range = 121;
      optional int32 reserved = 140;
      optional int32 collides_with_field = 1;
      optional int32 forbidden_number = 19000;
    }
  `);
  invalid([extensionErrors], /required|duplicate|repeated|declaration|extension ranges|reserved|occupied/);

  invalid([parseProto(`
    syntax = "proto2";
    message Host { option message_set_wire_format = true; extensions 100 to 200; }
    extend Host { required string invalid = 100; }
  `)], /MessageSets must be optional messages/);

  const nestedExtension = parseProto(`syntax = "proto2"; package nested; message Host { extensions 100 to 200; extend Host { optional int32 value = 100; } }`);
  assert.equal(compileProtoFiles([nestedExtension]).extensions.has("nested.Host.value"), true);
});
