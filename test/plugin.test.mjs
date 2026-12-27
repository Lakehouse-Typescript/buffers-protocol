import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  encodeCodeGeneratorResponse,
  fileDescriptorToProto,
  PluginWireError,
  processCodeGeneratorRequest,
} from "../dist/plugin/index.js";
import { compileProtoFiles } from "../dist/index.js";
import {
  encodeMessageField,
  encodeStringField,
  encodeVarintField,
  getInt32,
  getRepeatedBytes,
  getRepeatedStrings,
  getString,
  parseWireFields,
} from "../dist/plugin/wire.js";

test("preserves leading U+FEFF in plugin strings", () => {
  const values = ["\ufeff", "\ufeffhello", "\ufeff\ufeffhello", "hello\ufeffworld"];
  const fields = parseWireFields(concatenate(values.map((value) => encodeStringField(1, value))));
  assert.equal(getString(fields, 1), values.at(-1));
  assert.deepEqual(getRepeatedStrings(fields, 1), values);
  for (const value of values) {
    const single = parseWireFields(encodeStringField(1, value));
    assert.equal(getString(single, 1), value);
  }
  const invalid = parseWireFields(Uint8Array.of(0x0a, 4, 0xef, 0xbb, 0xbf, 0xff));
  assert.throws(() => getString(invalid, 1), /invalid UTF-8/);
  assert.throws(() => getRepeatedStrings(invalid, 1), /invalid UTF-8/);
});

function concatenate(parts) {
  const output = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) { output.set(part, offset); offset += part.length; }
  return output;
}

function field(name, number, type, options = [], label = 1, outerField = 2) {
  return encodeMessageField(outerField, [
    encodeStringField(1, name),
    encodeVarintField(3, number),
    encodeVarintField(4, label),
    encodeVarintField(5, type),
    ...options,
  ]);
}

function request(fileDescriptor, fileName, parameter = "") {
  return concatenate([
    encodeStringField(1, fileName),
    ...(parameter === "" ? [] : [encodeStringField(2, parameter)]),
    encodeMessageField(15, fileDescriptor),
  ]);
}

function nestedGroups(depth) {
  return Uint8Array.from([
    ...Array(depth).fill(0x0b),
    ...Array(depth).fill(0x0c),
  ]);
}

function nestedMessageDescriptor(depth) {
  const fields = [encodeStringField(1, `Message${depth}`)];
  if (depth > 1) fields.push(encodeMessageField(3, [nestedMessageDescriptor(depth - 1)]));
  return concatenate(fields);
}

function responseFile(response) {
  const files = getRepeatedBytes(parseWireFields(response), 15);
  assert.equal(files.length, 1);
  const fields = parseWireFields(files[0]);
  return { name: getString(fields, 1), content: getString(fields, 15) };
}

function sourceLocation(path, span, { leading, trailing, detached = [] } = {}) {
  return encodeMessageField(1, [
    ...path.map((value) => encodeVarintField(1, value)),
    ...span.map((value) => encodeVarintField(2, value)),
    ...(leading === undefined ? [] : [encodeStringField(3, leading)]),
    ...(trailing === undefined ? [] : [encodeStringField(4, trailing)]),
    ...detached.map((comment) => encodeStringField(6, comment)),
  ]);
}

function sourceInfo(locations) {
  return encodeMessageField(9, locations);
}

test("validates skipped group tags and bounds nested group recursion", () => {
  assert.deepEqual(parseWireFields(Uint8Array.of(0x0b, 0x10, 0x01, 0x0c)), []);
  assert.deepEqual(parseWireFields(nestedGroups(100)), []);
  assert.throws(() => parseWireFields(nestedGroups(101)), /group recursion exceeds 100/i);
  assert.throws(() => parseWireFields(Uint8Array.of(0x0b, 0x00, 0x0c)), PluginWireError);
  assert.throws(() => parseWireFields(Uint8Array.of(0x0b, 0x0e, 0x0c)), PluginWireError);
  assert.throws(() => parseWireFields(concatenate([
    Uint8Array.of(0x0b),
    encodeVarintField(536_870_912, 0),
    Uint8Array.of(0x0c),
  ])), PluginWireError);
  assert.throws(() => parseWireFields(Uint8Array.of(0x0b, 0x14)), /mismatched end-group/i);
  assert.throws(() => parseWireFields(Uint8Array.of(0x0b)), /unterminated group/i);
});

test("bounds nested FileDescriptorProto message recursion", () => {
  const file = (depth) => ({
    name: "nested.proto",
    bytes: encodeMessageField(4, [nestedMessageDescriptor(depth)]),
  });
  assert.equal(fileDescriptorToProto(file(100)).declarations.length, 1);
  assert.throws(() => fileDescriptorToProto(file(101)), /message descriptor nesting exceeds 100/i);
});

