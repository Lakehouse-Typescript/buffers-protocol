import assert from "node:assert/strict";
import test from "node:test";
import {
  compileProtoFiles, decodeMessage, encodeMessage, generateTypeScript, parseMessageText, parseProto,
  stringifyMessageText, unknownFieldsSymbol, WireFormatError,
} from "../dist/index.js";

const compile = (source) => compileProtoFiles([parseProto(source, "text.proto")]);
const schema = compile('syntax = "proto3"; package example; ' +
  'import "google/protobuf/any.proto"; ' +
  'enum Color { NONE = 0; RED = 1; BLUE = 2; } ' +
  'message Child { string name = 1; int32 count = 2; } ' +
  'message Root { reserved "old_field"; int32 signed = 1; uint64 unsigned = 2; ' +
  'string text = 3; bytes data = 4; repeated sint64 numbers = 5; ' +
  'repeated Child children = 6; map<string, Child> entries = 7; Color color = 8; ' +
  'oneof choice { string label = 9; Child child = 10; } ' +
  'double decimal = 11; float small = 12; google.protobuf.Any any = 13; }');

test("parses and prints nested messages, lists, maps, oneofs and exact integers", () => {
  const value = parseMessageText(schema, "example.Root", [
    '# A configuration',
    'signed: -0x80000000; unsigned: 01777777777777777777777',
    'text: "hello " \'\\u4e16\\u754c\' data: "\\000\\xff"',
    'numbers: [-9223372036854775808, 0, 9223372036854775807]',
    'children: [{ name: "first" }, < count: 2 >]',
    'entries { key: "__proto__" value { name: "safe" } }',
    'entries { key: "duplicate" value { count: 1 } }',
    'entries { key: "duplicate" value { count: 2 } }',
    'color: BLUE child { name: "selected" } decimal: -0 small: 3.4028235e38f',
    'old_field { ignored: [1, 2] }',
  ].join("\n"));
  assert.equal(value.signed, -2147483648);
  assert.equal(value.unsigned, 18446744073709551615n);
  assert.equal(value.text, "hello 世界");
  assert.deepEqual(value.data, Uint8Array.of(0, 255));
  assert.deepEqual(value.numbers, [-9223372036854775808n, 0n, 9223372036854775807n]);
  assert.equal(value.children[1].count, 2);
  assert.equal(Object.getPrototypeOf(value.entries), null);
  assert.equal(value.entries.__proto__.name, "safe");
  assert.equal(value.entries.duplicate.count, 2);
  assert.equal(value.choice.case, "child");
  assert.equal(value.color, 2);
  assert.ok(Object.is(value.decimal, -0));
  const printed = stringifyMessageText(schema, "example.Root", value);
  assert.match(printed, /decimal: -0/);
  assert.match(printed, /color: BLUE/);
  assert.deepEqual(encodeMessage(schema, "example.Root", parseMessageText(schema, "example.Root", printed)),
    encodeMessage(schema, "example.Root", value));
});

test("round-trips bytes, Unicode escapes, floating-point specials and enum numbers", () => {
  const value = parseMessageText(schema, "example.Root",
    'text: "\\xe2\\x82\\xac" " \\U00010437" data: "\\a\\b\\f\\n\\r\\t\\v\\?\\\\\\\'\\"" ' +
    'decimal: -infinity small: NaN color: 123');
  assert.equal(value.text, "€ 𐐷");
  assert.equal(value.decimal, -Infinity);
  assert.ok(Number.isNaN(value.small));
  assert.equal(value.color, 123);
  const printed = stringifyMessageText(schema, "example.Root", value);
  assert.match(printed, /decimal: -inf/);
  assert.match(printed, /small: nan/);
  assert.deepEqual(encodeMessage(schema, "example.Root", parseMessageText(schema, "example.Root", printed)),
    encodeMessage(schema, "example.Root", value));
});