test("decodes bytes defaults from field descriptors without losing octets", () => {
  const raw = encodeMessageField(2, [
    encodeStringField(1, "raw"),
    encodeVarintField(3, 1),
    encodeVarintField(4, 1),
    encodeVarintField(5, 12),
    encodeStringField(7, "\\377\\000\\x41"),
  ]);
  const descriptorBytes = concatenate([
    encodeStringField(1, "defaults.proto"),
    encodeStringField(12, "proto2"),
    encodeMessageField(4, [encodeStringField(1, "Defaults"), raw]),
  ]);
  const file = fileDescriptorToProto({ name: "defaults.proto", bytes: descriptorBytes });
  const schema = compileProtoFiles([file]);
  assert.deepEqual(schema.messages.get("Defaults").fieldsByName.get("raw").defaultValue, Uint8Array.of(0xff, 0, 0x41));
});

test("decodes floating defaults, opaque features, and C string escapes", () => {
  const message = encodeMessageField(4, [
    encodeStringField(1, "Defaults"),
    field("positive_infinity", 1, 2, [encodeStringField(7, "inf")]),
    field("negative_infinity", 2, 2, [encodeStringField(7, "-Infinity")]),
    field("not_a_number", 3, 2, [encodeStringField(7, "NaN")]),
    field("finite", 4, 2, [encodeStringField(7, "1.5")]),
    field("integer", 5, 13, [encodeStringField(7, "7")]),
    field("emoji", 6, 12, [encodeStringField(7, "😀")]),
    field("escaped", 7, 12, [encodeStringField(7, "\\n\\t\\\\")]),
    field("mixed", 8, 12, [encodeStringField(7, "東京\\000😀\\xffA\\nend")]),
  ]);
  const featureSet = encodeMessageField(50, [
    encodeVarintField(8, 255),
    encodeVarintField(999, 1),
  ]);
  const descriptor = [
    encodeStringField(1, "defaults.proto"),
    encodeStringField(12, "proto2"),
    encodeMessageField(8, [featureSet]),
    message,
  ];
  const file = fileDescriptorToProto({ name: "defaults.proto", bytes: concatenate(descriptor) });
  const defaults = file.declarations[0].fields.map((entry) => entry.options[0].value);
  assert.equal(defaults[0], Infinity);
  assert.equal(defaults[1], -Infinity);
  assert.equal(Number.isNaN(defaults[2]), true);
  assert.equal(defaults[3], 1.5);
  assert.equal(defaults[4], 7);
  assert.deepEqual(defaults[5], Uint8Array.of(0xf0, 0x9f, 0x98, 0x80));
  assert.deepEqual(defaults[6], Uint8Array.of(10, 9, 92));
  assert.deepEqual(defaults[7], Uint8Array.from([
    ...new TextEncoder().encode("東京\0😀"), 255, 65, 10, 101, 110, 100,
  ]));
  assert.ok(file.options.some((option) => option.rawFeatureSet !== undefined));
});

test("validates descriptor syntax, editions, groups, and source locations", () => {
  const file = (...fields) => ({ name: "edge.proto", bytes: concatenate(fields) });
  assert.throws(() => fileDescriptorToProto(file(encodeStringField(12, "proto4"))), /Unsupported syntax/);
  assert.throws(() => fileDescriptorToProto(file(
    encodeStringField(12, "editions"),
    encodeVarintField(14, 1003),
  )), /Unsupported edition enum value/);
  assert.throws(() => fileDescriptorToProto(file(sourceInfo([sourceLocation([4, 0], [1, 0])]))), /span must contain three or four integers/);
  assert.throws(() => fileDescriptorToProto(file(sourceInfo([sourceLocation([4, 0], [0, -1, 2])]))), /span cannot contain negative coordinates/);

  const missingGroup = encodeMessageField(4, [
    encodeStringField(1, "Parent"),
    encodeMessageField(2, [
      encodeStringField(1, "missing"),
      encodeVarintField(3, 1),
      encodeVarintField(4, 1),
      encodeVarintField(5, 10),
      encodeStringField(6, ".Parent.Missing"),
    ]),
  ]);
  assert.throws(() => fileDescriptorToProto(file(encodeStringField(12, "proto2"), missingGroup)), /references missing group/);

  const message = encodeMessageField(4, [
    encodeStringField(1, "Choices"),
    encodeMessageField(8, [encodeStringField(1, "_optional_value")]),
    encodeMessageField(8, [encodeStringField(1, "selection")]),
    encodeMessageField(2, [
      encodeStringField(1, "optional_value"),
      encodeVarintField(3, 1),
      encodeVarintField(4, 1),
      encodeVarintField(5, 9),
      encodeVarintField(9, 0),
      encodeVarintField(17, 1),
    ]),
    encodeMessageField(2, [
      encodeStringField(1, "selected"),
      encodeVarintField(3, 2),
      encodeVarintField(4, 1),
      encodeVarintField(5, 9),
      encodeVarintField(9, 1),
    ]),
  ]);
  const proto = fileDescriptorToProto(file(encodeStringField(12, "proto3"), message));
  const choices = proto.declarations[0];
  assert.equal(choices.fields[0].oneof, undefined);
  assert.equal(choices.oneofs.length, 1);
  assert.equal(choices.oneofs[0].name, "selection");
  assert.equal(choices.fields[1].oneof, "selection");

  const byteDefaults = (value) => fileDescriptorToProto(file(
    encodeStringField(12, "proto2"),
    encodeMessageField(4, [encodeStringField(1, "Defaults"), field("raw", 1, 12, [encodeStringField(7, value)])]),
  ));
  assert.throws(() => byteDefaults("\\q"), /invalid escape/);
  assert.throws(() => byteDefaults("\\"), /trailing escape/);
});

test("preserves serialized custom option bytes through plugin generation", () => {
  const customOption = concatenate([
    encodeVarintField(50_001, 73),
    encodeMessageField(50_002, [encodeStringField(1, "retained")]),
  ]);
  const fileDescriptor = [
    encodeStringField(1, "custom-option.proto"),
    encodeStringField(12, "proto3"),
    encodeMessageField(8, [customOption]),
  ];
  const bytes = concatenate(fileDescriptor);
  const protoFile = fileDescriptorToProto({ name: "custom-option.proto", bytes });
  const rawOptions = protoFile.options.find((option) => option.rawOptionsBytes !== undefined);

  assert.ok(rawOptions);
  assert.equal(rawOptions.name, "$protobuf_options_wire");
  assert.deepEqual(rawOptions.rawOptionsBytes, customOption);
  bytes.fill(0);
  assert.deepEqual(rawOptions.rawOptionsBytes, customOption);

  const generated = responseFile(processCodeGeneratorRequest(request(fileDescriptor, "custom-option.proto")));
  assert.match(generated.content, /"\$protobuf_options_wire"/);
  assert.match(generated.content, /rawOptionsBytes: new globalThis\.Uint8Array\(/);

  const emptyOptionsFile = fileDescriptorToProto({
    name: "empty-options.proto",
    bytes: concatenate([
      encodeStringField(1, "empty-options.proto"),
      encodeStringField(12, "proto3"),
      encodeMessageField(8, []),
    ]),
  });
  assert.deepEqual(
    emptyOptionsFile.options.find((option) => option.rawOptionsBytes !== undefined).rawOptionsBytes,
    new Uint8Array(),
  );
  const absentOptionsFile = fileDescriptorToProto({
    name: "absent-options.proto",
    bytes: concatenate([encodeStringField(1, "absent-options.proto"), encodeStringField(12, "proto3")]),
  });
  assert.equal(absentOptionsFile.options.some((option) => option.rawOptionsBytes !== undefined), false);
});


test("filters source-retained custom options from protoc runtime descriptors", () => {
  const sourceOption = encodeMessageField(7, [
    encodeStringField(1, "source_note"),
    encodeStringField(2, ".google.protobuf.FieldOptions"),
    encodeVarintField(3, 50_001),
    encodeVarintField(4, 1),
    encodeVarintField(5, 9),
    encodeMessageField(8, [encodeVarintField(17, 2)]),
  ]);
  const runtimeOption = encodeMessageField(7, [
    encodeStringField(1, "runtime_note"),
    encodeStringField(2, ".google.protobuf.FieldOptions"),
    encodeVarintField(3, 50_002),
    encodeVarintField(4, 1),
    encodeVarintField(5, 9),
  ]);
  const optionDetails = encodeMessageField(4, [
    encodeStringField(1, "OptionDetails"),
    field("source_detail", 1, 9, [encodeMessageField(8, [encodeVarintField(17, 2)])]),
    field("runtime_detail", 2, 9),
  ]);
  const settingsOption = encodeMessageField(7, [
    encodeStringField(1, "settings"),
    encodeStringField(2, ".google.protobuf.FieldOptions"),
    encodeVarintField(3, 50_003),
    encodeVarintField(4, 1),
    encodeVarintField(5, 11),
    encodeStringField(6, ".opts.OptionDetails"),
  ]);
  const optionFile = [
    encodeStringField(1, "options.proto"),
    encodeStringField(2, "opts"),
    encodeStringField(3, "google/protobuf/descriptor.proto"),
    optionDetails,
    encodeStringField(12, "editions"),
    encodeVarintField(14, 1001),
    sourceOption,
    runtimeOption,
    settingsOption,
  ];
  const runtimeMainField = field("value", 1, 9, [encodeMessageField(8, [
    encodeStringField(50_002, "public"),
    encodeMessageField(50_003, [encodeStringField(2, "nested_public")]),
  ])]);
  const sourceMainField = field("value", 1, 9, [encodeMessageField(8, [
    encodeStringField(50_001, "secret"),
    encodeStringField(50_002, "public"),
    encodeMessageField(50_003, [
      encodeStringField(1, "nested_secret"),
      encodeStringField(2, "nested_public"),
    ]),
  ])]);
  const runtimeMain = [
    encodeStringField(1, "main.proto"),
    encodeStringField(2, "sample"),
    encodeStringField(12, "editions"),
    encodeVarintField(14, 1001),
    encodeStringField(15, "options.proto"),
    encodeMessageField(4, [encodeStringField(1, "Record"), runtimeMainField]),
  ];
  const sourceMain = [
    encodeStringField(1, "main.proto"),
    encodeStringField(2, "sample"),
    encodeStringField(12, "editions"),
    encodeVarintField(14, 1001),
    encodeStringField(15, "options.proto"),
    encodeMessageField(4, [encodeStringField(1, "Record"), sourceMainField]),
  ];
  const requestBytes = (parameter) => concatenate([
    encodeStringField(1, "main.proto"),
    ...(parameter === undefined ? [] : [encodeStringField(2, parameter)]),
    encodeMessageField(15, optionFile),
    encodeMessageField(15, runtimeMain),
    encodeMessageField(17, sourceMain),
  ]);

  const defaultGenerated = responseFile(processCodeGeneratorRequest(requestBytes(undefined))).content;
  const runtimeOptionBytes = Array.from(concatenate([
    encodeStringField(50_002, "public"),
    encodeMessageField(50_003, [encodeStringField(2, "nested_public")]),
  ])).join(", ");
  const sourceOptionBytes = Array.from(encodeStringField(50_001, "secret")).join(", ");
  assert.ok(defaultGenerated.includes('rawOptionsBytes: new globalThis.Uint8Array([' + runtimeOptionBytes + '])'));
  assert.equal(defaultGenerated.includes(sourceOptionBytes), false);
  assert.equal(defaultGenerated.includes("nested_secret"), false);

  const sourceGenerated = responseFile(processCodeGeneratorRequest(requestBytes("include_source_options=true"))).content;
  const completeOptionBytes = Array.from(concatenate([
    encodeStringField(50_001, "secret"),
    encodeStringField(50_002, "public"),
    encodeMessageField(50_003, [
      encodeStringField(1, "nested_secret"),
      encodeStringField(2, "nested_public"),
    ]),
  ])).join(", ");
  assert.ok(sourceGenerated.includes('"rawOptionsBytes": new globalThis.Uint8Array([' + completeOptionBytes + '])'));
});

test("preserves enum, enum value, and oneof options in generated descriptors", () => {
  const customOption = encodeVarintField(50_001, 73);
  const unspecified = encodeMessageField(2, [
    encodeStringField(1, "STATE_UNSPECIFIED"),
    encodeVarintField(2, 0),
  ]);
  const enumValue = encodeMessageField(2, [
    encodeStringField(1, "STATE_ON"),
    encodeVarintField(2, 1),
    encodeMessageField(3, [customOption]),
  ]);
  const enumeration = encodeMessageField(5, [
    encodeStringField(1, "State"),
    unspecified,
    enumValue,
    encodeMessageField(3, [customOption]),
  ]);
  const record = encodeMessageField(4, [
    encodeStringField(1, "Record"),
    field("choice", 1, 5, [encodeVarintField(9, 0)]),
    encodeMessageField(8, [
      encodeStringField(1, "selection"),
      encodeMessageField(2, [customOption]),
    ]),
  ]);
  const fileDescriptor = [
    encodeStringField(1, "scoped-options.proto"),
    encodeStringField(2, "api"),
    encodeStringField(12, "proto3"),
    enumeration,
    record,
  ];
  const protoFile = fileDescriptorToProto({ name: "scoped-options.proto", bytes: concatenate(fileDescriptor) });
  const schema = compileProtoFiles([protoFile]);

  assert.deepEqual(schema.enums.get("api.State").options.find((option) => option.rawOptionsBytes !== undefined).rawOptionsBytes, customOption);
  assert.deepEqual(schema.enums.get("api.State").valueOptions.get("STATE_ON").find((option) => option.rawOptionsBytes !== undefined).rawOptionsBytes, customOption);
  assert.deepEqual(schema.messages.get("api.Record").oneofOptions.get("selection").find((option) => option.rawOptionsBytes !== undefined).rawOptionsBytes, customOption);

  const generated = responseFile(processCodeGeneratorRequest(request(fileDescriptor, "scoped-options.proto")));
  assert.equal((generated.content.match(/rawOptionsBytes:/g) ?? []).length, 3);
});

test("implements CodeGeneratorRequest and returns generated TypeScript files", () => {
  const message = encodeMessageField(4, [
    encodeStringField(1, "Greeting"),
    field("display_name", 1, 9, [encodeStringField(10, "displayName")]),
  ]);
  const fileDescriptor = [
    encodeStringField(1, "api.proto"),
    encodeStringField(2, "api"),
    encodeStringField(12, "proto3"),
    message,
  ];
  const response = processCodeGeneratorRequest(request(fileDescriptor, "api.proto", "suffix=_gen.ts"));
  const responseFields = parseWireFields(response);
  assert.equal(getInt32(responseFields, 2), 3);
  assert.equal(getInt32(responseFields, 3), 1000);
  assert.equal(getInt32(responseFields, 4), 1002);
  const generated = responseFile(response);
  assert.equal(generated.name, "api_gen.ts");
  assert.match(generated.content, /export interface Greeting/);
  const fast = responseFile(processCodeGeneratorRequest(request(fileDescriptor, "api.proto", "fast_binary=true")));
  assert.match(fast.content, /\$\$protobuf_runtime\.decodeWith/);
  assert.match(generated.content, /\$\$protobuf_runtime\.decodeWith/);
  const standard = responseFile(processCodeGeneratorRequest(request(fileDescriptor, "api.proto", "fast_binary=false")));
  assert.doesNotMatch(standard.content, /\$\$protobuf_runtime\.decodeWith/);
  assert.match(generated.content, /displayName": string/);
});

test("plugin executable reads a request from stdin and writes a response to stdout", () => {
  const message = encodeMessageField(4, [
    encodeStringField(1, "Greeting"),
    field("text", 1, 9),
  ]);
  const fileDescriptor = [
    encodeStringField(1, "executable.proto"),
    encodeStringField(12, "proto3"),
    message,
  ];
  const executable = fileURLToPath(new URL("../dist/protoc-gen.js", import.meta.url));
  const result = spawnSync(process.execPath, [executable], { input: request(fileDescriptor, "executable.proto") });
  assert.equal(result.status, 0, result.stderr.toString("utf8"));
  assert.equal(result.stderr.length, 0);
  assert.match(responseFile(result.stdout).content, /export interface Greeting/);
});

test("reports malformed descriptor requests in the plugin process", () => {
  const executable = fileURLToPath(new URL("../dist/protoc-gen.js", import.meta.url));
  const result = spawnSync(process.execPath, [executable], { input: encodeMessageField(15, []) });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr.toString("utf8"), /FileDescriptorProto is missing its name/);
  assert.equal(result.stdout.length, 0);
});

test("uses SourceCodeInfo comments and locations from source_file_descriptors", () => {
  const fileName = "documented.proto";
  const message = encodeMessageField(4, [
    encodeStringField(1, "Document"),
    field("title", 1, 9),
  ]);
  const descriptor = [
    encodeStringField(1, fileName),
    encodeStringField(12, "proto3"),
    message,
  ];
  const sourceDescriptor = [
    ...descriptor,
    sourceInfo([
      sourceLocation([], [0, 0, 0, 16], { leading: "File documentation.", detached: ["Additional file note."] }),
      sourceLocation([4, 0], [1, 0, 4, 1], { leading: "Message documentation." }),
      sourceLocation([4, 0, 2, 0], [2, 2, 2, 22], { leading: "Field documentation." }),
      sourceLocation([4, 0, 2, 0], [2, 2, 2, 22], { trailing: "Trailing field note." }),
    ]),
  ];
  const mapped = fileDescriptorToProto({ name: fileName, bytes: concatenate(sourceDescriptor) });
  const mappedMessage = mapped.declarations[0];
  const mappedField = mappedMessage.fields[0];
  assert.equal(mapped.span.leadingComments, "File documentation.");
  assert.deepEqual(mapped.span.leadingDetachedComments, ["Additional file note."]);
  assert.equal(mappedMessage.span.leadingComments, "Message documentation.");
  assert.equal(mappedField.span.start.line, 3);
  assert.equal(mappedField.span.start.column, 3);
  assert.equal(mappedField.span.leadingComments, "Field documentation.");
  assert.equal(mappedField.span.trailingComments, "Trailing field note.");

  const response = processCodeGeneratorRequest(concatenate([
    request(descriptor, fileName),
    encodeMessageField(17, sourceDescriptor),
  ]));
  const generated = responseFile(response).content;
  assert.match(generated, /File documentation\./);
  assert.match(generated, /Additional file note\./);
  assert.match(generated, /Message documentation\./);
  assert.match(generated, /Field documentation\./);
  assert.match(generated, /Trailing field note\./);

  const invalidField = field("bad", 536_870_912, 5);
  const invalidMessage = encodeMessageField(4, [encodeStringField(1, "Invalid"), invalidField]);
  const invalidDescriptor = [
    encodeStringField(1, "invalid-location.proto"),
    encodeStringField(12, "proto3"),
    invalidMessage,
  ];
  const invalidSourceDescriptor = [
    ...invalidDescriptor,
    sourceInfo([sourceLocation([4, 0, 2, 0], [8, 5, 8, 24])]),
  ];
  const invalidResponse = processCodeGeneratorRequest(concatenate([
    request(invalidDescriptor, "invalid-location.proto"),
    encodeMessageField(17, invalidSourceDescriptor),
  ]));
  assert.match(getString(parseWireFields(invalidResponse), 1), /invalid-location\.proto:9:6:/);

  const invalidRange = encodeMessageField(5, [encodeVarintField(1, 0), encodeVarintField(2, 2)]);
  const invalidRangeMessage = encodeMessageField(4, [encodeStringField(1, "Host"), invalidRange]);
  const invalidRangeDescriptor = [
    encodeStringField(1, "invalid-range-location.proto"),
    encodeStringField(12, "proto2"),
    invalidRangeMessage,
  ];
  const invalidRangeSource = [
    ...invalidRangeDescriptor,
    sourceInfo([sourceLocation([4, 0, 5, 0], [4, 2, 4, 20])]),
  ];
  const invalidRangeResponse = processCodeGeneratorRequest(concatenate([
    request(invalidRangeDescriptor, "invalid-range-location.proto"),
    encodeMessageField(17, invalidRangeSource),
  ]));
  assert.match(getString(parseWireFields(invalidRangeResponse), 1), /invalid-range-location\.proto:5:3: Invalid extension range 0 to 1\./);

  const invalidReservedRange = encodeMessageField(9, [encodeVarintField(1, 3), encodeVarintField(2, 2)]);
  const invalidReservedMessage = encodeMessageField(4, [encodeStringField(1, "Host"), invalidReservedRange]);
  const invalidReservedDescriptor = [
    encodeStringField(1, "invalid-reserved-location.proto"),
    encodeStringField(12, "proto2"),
    invalidReservedMessage,
  ];
  const invalidReservedSource = [
    ...invalidReservedDescriptor,
    sourceInfo([sourceLocation([4, 0, 9, 0], [19, 4, 19, 20])]),
  ];
  const invalidReservedResponse = processCodeGeneratorRequest(concatenate([
    request(invalidReservedDescriptor, "invalid-reserved-location.proto"),
    encodeMessageField(17, invalidReservedSource),
  ]));
  assert.match(getString(parseWireFields(invalidReservedResponse), 1), /invalid-reserved-location\.proto:20:5: Invalid reserved field range 3 to 1\./);
});

test("maps SourceCodeInfo spans to every declaration kind", () => {
  const oneofField = field("name", 1, 9, [encodeVarintField(9, 0)]);
  const extensionDeclaration = encodeMessageField(2, [
    encodeVarintField(1, 100),
    encodeStringField(2, ".api.audit"),
    encodeStringField(3, "string"),
  ]);
  const extensionRange = encodeMessageField(5, [
    encodeVarintField(1, 100),
    encodeVarintField(2, 200),
    encodeMessageField(3, [encodeVarintField(3, 0), extensionDeclaration]),
  ]);
  const reservedFieldRange = encodeMessageField(9, [encodeVarintField(1, 10), encodeVarintField(2, 11)]);
  const nestedExtension = field("audit", 101, 9, [encodeStringField(2, ".api.Request")], 1, 6);
  const requestMessage = encodeMessageField(4, [
    encodeStringField(1, "Request"),
    oneofField,
    encodeMessageField(8, [encodeStringField(1, "selection")]),
    extensionRange,
    reservedFieldRange,
    nestedExtension,
  ]);
  const enumValue = encodeMessageField(2, [encodeStringField(1, "STATE_READY"), encodeVarintField(2, 1)]);
  const reservedEnumRange = encodeMessageField(4, [encodeVarintField(1, 2), encodeVarintField(2, 3)]);
  const enumeration = encodeMessageField(5, [encodeStringField(1, "State"), enumValue, reservedEnumRange]);
  const serviceMethod = encodeMessageField(2, [
    encodeStringField(1, "Get"),
    encodeStringField(2, ".api.Request"),
    encodeStringField(3, ".api.Request"),
  ]);
  const service = encodeMessageField(6, [encodeStringField(1, "Lookup"), serviceMethod]);
  const topExtension = field("trace", 102, 9, [encodeStringField(2, ".api.Request")], 1, 7);
  const descriptor = [
    encodeStringField(1, "source-paths.proto"),
    encodeStringField(2, "api"),
    encodeStringField(3, "common.proto"),
    encodeStringField(12, "proto2"),
    requestMessage,
    enumeration,
    service,
    topExtension,
    sourceInfo([
      sourceLocation([3, 0], [0, 0, 0, 12], { leading: "Import span." }),
      sourceLocation([4, 0, 2, 0], [2, 2, 2, 16], { leading: "Oneof field span." }),
      sourceLocation([4, 0, 5, 0], [3, 2, 3, 20], { leading: "Extension range span." }),
      sourceLocation([4, 0, 5, 0, 3, 2, 0], [3, 4, 3, 40], { leading: "Extension declaration span." }),
      sourceLocation([4, 0, 9, 0], [5, 2, 5, 20], { leading: "Reserved field range span." }),
      sourceLocation([4, 0, 6, 0], [4, 2, 4, 28], { leading: "Nested extension span." }),
      sourceLocation([4, 0, 8, 0], [1, 2, 1, 19], { leading: "Oneof span." }),
      sourceLocation([5, 0], [6, 0, 9, 1], { leading: "Enum span." }),
      sourceLocation([5, 0, 4, 0], [8, 2, 8, 18], { leading: "Reserved enum range span." }),
      sourceLocation([5, 0, 2, 0], [7, 2, 7, 25], { leading: "Enum value span." }),
      sourceLocation([6, 0], [10, 0, 13, 1], { leading: "Service span." }),
      sourceLocation([6, 0, 2, 0], [11, 2, 11, 28], { leading: "Method span." }),
      sourceLocation([7, 0], [15, 0, 15, 40], { leading: "Top-level extension span." }),
    ]),
  ];

  const file = fileDescriptorToProto({ name: "source-paths.proto", bytes: concatenate(descriptor) });
  const message = file.declarations.find((declaration) => declaration.kind === "message");
  const enumerationProto = file.declarations.find((declaration) => declaration.kind === "enum");
  const serviceProto = file.declarations.find((declaration) => declaration.kind === "service");
  const topExtensionProto = file.declarations.find((declaration) => declaration.kind === "extend");
  assert.equal(file.imports[0].span.leadingComments, "Import span.");
  assert.equal(message.oneofs[0].span.leadingComments, "Oneof span.");
  assert.equal(message.fields[0].span.leadingComments, "Oneof field span.");
  assert.equal(message.extensionRanges[0].span.leadingComments, "Extension range span.");
  assert.equal(message.extensionRanges[0].declarations[0].span.leadingComments, "Extension declaration span.");
  assert.equal(message.extensionRanges[0].declarations[0].span.start.column, 5);
  assert.equal(message.reservedRanges[0].span.leadingComments, "Reserved field range span.");
  assert.equal(message.extends[0].span.leadingComments, "Nested extension span.");
  assert.equal(enumerationProto.span.leadingComments, "Enum span.");
  assert.equal(enumerationProto.reservedRanges[0].span.leadingComments, "Reserved enum range span.");
  assert.equal(enumerationProto.values[0].span.leadingComments, "Enum value span.");
  assert.equal(serviceProto.span.leadingComments, "Service span.");
  assert.equal(serviceProto.methods[0].span.leadingComments, "Method span.");
  assert.equal(topExtensionProto.span.leadingComments, "Top-level extension span.");
});

test("reports schema and parameter errors in the protocol response", () => {
  const fileDescriptor = [encodeStringField(1, "api.proto"), encodeStringField(12, "proto3")];
  const unknownParameterResponse = processCodeGeneratorRequest(request(fileDescriptor, "api.proto", "unknown=value"));
  const unknownParameterFields = parseWireFields(unknownParameterResponse);
  assert.match(getString(unknownParameterFields, 1), /Unsupported plugin parameter/);
  assert.equal(getInt32(unknownParameterFields, 2), 3);
  assert.equal(getInt32(unknownParameterFields, 3), 1000);
  assert.equal(getInt32(unknownParameterFields, 4), 1002);

  const noTargetResponse = processCodeGeneratorRequest(request(fileDescriptor, "missing.proto"));
  const noTargetFields = parseWireFields(noTargetResponse);
  assert.match(getString(noTargetFields, 1), /No FileDescriptorProto/);
  assert.equal(getInt32(noTargetFields, 2), 3);

  const invalidSourceOption = parseWireFields(processCodeGeneratorRequest(request(fileDescriptor, "api.proto", "include_source_options=maybe")));
  assert.match(getString(invalidSourceOption, 1), /must be true or false/);
  const invalidBinaryOption = parseWireFields(processCodeGeneratorRequest(request(fileDescriptor, "api.proto", "fast_binary=maybe")));
  assert.match(getString(invalidBinaryOption, 1), /must be true or false/);
  const invalidSuffix = parseWireFields(processCodeGeneratorRequest(request(fileDescriptor, "api.proto", "suffix=folder/out.ts")));
  assert.match(getString(invalidSuffix, 1), /file suffix/);
});

test("rejects generated response paths that escape the output directory", () => {
  const fileDescriptor = [
    encodeStringField(1, "../api.proto"),
    encodeStringField(12, "proto3"),
  ];
  const response = processCodeGeneratorRequest(request(fileDescriptor, "../api.proto"));
  const fields = parseWireFields(response);
  assert.match(getString(fields, 1), /Generated file name .* cannot contain .*\.\./);
  assert.equal(getRepeatedBytes(fields, 15).length, 0);
  assert.equal(getInt32(fields, 2), 3);
});

test("validates filenames in directly encoded plugin responses", () => {
  assert.throws(() => encodeCodeGeneratorResponse([{ name: "../api.ts", content: "" }]), /Generated file name .* cannot contain .*\.\./);
});

test("maps Editions descriptors and preserves 64-bit and map field types", () => {
  const mapEntry = encodeMessageField(3, [
    encodeStringField(1, "ValuesEntry"),
    encodeMessageField(7, [encodeVarintField(7, 1)]),
    field("key", 1, 9),
    field("value", 2, 4),
  ]);
  const record = encodeMessageField(4, [
    encodeStringField(1, "Record"),
    encodeVarintField(11, 2),
    field("sequence", 1, 3),
    field("values", 2, 11, [
      encodeStringField(6, ".api.Record.ValuesEntry"),
      encodeVarintField(4, 3),
    ]),
    field("samples", 3, 5, [encodeMessageField(8, [encodeMessageField(21, [encodeVarintField(3, 2)])])], 3),
    mapEntry,
  ]);
  const unknownFeature = encodeMessageField(1002, [encodeVarintField(2, 3)]);
  const fileFeatures = encodeMessageField(50, [encodeVarintField(8, 4), unknownFeature]);
  const options = encodeMessageField(8, [fileFeatures]);
  const fileDescriptor = [
    encodeStringField(1, "edition.proto"),
    encodeStringField(2, "api"),
    encodeStringField(12, "editions"),
    encodeVarintField(14, 1002),
    options,
    record,
  ];
  const response = processCodeGeneratorRequest(request(fileDescriptor, "edition.proto"));
  const responseFields = parseWireFields(response);
  assert.equal(getString(responseFields, 1), undefined);
  const generated = responseFile(response);
  assert.match(generated.content, /"sequence"\?: bigint/);
  assert.match(generated.content, /"values": \{ \[key: string\]: bigint \}/);
  assert.match(generated.content, /\$protobuf_feature_set_wire/);
  assert.match(generated.content, /rawFeatureSet: "4004d23e021003"/);
  assert.match(generated.content, /"features\.repeated_field_encoding"/);
  assert.match(generated.content, /"EXPANDED"/);
  assert.equal((generated.content.match(/"packed": true/g) ?? []).length, 0);
});

test("preserves Edition 2026 custom enum JSON strings", () => {
  const redValue = encodeMessageField(2, [
    encodeStringField(1, "COLOR_RED"),
    encodeVarintField(2, 1),
    encodeMessageField(3, [encodeMessageField(998, [encodeStringField(1, "rouge")])]),
  ]);
  const enumeration = encodeMessageField(5, [
    encodeStringField(1, "Color"),
    encodeMessageField(2, [encodeStringField(1, "COLOR_UNSPECIFIED"), encodeVarintField(2, 0)]),
    redValue,
  ]);
  const item = encodeMessageField(4, [
    encodeStringField(1, "Item"),
    field("color", 1, 14, [encodeStringField(6, ".api.Color")]),
  ]);
  const fileDescriptor = [
    encodeStringField(1, "enum-json.proto"),
    encodeStringField(2, "api"),
    encodeStringField(12, "editions"),
    encodeVarintField(14, 1002),
    enumeration,
    item,
  ];
  const response = processCodeGeneratorRequest(request(fileDescriptor, "enum-json.proto"));
  const fields = parseWireFields(response);
  assert.equal(getString(fields, 1), undefined);
  assert.match(responseFile(response).content, /"rouge"/);
});