test("supports expanded Any values and registered types", () => {
  const value = parseMessageText(schema, "example.Root",
    'any { [type.googleapis.com/example.Child] { name: "inside" count: 4 } }');
  assert.equal(value.any.typeUrl, "type.googleapis.com/example.Child");
  assert.equal(decodeMessage(schema, "example.Child", value.any.value).count, 4);
  const printed = stringifyMessageText(schema, "example.Root", value, { expandAny: true });
  assert.match(printed, /\[type\.googleapis\.com\/example\.Child\]/);
  assert.deepEqual(encodeMessage(schema, "example.Root", parseMessageText(schema, "example.Root", printed)),
    encodeMessage(schema, "example.Root", value));
  assert.throws(() => parseMessageText(schema, "example.Root", 'any { [type.googleapis.com/missing] {} }'), /Unknown Any type/);
  for (const prefix of ['bad/%ZZ', 'bad/%', 'bad/%2', '/bad']) {
    assert.throws(() => parseMessageText(schema, "example.Root", `any { [${prefix}/example.Child] {} }`), /Invalid bracketed name/);
  }
  assert.equal(parseMessageText(schema, "example.Root", 'any { [valid/%2F/example.Child] {} }').any.typeUrl, 'valid/%2F/example.Child');
  value.any.typeUrl = 'invalid/%ZZ/example.Child';
  assert.match(stringifyMessageText(schema, "example.Root", value, { expandAny: true }), /type_url:/);
  value.any.typeUrl = 'type.googleapis.com/example.Child';
  assert.throws(() => parseMessageText(schema, "example.Root",
    'any { type_url: "x" [type.googleapis.com/example.Child] {} }'), /expanded Any/);
  value.any.value = Uint8Array.of(255);
  const fallback = stringifyMessageText(schema, "example.Root", value, { expandAny: true });
  assert.match(fallback, /type_url:/);
  assert.deepEqual(encodeMessage(schema, "example.Root", parseMessageText(schema, "example.Root", fallback)),
    encodeMessage(schema, "example.Root", value));
});

test("handles proto2 groups, required fields, extensions and closed enums", () => {
  const legacy = compile('syntax = "proto2"; package legacy; ' +
    'enum State { FIRST = 1; SECOND = 2; } ' +
    'message Root { required int32 id = 1; optional group MyGroup = 2 { optional string name = 3; } ' +
    'optional State state = 4; extensions 100 to 199; } ' +
    'extend Root { optional string extra = 100; repeated int32 more = 101; }');
  const value = parseMessageText(legacy, "legacy.Root",
    'id: 0 MyGroup { name: "group" } state: SECOND [legacy.extra]: "x" [legacy.more]: [1, 2]');
  assert.equal(value.mygroup.name, "group");
  assert.equal(value.$extensions.get(legacy.extensions.get("legacy.extra")), "x");
  assert.deepEqual(value.$extensions.get(legacy.extensions.get("legacy.more")), [1, 2]);
  const printed = stringifyMessageText(legacy, "legacy.Root", value);
  assert.match(printed, /MyGroup \{/);
  assert.deepEqual(encodeMessage(legacy, "legacy.Root", parseMessageText(legacy, "legacy.Root", printed)),
    encodeMessage(legacy, "legacy.Root", value));
  assert.throws(() => parseMessageText(legacy, "legacy.Root", "state: FIRST"), /required/);
  assert.throws(() => parseMessageText(legacy, "legacy.Root", "id: 1 state: 42"), /closed enum/);
});

test("rejects malformed text and enforces limits", () => {
  for (const text of [
    "signed: 2147483648", "unsigned: -0", "signed: 08", "signed: 1foo",
    "signed: 1 signed: 2", 'label: "a" child {}', "color: MISSING",
    'text: "\\xc0"', 'text: "\\uD800"', 'data: "\\U00110000"',
    'text: "line\nbreak"', 'text: "\\z"', "children: [{},]", "children: [;;]",
    "signed 1", "children {", "unknown: 1", "entries { key: 1 }",
    'entries { key: "a" key: "b" }', "decimal: 0x1", "decimal: 012",
  ]) assert.throws(() => parseMessageText(schema, "example.Root", text), WireFormatError, text);
  assert.throws(() => parseMessageText(schema, "example.Root", 'text: "é"', { maxBytes: 9 }), /size limit/);
  assert.throws(() => parseMessageText(schema, "example.Root", 'children { name: "x" }', { recursionLimit: 0 }), /recursion/);
  assert.throws(() => parseMessageText(schema, "example.Root", "", { recursionLimit: NaN }), /recursion limit/);
  assert.throws(() => stringifyMessageText(schema, "example.Root", { signed: 1.5 }), WireFormatError);
});

test("prints unknown fields for debugging and keeps reserved names in generated descriptors", () => {
  const empty = compile('syntax = "proto3"; message Empty { reserved "old"; }');
  const value = decodeMessage(empty, "Empty", Uint8Array.of(0xda, 0x3e, 2, 8, 111, 0x10, 7));
  assert.equal(value[unknownFieldsSymbol].length, 2);
  assert.equal(stringifyMessageText(empty, "Empty", value), "");
  assert.equal(stringifyMessageText(empty, "Empty", value, { printUnknownFields: true }),
    "1003 {\n  1: 111\n}\n2: 7\n");
  assert.deepEqual(encodeMessage(empty, "Empty", parseMessageText(empty, "Empty", "old: [1, 2]")), new Uint8Array());
  assert.deepEqual(encodeMessage(empty, "Empty",
    parseMessageText(empty, "Empty", 'old { nested: [1, -inf, { value: "x" }] }')), new Uint8Array());
  for (const text of ["old 1", "old { invalid: }", "old: [1,]", "old: -NAME", "old { x: 1 >"]) {
    assert.throws(() => parseMessageText(empty, "Empty", text), WireFormatError, text);
  }
  assert.throws(() => parseMessageText(empty, "Empty", "old { nested {} }", { recursionLimit: 1 }), /recursion/);
  assert.match(generateTypeScript(empty)[0].content, /reservedNames/);
});

test("uses the default oneof property name when a descriptor omits it", () => {
  const custom = compile('syntax = "proto3"; message Root { oneof selected_value { string text = 1; } }');
  delete custom.messages.get("Root").fields[0].oneofPropertyName;
  const value = parseMessageText(custom, "Root", 'text: "hello"');
  assert.deepEqual(value.selectedValue, { case: "text", value: "hello" });
  assert.match(stringifyMessageText(custom, "Root", value), /text: "hello"/);
});

test("parses long escaped byte strings across buffer boundaries", () => {
  const bytes = Uint8Array.from({ length: 32_769 }, (_, index) => index % 256);
  const value = parseMessageText(schema, "example.Root", 'data: "' +
    Array.from(bytes, (byte) => "\\" + byte.toString(8).padStart(3, "0")).join("") + '"');
  assert.deepEqual(value.data, bytes);
  const mixed = parseMessageText(schema, "example.Root", 'text: "' + "a\\n\\u4e16\\U0001f98b".repeat(1000) + '"');
  assert.equal(mixed.text, "a\n世🦋".repeat(1000));
});

test("uses the printable type name for MessageSet extensions", () => {
  const legacy = compile('syntax = "proto2"; package legacy; ' +
    'message Set { option message_set_wire_format = true; extensions 4 to max; } ' +
    'message Item { optional string name = 1; extend Set { optional Item message_set_extension = 1234; } }');
  const value = parseMessageText(legacy, "legacy.Set", '[legacy.Item] { name: "value" }');
  assert.equal(value.$extensions.get(legacy.extensions.get("legacy.Item.message_set_extension")).name, "value");
  assert.match(stringifyMessageText(legacy, "legacy.Set", value), /\[legacy\.Item\] \{/);
  assert.deepEqual(encodeMessage(legacy, "legacy.Set", value), encodeMessage(legacy, "legacy.Set",
    parseMessageText(legacy, "legacy.Set", '[legacy.Item.message_set_extension] { name: "value" }')));
});
