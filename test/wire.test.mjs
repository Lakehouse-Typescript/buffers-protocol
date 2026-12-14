import assert from "node:assert/strict";
import test from "node:test";
import {
  compileProtoFiles,
  cloneMessage,
  createMessage,
  decodeMessage,
  encodeMessage,
  getExtensionValue,
  isInitialized,
  parseProto,
  unknownFieldsSymbol,
  WireFormatError,
  assertInitialized,
  clearField,
  getFieldValue,
  hasField,
} from "../dist/index.js";

function schema(source, name = "wire.proto") {
  return compileProtoFiles([parseProto(source, name)]);
}

test("encodes and decodes scalar protobuf wire types and BigInt values", () => {
  const descriptors = schema(`
    syntax = "proto3";
    package wire;
    message Scalars {
      int32 signed = 1;
      sint32 zigzag = 2;
      uint32 unsigned = 3;
      int64 signed64 = 4;
      uint64 unsigned64 = 5;
      fixed32 fixed = 6;
      sfixed64 sfixed = 7;
      float ratio = 8;
      string text = 9;
      bytes bytes_value = 10;
      bool active = 11;
    }
  `);
  const value = createMessage(descriptors, "wire.Scalars", {
    signed: -1,
    zigzag: -1,
    unsigned: 4_294_967_295,
    signed64: -(1n << 63n),
    unsigned64: (1n << 64n) - 1n,
    fixed: 0x12345678,
    sfixed: -17n,
    ratio: 1.25,
    text: "λ",
    bytesValue: Uint8Array.of(1, 2, 255),
    active: true,
  });
  const bytes = encodeMessage(descriptors, "wire.Scalars", value);
  const decoded = decodeMessage(descriptors, "wire.Scalars", bytes);
  assert.equal(decoded.signed, -1);
  assert.equal(decoded.zigzag, -1);
  assert.equal(decoded.unsigned, 4_294_967_295);
  assert.equal(decoded.signed64, -(1n << 63n));
  assert.equal(decoded.unsigned64, (1n << 64n) - 1n);
  assert.equal(decoded.fixed, 0x12345678);
  assert.equal(decoded.sfixed, -17n);
  assert.equal(decoded.ratio, 1.25);
  assert.equal(decoded.text, "λ");
  assert.deepEqual(decoded.bytesValue, Uint8Array.of(1, 2, 255));
  assert.equal(decoded.active, true);
  assert.deepEqual(encodeMessage(descriptors, "wire.Scalars", decoded), bytes);
});

test("supports packed fields, maps, oneofs, and nested message merging", () => {
  const descriptors = schema(`
    syntax = "proto3";
    package wire;
    message Child { int32 first = 1; int32 second = 2; }
    message Composite {
      repeated int32 samples = 1;
      map<string, int32> scores = 2;
      Child child = 3;
      oneof selection {
        string label = 4;
        Child selected = 5;
      }
    }
  `);
  const value = createMessage(descriptors, "wire.Composite", {
    samples: [1, 2, 300],
    scores: { zed: 3, alpha: 1 },
    child: { first: 1, second: 2 },
    selection: { case: "label", value: "active" },
  });
  const encoded = encodeMessage(descriptors, "wire.Composite", value, { deterministic: true });
  const decoded = decodeMessage(descriptors, "wire.Composite", encoded);
  assert.deepEqual(decoded.samples, [1, 2, 300]);
  assert.equal(decoded.scores.alpha, 1);
  assert.equal(decoded.scores.zed, 3);
  assert.equal(decoded.child.first, 1);
  assert.deepEqual(decoded.selection, { case: "label", value: "active" });

  const mergedBytes = Uint8Array.of(0x1a, 0x02, 0x08, 0x07, 0x1a, 0x02, 0x10, 0x09);
  const merged = decodeMessage(descriptors, "wire.Composite", mergedBytes);
  assert.equal(merged.child.first, 7);
  assert.equal(merged.child.second, 9);
});

test("preserves unknown fields and closed enum values", () => {
  const descriptors = schema(`
    syntax = "proto2";
    package wire;
    enum State { ZERO = 0; ONE = 1; }
    message Legacy {
      optional State state = 1;
      repeated State values = 2;
    }
  `);
  const input = Uint8Array.of(0x08, 0x63, 0x10, 0x01, 0xa0, 0x06, 0x7b);
  const decoded = decodeMessage(descriptors, "wire.Legacy", input);
  assert.equal(decoded.state, undefined);
  assert.deepEqual(decoded.values, [1]);
  assert.deepEqual(encodeMessage(descriptors, "wire.Legacy", decoded), Uint8Array.of(0x10, 0x01, 0x08, 0x63, 0xa0, 0x06, 0x7b));
});

test("checks required fields and rejects malformed or out-of-range data", () => {
  const descriptors = schema(`
    syntax = "proto2";
    package wire;
    message Required { required int32 id = 1; }
  `);
  const empty = createMessage(descriptors, "wire.Required");
  assert.equal(isInitialized(descriptors, "wire.Required", empty), false);
  assert.throws(() => encodeMessage(descriptors, "wire.Required", empty), /required field/);
  assert.equal(isInitialized(descriptors, "wire.Required", { id: null }), false);
  assert.throws(() => encodeMessage(descriptors, "wire.Required", { id: null }), /required field/);
  assert.deepEqual(encodeMessage(descriptors, "wire.Required", { id: 9 }), Uint8Array.of(0x08, 0x09));
  assert.throws(() => decodeMessage(descriptors, "wire.Required", Uint8Array.of()), /required field/);
  assert.throws(() => decodeMessage(descriptors, "wire.Required", Uint8Array.of(0x0a, 0x05, 0x01)), WireFormatError);
  assert.throws(() => encodeMessage(descriptors, "wire.Required", { id: 2 ** 40 }), /32-bit integer/);
});

test("keeps runtime properties distinct when field and oneof names normalize the same way", () => {
  const descriptors = schema(`
    syntax = "proto2";
    package wire;
    message PropertyNames {
      optional string foo_bar = 1;
      optional string fooBar = 2;
      optional string selectedData = 3;
      oneof selected_data { string selected = 4; }
    }
  `);
  const descriptor = descriptors.messages.get("wire.PropertyNames");
  assert.deepEqual(descriptor.fields.map((field) => field.propertyName), ["foo_bar", "fooBar", "selectedData", "selected"]);
  assert.equal(descriptor.fields.find((field) => field.name === "selected").oneofPropertyName, "selected_data");
  assert.equal(descriptor.fieldsByPropertyName.size, descriptor.fields.length);

  const original = createMessage(descriptors, descriptor, {
    foo_bar: "snake",
    fooBar: "camel",
    selectedData: "field",
    selected_data: { case: "selected", value: "oneof" },
  });
  const decoded = decodeMessage(descriptors, descriptor, encodeMessage(descriptors, descriptor, original));
  assert.equal(decoded.foo_bar, "snake");
  assert.equal(decoded.fooBar, "camel");
  assert.equal(decoded.selectedData, "field");
  assert.deepEqual(decoded.selected_data, { case: "selected", value: "oneof" });
});

test("encodes and decodes Proto2 groups and Editions delimited messages", () => {
  const proto2 = schema(`
    syntax = "proto2";
    package wire;
    message Grouped {
      optional group Header = 1 {
        optional string source = 2;
        repeated int32 ids = 3;
      }
    }
  `);
  const group = createMessage(proto2, "wire.Grouped", { header: { source: "sender", ids: [1, -1] } });
  const groupBytes = encodeMessage(proto2, "wire.Grouped", group);
  assert.equal(Buffer.from(groupBytes).toString("hex"), "0b120673656e646572180118ffffffffffffffffff010c");
  const decodedGroup = decodeMessage(proto2, "wire.Grouped", groupBytes);
  assert.equal(decodedGroup.header.source, "sender");
  assert.deepEqual(decodedGroup.header.ids, [1, -1]);

  const editions = schema(`
    edition = "2023";
    package wire;
    message Child {}
    message Delimited { Child child = 1 [features.message_encoding = DELIMITED]; }
  `);
  const delimited = createMessage(editions, "wire.Delimited", { child: createMessage(editions, "wire.Child") });
  const delimitedBytes = encodeMessage(editions, "wire.Delimited", delimited);
  assert.deepEqual(delimitedBytes, Uint8Array.of(0x0b, 0x0c));
  assert.deepEqual(decodeMessage(editions, "wire.Delimited", delimitedBytes).child, createMessage(editions, "wire.Child"));
});

test("encodes MessageSet extensions and preserves unknown MessageSet items", () => {
  const descriptors = schema(`
    syntax = "proto2";
    package wire;
    message LegacySet {
      option message_set_wire_format = true;
      extensions 4 to max;
    }
    message Detail { optional string label = 1; }
    extend LegacySet { optional Detail detail = 1234; }
  `, "messageset.proto");
  const extension = descriptors.extensions.get("wire.detail");
  const detail = createMessage(descriptors, "wire.Detail", { label: "x" });
  const messageSet = createMessage(descriptors, "wire.LegacySet");
  messageSet.$extensions.set(extension, detail);

  const expected = Uint8Array.of(0x0b, 0x10, 0xd2, 0x09, 0x1a, 0x03, 0x0a, 0x01, 0x78, 0x0c);
  assert.deepEqual(encodeMessage(descriptors, "wire.LegacySet", messageSet), expected);
  const decoded = decodeMessage(descriptors, "wire.LegacySet", expected);
  assert.equal(decoded.$extensions.get(extension).label, "x");

  const payloadBeforeTypeId = Uint8Array.of(0x0b, 0x1a, 0x03, 0x0a, 0x01, 0x78, 0x10, 0xd2, 0x09, 0x0c);
  assert.equal(decodeMessage(descriptors, "wire.LegacySet", payloadBeforeTypeId).$extensions.get(extension).label, "x");

  const baseOnly = schema(`
    syntax = "proto2";
    package wire;
    message LegacySet {
      option message_set_wire_format = true;
      extensions 4 to max;
    }
    message Detail { optional string label = 1; }
  `, "messageset-base.proto");
  const unknown = decodeMessage(baseOnly, "wire.LegacySet", expected);
  assert.deepEqual(unknown[unknownFieldsSymbol], [expected]);
  assert.deepEqual(encodeMessage(baseOnly, "wire.LegacySet", unknown), expected);
});

test("applies Edition LEGACY_REQUIRED presence to message fields", () => {
  const descriptors = schema(`
    edition = "2023";
    package wire;
    message Child {}
    message Parent { Child child = 1 [features.field_presence = LEGACY_REQUIRED]; }
  `);
  const childField = descriptors.messages.get("wire.Parent").fieldsByName.get("child");
  assert.equal(childField.presence, "required");

  const empty = createMessage(descriptors, "wire.Parent");
  assert.equal(isInitialized(descriptors, "wire.Parent", empty), false);
  assert.throws(() => encodeMessage(descriptors, "wire.Parent", empty), /required field/);

  const value = createMessage(descriptors, "wire.Parent", {
    child: createMessage(descriptors, "wire.Child"),
  });
  const encoded = encodeMessage(descriptors, "wire.Parent", value);
  assert.deepEqual(encoded, Uint8Array.of(0x0a, 0x00));
  assert.equal(isInitialized(descriptors, "wire.Parent", decodeMessage(descriptors, "wire.Parent", encoded)), true);
  assert.throws(() => decodeMessage(descriptors, "wire.Parent", Uint8Array.of()), /required field/);
});

test("matches canonical integer wire encodings", () => {
  const descriptors = schema(`syntax = "proto3"; message Values { int32 a = 1; sint32 b = 2; string c = 3; }`);
  const encoded = encodeMessage(descriptors, "Values", { a: 150, b: -1, c: "abc" });
  assert.deepEqual(encoded, Uint8Array.of(0x08, 0x96, 0x01, 0x10, 0x01, 0x1a, 0x03, 0x61, 0x62, 0x63));
});

test("registers, encodes, decodes, clones, and preserves Proto2 extensions", () => {
  const base = parseProto(`
    syntax = "proto2";
    package extension;
    message Envelope {
      required int32 id = 1;
      extensions 100 to max;
    }
  `, "base.proto");
  const definitions = parseProto(`
    syntax = "proto2";
    package extension;
    import "base.proto";
    message Detail { required int32 code = 1; optional string label = 2; }
    extend Envelope {
      optional string trace = 100;
      repeated int32 retries = 101 [packed = true];
      optional Detail detail = 102;
      optional int32 retry_limit = 103 [default = 7];
      optional bytes salt = 104 [default = "\\xff"];
    }
  `, "extensions.proto");
  const descriptors = compileProtoFiles([base, definitions]);
  const trace = descriptors.extensions.get("extension.trace");
  const retries = descriptors.extensions.get("extension.retries");
  const detail = descriptors.extensions.get("extension.detail");
  const retryLimit = descriptors.extensions.get("extension.retry_limit");
  const salt = descriptors.extensions.get("extension.salt");
  assert.ok(trace);
  assert.ok(retries);
  assert.ok(detail);
  assert.ok(retryLimit);
  assert.ok(salt);
  assert.equal(descriptors.messages.get("extension.Envelope").extensionRanges[0].end, 536_870_911);

  const envelope = createMessage(descriptors, "extension.Envelope", { id: 7 });
  assert.equal(envelope.$extensions.get(retryLimit), undefined);
  assert.equal(envelope.$extensions.has(retryLimit), false);
  assert.equal(getExtensionValue(descriptors, envelope, retryLimit), 7);
  const firstDefaultRetries = getExtensionValue(descriptors, envelope, retries);
  assert.deepEqual(firstDefaultRetries, []);
  assert.notEqual(firstDefaultRetries, getExtensionValue(descriptors, envelope, retries));
  const defaultDetail = getExtensionValue(descriptors, envelope, detail);
  assert.equal(defaultDetail.label, undefined);
  assert.equal(envelope.$extensions.has(detail), false);
  const defaultSalt = getExtensionValue(descriptors, envelope, salt);
  assert.deepEqual(defaultSalt, Uint8Array.of(0xff));
  defaultSalt[0] = 0;
  assert.deepEqual(getExtensionValue(descriptors, envelope, salt), Uint8Array.of(0xff));
  envelope.$extensions.set(trace, "request-17");
  envelope.$extensions.set(retries, [1, 3, 5]);
  const incompleteDetail = createMessage(descriptors, "extension.Detail", { label: "incomplete" });
  envelope.$extensions.set(detail, incompleteDetail);
  assert.throws(() => encodeMessage(descriptors, "extension.Envelope", envelope), /missing a required field/);
  const detailValue = createMessage(descriptors, "extension.Detail", { code: 12, label: "ready" });
  envelope.$extensions.set(detail, detailValue);
  const bytes = encodeMessage(descriptors, "extension.Envelope", envelope, { deterministic: true });
  const decoded = decodeMessage(descriptors, "extension.Envelope", bytes);
  assert.equal(decoded.$extensions.get(trace), "request-17");
  assert.deepEqual(decoded.$extensions.get(retries), [1, 3, 5]);
  assert.equal(decoded.$extensions.get(detail).label, "ready");
  assert.deepEqual(encodeMessage(descriptors, "extension.Envelope", decoded, { deterministic: true }), bytes);

  const cloned = cloneMessage(descriptors, "extension.Envelope", decoded);
  cloned.$extensions.get(detail).label = "cloned";
  assert.equal(decoded.$extensions.get(detail).label, "ready");

  const baseOnly = compileProtoFiles([base]);
  const unknown = decodeMessage(baseOnly, "extension.Envelope", bytes);
  assert.equal(unknown.$extensions.size, 0);
  assert.equal(unknown[unknownFieldsSymbol].length, 3);
  assert.deepEqual(encodeMessage(baseOnly, "extension.Envelope", unknown), bytes);
});

test("exposes consistent field presence, clearing, defaults, and required checks", () => {
  const descriptors = schema(`
    syntax = "proto2";
    message Child { required int32 id = 1; }
    message Parent {
      required int32 id = 1;
      optional int32 count = 2;
      repeated int32 values = 3;
      map<string, int32> labels = 4;
      optional Child child = 5;
      oneof selection { string label = 6; int32 selected_count = 7; }
    }
  `);
  const parent = createMessage(descriptors, "Parent", { id: 1, selection: { case: "label", value: "chosen" } });
  assert.equal(isInitialized(descriptors, "Parent", parent), true);
  assert.doesNotThrow(() => assertInitialized(descriptors, "Parent", parent));
  assert.equal(hasField(descriptors, "Parent", parent, "id"), true);
  assert.equal(hasField(descriptors, "Parent", parent, "count"), false);
  assert.equal(getFieldValue(descriptors, "Parent", parent, "count"), 0);
  assert.deepEqual(getFieldValue(descriptors, "Parent", parent, "values"), []);
  assert.deepEqual(Object.keys(getFieldValue(descriptors, "Parent", parent, "labels")), []);

  parent.count = null;
  assert.equal(hasField(descriptors, "Parent", parent, "count"), false);
  clearField(descriptors, "Parent", parent, "count");
  clearField(descriptors, "Parent", parent, "selected_count");
  assert.deepEqual(parent.selection, { case: "label", value: "chosen" });
  clearField(descriptors, "Parent", parent, "label");
  assert.equal("selection" in parent, false);
  clearField(descriptors, "Parent", parent, "id");
  assert.equal(hasField(descriptors, "Parent", parent, "id"), false);
  assert.equal(isInitialized(descriptors, "Parent", parent), false);
  assert.throws(() => assertInitialized(descriptors, "Parent", parent), /missing a required field/);

  assert.throws(() => getFieldValue(descriptors, "Parent", parent, "absent"), /is not defined/);
  assert.throws(() => hasField(descriptors, "Parent", parent, "absent"), /is not defined/);
  assert.throws(() => clearField(descriptors, "Parent", parent, "absent"), /is not defined/);
  assert.throws(() => clearField(descriptors, "Parent", parent, "values"), /does not track presence/);
  assert.throws(() => clearField(descriptors, "Parent", parent, "labels"), /does not track presence/);
  assert.throws(() => getFieldValue(descriptors, "Parent", null, "count"), /must be an object/);
  assert.throws(() => isInitialized(descriptors, "Parent", []), /must be an object/);
});

test("rejects malformed wire input and enforces byte and recursion limits", () => {
  const descriptors = schema(`
    syntax = "proto2";
    message Node {
      optional Node child = 1;
      optional group Header = 2 { optional string title = 3; }
      repeated int32 values = 4;
      map<string, int32> labels = 5;
      optional string text = 6;
      optional fixed32 fixed = 7;
    }
  `);
  const rawVarint = (input) => {
    let value = BigInt(input);
    const bytes = [];
    while (value > 0x7fn) {
      bytes.push(Number(value & 0x7fn) | 0x80);
      value >>= 7n;
    }
    bytes.push(Number(value));
    return Uint8Array.from(bytes);
  };
  const join = (...parts) => Uint8Array.from(parts.flatMap((part) => [...part]));

  assert.throws(() => decodeMessage(descriptors, "Node", Uint8Array.of(0)), /tag cannot be zero/);
  assert.throws(() => decodeMessage(descriptors, "Node", Uint8Array.of(0x0e)), /Invalid wire type/);
  assert.throws(() => decodeMessage(descriptors, "Node", rawVarint(536_870_912n << 3n)), /Invalid field number/);
  assert.throws(() => decodeMessage(descriptors, "Node", Uint8Array.of(0x0c)), /Unexpected end-group/);
  assert.throws(() => decodeMessage(descriptors, "Node", Uint8Array.of(0x13, 0x1c)), /Unexpected end-group/);
  assert.throws(() => decodeMessage(descriptors, "Node", Uint8Array.of(0x13)), /was not terminated/);
  assert.throws(() => decodeMessage(descriptors, "Node", Uint8Array.of(0x30, 1)), /uses wire type 0; expected 2/);
  assert.throws(() => decodeMessage(descriptors, "Node", Uint8Array.of(0x32, 5, 1)), /extends past the end/);
  assert.throws(() => decodeMessage(descriptors, "Node", Uint8Array.of(0x3d, 1, 2)), /Truncated fixed32/);
  assert.throws(() => decodeMessage(descriptors, "Node", join(Uint8Array.of(0x20), new Uint8Array(9).fill(0x80), Uint8Array.of(2))), /exceeds 64 bits/);
  assert.throws(() => decodeMessage(descriptors, "Node", Uint8Array.of(0x20, 0x80)), /Truncated Protocol Buffers input/);
  assert.throws(() => decodeMessage(descriptors, "Node", Uint8Array.of(0x0a, 2, 0x0a, 0), { recursionLimit: 0 }), /recursion exceeds 0/);
  assert.throws(() => decodeMessage(descriptors, "Node", Uint8Array.of(0x08, 0), { maxBytes: 1 }), /1-byte limit/);
  const strictText = schema("syntax = \"proto3\"; message Text { string value = 1; }");
  assert.throws(() => decodeMessage(strictText, "Text", Uint8Array.of(0x0a, 1, 0xff)), /invalid UTF-8/);
  assert.throws(() => decodeMessage(descriptors, "Node", Uint8Array.of(0x22, 1, 0x80)), /Truncated Protocol Buffers input/);
  assert.throws(() => decodeMessage(descriptors, "Node", Uint8Array.of(0x2a, 2, 0x08, 1)), /Map key uses an invalid wire type/);
  assert.throws(() => decodeMessage(descriptors, "Node", Uint8Array.of(0x2a, 3, 0x0a, 0, 0x15)), /Map value uses an invalid wire type/);
  assert.throws(() => decodeMessage(descriptors, "Node", Uint8Array.of(0x2a, 1, 0x0c)), /unexpected end-group/);
  assert.throws(() => decodeMessage(descriptors, "Node", join(Uint8Array.of(0x32), rawVarint(BigInt(Number.MAX_SAFE_INTEGER) + 1n))), /Length-delimited field is too large/);
  assert.throws(() => decodeMessage(descriptors, "Node", Uint8Array.of(0x4b, 0x54)), /Mismatched end-group/);
  assert.throws(() => decodeMessage(descriptors, "Node", Uint8Array.of(0x4b)), /Group field 9 was not terminated/);
  assert.throws(() => decodeMessage(descriptors, "Node", Uint8Array.of(0x4b, 0x4c), { recursionLimit: 0 }), /Group recursion exceeds 0/);

  const nested = createMessage(descriptors, "Node", { child: createMessage(descriptors, "Node") });
  assert.throws(() => encodeMessage(descriptors, "Node", nested, { recursionLimit: 0 }), /recursion exceeds 0/);
  assert.throws(() => encodeMessage(strictText, "Text", { value: "\ud800" }), /unpaired UTF-16 surrogate/);
});

test("skips and optionally preserves each unknown wire encoding", () => {
  const descriptors = schema("syntax = \"proto3\"; message Empty {}");
  const unknown = Uint8Array.of(
    0x08, 0x96, 0x01,
    0x11, 1, 2, 3, 4, 5, 6, 7, 8,
    0x1a, 2, 9, 10,
    0x25, 11, 12, 13, 14,
    0x2b, 0x30, 1, 0x2c,
  );
  const decoded = decodeMessage(descriptors, "Empty", unknown);
  assert.deepEqual(decoded[unknownFieldsSymbol], [
    Uint8Array.of(0x08, 0x96, 0x01),
    Uint8Array.of(0x11, 1, 2, 3, 4, 5, 6, 7, 8),
    Uint8Array.of(0x1a, 2, 9, 10),
    Uint8Array.of(0x25, 11, 12, 13, 14),
    Uint8Array.of(0x2b, 0x30, 1, 0x2c),
  ]);
  assert.deepEqual(decodeMessage(descriptors, "Empty", unknown, { preserveUnknownFields: false })[unknownFieldsSymbol], undefined);
  assert.deepEqual(encodeMessage(descriptors, "Empty", decoded), unknown);
});

test("round-trips every scalar representation and grows the writer buffer", () => {
  const descriptors = schema(`
    syntax = "proto3";
    message Values {
      sint32 zigzag = 1;
      uint32 unsigned = 2;
      int64 signed64 = 3;
      uint64 unsigned64 = 4;
      fixed32 fixed = 5;
      sfixed32 signed_fixed = 6;
      fixed64 fixed_wide = 7;
      sfixed64 signed_fixed_wide = 8;
      double precise = 9;
      float approximate = 10;
      bool enabled = 11;
      string long_text = 12;
      bytes payload = 13;
      sint64 zigzag_wide = 14;
    }
  `);
  const source = createMessage(descriptors, "Values", {
    zigzag: -123,
    unsigned: 4_294_967_295,
    signed64: -(1n << 63n),
    unsigned64: (1n << 64n) - 1n,
    fixed: 0xfedcba98,
    signedFixed: -123456,
    fixedWide: (1n << 64n) - 1n,
    signedFixedWide: -(1n << 63n),
    precise: Math.PI,
    approximate: 1.25,
    enabled: true,
    longText: "x".repeat(600),
    payload: new Uint8Array(200).fill(0xab),
    zigzagWide: -(1n << 62n),
  });
  const bytes = encodeMessage(descriptors, "Values", source);
  assert.ok(bytes.length > 768);
  const decoded = decodeMessage(descriptors, "Values", bytes);
  assert.equal(decoded.zigzag, -123);
  assert.equal(decoded.unsigned, 4_294_967_295);
  assert.equal(decoded.signed64, -(1n << 63n));
  assert.equal(decoded.unsigned64, (1n << 64n) - 1n);
  assert.equal(decoded.fixed, 0xfedcba98);
  assert.equal(decoded.signedFixed, -123456);
  assert.equal(decoded.fixedWide, (1n << 64n) - 1n);
  assert.equal(decoded.signedFixedWide, -(1n << 63n));
  assert.equal(decoded.precise, Math.PI);
  assert.equal(decoded.approximate, 1.25);
  assert.equal(decoded.enabled, true);
  assert.equal(decoded.longText, "x".repeat(600));
  assert.deepEqual(decoded.payload, new Uint8Array(200).fill(0xab));
  assert.equal(decoded.zigzagWide, -(1n << 62n));

  const invalidValues = [
    ["zigzag", 2 ** 40],
    ["unsigned", -1],
    ["signed64", 1],
    ["unsigned64", -1n],
    ["fixed", -1],
    ["signedFixed", 2 ** 40],
    ["fixedWide", -1n],
    ["signedFixedWide", 1],
    ["precise", "not a number"],
    ["enabled", 1],
    ["longText", 1],
    ["payload", []],
  ];
  for (const [field, value] of invalidValues) {
    assert.throws(() => encodeMessage(descriptors, "Values", { [field]: value }), WireFormatError, field);
  }
});

test("preserves negative zero in implicit float and double fields", () => {
  const descriptors = schema(`
    syntax = "proto3";
    message Values {
      float approximate = 1;
      double precise = 2;
    }
  `);
  const value = createMessage(descriptors, "Values", { approximate: -0, precise: -0 });
  const bytes = encodeMessage(descriptors, "Values", value);
  assert.deepEqual(bytes, Uint8Array.of(
    0x0d, 0x00, 0x00, 0x00, 0x80,
    0x11, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x80,
  ));

  const decoded = decodeMessage(descriptors, "Values", bytes);
  assert.ok(Object.is(decoded.approximate, -0));
  assert.ok(Object.is(decoded.precise, -0));
  assert.deepEqual(encodeMessage(descriptors, "Values", decoded), bytes);
});

test("clones nested messages, maps, repeated values, oneofs, and unknown bytes", () => {
  const descriptors = schema(`
    syntax = "proto3";
    message Child { string value = 1; }
    message Parent {
      map<string, Child> by_name = 1;
      repeated Child children = 2;
      Child child = 3;
      oneof choice { Child selected = 4; string label = 5; }
    }
  `);
  const original = createMessage(descriptors, "Parent", {
    byName: { first: createMessage(descriptors, "Child", { value: "map" }) },
    children: [createMessage(descriptors, "Child", { value: "repeated" })],
    child: createMessage(descriptors, "Child", { value: "singular" }),
    choice: { case: "selected", value: createMessage(descriptors, "Child", { value: "oneof" }) },
  });
  const withUnknown = decodeMessage(descriptors, "Parent", Uint8Array.of(0xa0, 0x06, 0x01));
  original[unknownFieldsSymbol] = withUnknown[unknownFieldsSymbol];
  const cloned = cloneMessage(descriptors, "Parent", original);
  cloned.byName.first.value = "changed map";
  cloned.children[0].value = "changed repeated";
  cloned.child.value = "changed singular";
  cloned.choice.value.value = "changed oneof";
  assert.equal(original.byName.first.value, "map");
  assert.equal(original.children[0].value, "repeated");
  assert.equal(original.child.value, "singular");
  assert.equal(original.choice.value.value, "oneof");
  assert.notEqual(cloned[unknownFieldsSymbol][0], original[unknownFieldsSymbol][0]);
});

test("checks required nested messages in singular, repeated, and map fields", () => {
  const descriptors = schema(`
    syntax = "proto2";
    message Child { required int32 id = 1; }
    message Parent {
      optional Child single = 1;
      repeated Child items = 2;
      map<string, Child> keyed = 3;
    }
  `);
  const incomplete = createMessage(descriptors, "Child");
  assert.equal(isInitialized(descriptors, "Parent", { single: incomplete }), false);
  assert.equal(isInitialized(descriptors, "Parent", { items: [incomplete] }), false);
  assert.equal(isInitialized(descriptors, "Parent", { keyed: { child: incomplete } }), false);
  const complete = createMessage(descriptors, "Child", { id: 1 });
  assert.equal(isInitialized(descriptors, "Parent", {
    single: complete,
    items: [complete],
    keyed: { child: complete },
  }), true);
  assert.doesNotThrow(() => decodeMessage(descriptors, "Parent", Uint8Array.of(), { checkRequired: false }));
  assert.doesNotThrow(() => encodeMessage(descriptors, "Parent", {}, { checkRequired: false }));
});

test("merges repeated message fields without losing maps or nested values", () => {
  const descriptors = schema(`
    syntax = "proto3";
    message Child {
      repeated string names = 1;
      map<string, int32> scores = 2;
      Child nested = 3;
      oneof choice { string label = 4; int32 number = 5; }
    }
    message Parent { Child child = 1; }
  `);
  const first = createMessage(descriptors, "Child", {
    names: ["first"],
    scores: { shared: 1, retained: 2 },
    nested: createMessage(descriptors, "Child", { names: ["inner-first"] }),
    choice: { case: "label", value: "before" },
  });
  const second = createMessage(descriptors, "Child", {
    names: ["second"],
    scores: { shared: 9, added: 3 },
    nested: createMessage(descriptors, "Child", { names: ["inner-second"] }),
    choice: { case: "number", value: 7 },
  });
  const wrap = (message) => {
    const payload = encodeMessage(descriptors, "Child", message);
    return Uint8Array.from([0x0a, payload.length, ...payload]);
  };
  const merged = decodeMessage(descriptors, "Parent", Uint8Array.from([...wrap(first), ...wrap(second)]));
  assert.deepEqual(merged.child.names, ["first", "second"]);
  assert.deepEqual({ ...merged.child.scores }, { shared: 9, retained: 2, added: 3 });
  assert.deepEqual(merged.child.nested.names, ["inner-first", "inner-second"]);
  assert.deepEqual(merged.child.choice, { case: "number", value: 7 });
});

test("copies and validates extension storage, packed enums, and default map entries", () => {
  const descriptors = schema(`
    syntax = "proto2";
    package ext;
    enum State { ZERO = 0; ONE = 1; }
    message Child { required int32 id = 1; }
    message Envelope { extensions 100 to 200; }
    extend Envelope {
      optional Child detail = 100;
      repeated Child items = 101;
      repeated State states = 102 [packed = true];
    }
    message Maps { map<string, int32> values = 1; }
  `, "extensions-wire.proto");
  const envelope = descriptors.messages.get("ext.Envelope");
  const detail = descriptors.extensions.get("ext.detail");
  const items = descriptors.extensions.get("ext.items");
  const from = createMessage(descriptors, envelope);
  from.$extensions.set(items, [createMessage(descriptors, "ext.Child", { id: 1 })]);
  const copied = createMessage(descriptors, envelope, { $extensions: from.$extensions });
  assert.equal(copied.$extensions.get(items)[0].id, 1);
  assert.throws(() => createMessage(descriptors, envelope, { $extensions: {} }), /must be an ExtensionSet/);
  assert.throws(() => createMessage(descriptors, envelope, { $extensions: createMessage(descriptors, "ext.Maps").$extensions }), /must belong to/);
  assert.throws(() => encodeMessage(descriptors, envelope, { $extensions: {} }), /must be an ExtensionSet/);
  assert.throws(() => getExtensionValue(descriptors, copied, { ...detail, fullName: "ext.other" }), /is not registered/);

  copied.$extensions.set(items, "wrong");
  assert.throws(() => isInitialized(descriptors, envelope, copied), /must be an array/);
  copied.$extensions.set(items, [createMessage(descriptors, "ext.Child")]);
  assert.equal(isInitialized(descriptors, envelope, copied), false);
  copied.$extensions.set(items, [createMessage(descriptors, "ext.Child", { id: 1 })]);
  assert.equal(isInitialized(descriptors, envelope, copied), true);

  const packedUnknownEnum = Uint8Array.of(0xb2, 0x06, 2, 1, 2);
  const decoded = decodeMessage(descriptors, envelope, packedUnknownEnum);
  assert.deepEqual(decoded.$extensions.get(descriptors.extensions.get("ext.states")), [1]);
  assert.deepEqual(decoded[unknownFieldsSymbol], [Uint8Array.of(0xb0, 0x06, 2)]);
  const discardedUnknown = decodeMessage(descriptors, envelope, packedUnknownEnum, { preserveUnknownFields: false });
  assert.deepEqual(discardedUnknown[unknownFieldsSymbol], undefined);

  const defaultEntry = decodeMessage(descriptors, "ext.Maps", Uint8Array.of(0x0a, 0));
  assert.equal(defaultEntry.values[""], 0);
  assert.deepEqual(encodeMessage(descriptors, "ext.Maps", { values: { "": 0 } }), Uint8Array.of(0x0a, 0));
});

test("covers extension defaults, merging, unpacked values, and malformed descriptors", () => {
  const descriptors = schema(`
    syntax = "proto2";
    package wire;
    enum State { READY = 1; }
    message Child { optional int32 left = 1; optional int32 right = 2; }
    message Host { extensions 100 to max; }
    extend Host {
      optional Child detail = 100;
      repeated int32 values = 101 [packed = false];
      optional bytes payload = 102 [default = "abc"];
      optional State state = 103 [default = READY];
      optional int32 count = 104;
    }
  `);
  const host = createMessage(descriptors, "wire.Host");
  const detail = descriptors.extensions.get("wire.detail");
  const values = descriptors.extensions.get("wire.values");
  const payload = descriptors.extensions.get("wire.payload");
  const state = descriptors.extensions.get("wire.state");
  const count = descriptors.extensions.get("wire.count");

  assert.deepEqual(getExtensionValue(descriptors, host, payload), Uint8Array.of(97, 98, 99));
  assert.equal(getExtensionValue(descriptors, host, state), 1);
  count.field.defaultValue = 1n;
  assert.equal(getExtensionValue(descriptors, host, count), 1);
  payload.field.defaultValue = "bytes";
  assert.deepEqual(getExtensionValue(descriptors, host, payload), Uint8Array.of(98, 121, 116, 101, 115));

  const mergedBytes = Uint8Array.of(0xa2, 0x06, 0x02, 0x08, 0x01, 0xa2, 0x06, 0x02, 0x10, 0x02);
  const merged = decodeMessage(descriptors, "wire.Host", mergedBytes);
  assert.equal(merged.$extensions.get(detail).left, 1);
  assert.equal(merged.$extensions.get(detail).right, 2);

  const repeated = createMessage(descriptors, "wire.Host");
  repeated.$extensions.set(values, [4, 5]);
  assert.deepEqual(encodeMessage(descriptors, "wire.Host", repeated), Uint8Array.of(0xa8, 0x06, 0x04, 0xa8, 0x06, 0x05));

  detail.field.type = { message: "wire.Missing" };
  assert.throws(() => getExtensionValue(descriptors, host, detail), /could not be resolved/);
  detail.field.type = { message: "wire.Child" };

  const mapSchema = schema(`syntax = "proto3"; message Maps { map<bool, string> flags = 1; map<int64, string> counts = 2; map<int32, string> small = 3; }`);
  const mapBytes = encodeMessage(mapSchema, "Maps", { flags: { true: "yes", false: "no" }, counts: { "20": "twenty", "-2": "negative" }, small: { "-3": "small" } }, { deterministic: true });
  assert.equal(decodeMessage(mapSchema, "Maps", mapBytes).flags.false, "no");
  assert.equal(decodeMessage(mapSchema, "Maps", mapBytes).counts["-2"], "negative");
  assert.equal(decodeMessage(mapSchema, "Maps", mapBytes).small["-3"], "small");
  const withUnknownMapEntry = Uint8Array.of(0x12, 7, 0x08, 7, 0x12, 1, 0x78, 0x18, 9);
  assert.equal(decodeMessage(mapSchema, "Maps", withUnknownMapEntry).counts[7], "x");

  const packedMessageSchema = schema(`syntax = "proto3"; message Child {} message Parent { repeated Child children = 1; }`);
  packedMessageSchema.messages.get("Parent").fields[0].packed = true;
  assert.throws(() => encodeMessage(packedMessageSchema, "Parent", { children: [{}] }), /cannot be packed/);

  const nestedExtensionSchema = schema(`
    syntax = "proto2";
    message Leaf { optional int32 left = 1; optional int32 right = 2; }
    message Child { extensions 10 to 20; }
    extend Child {
      optional int32 scalar = 10;
      repeated int32 values = 11;
      optional Leaf leaf = 12;
    }
    message Parent { optional Child child = 1; }
  `);
  const childExtensions = ["scalar", "values", "leaf"].map((name) => nestedExtensionSchema.extensions.get(name));
  const firstChild = createMessage(nestedExtensionSchema, "Child");
  firstChild.$extensions.set(childExtensions[0], 1);
  firstChild.$extensions.set(childExtensions[1], [1]);
  firstChild.$extensions.set(childExtensions[2], createMessage(nestedExtensionSchema, "Leaf", { left: 2 }));
  const secondChild = createMessage(nestedExtensionSchema, "Child");
  secondChild.$extensions.set(childExtensions[0], 3);
  secondChild.$extensions.set(childExtensions[1], [4]);
  secondChild.$extensions.set(childExtensions[2], createMessage(nestedExtensionSchema, "Leaf", { right: 5 }));
  const wrapChild = (child) => {
    const bytes = encodeMessage(nestedExtensionSchema, "Parent", { child });
    return bytes;
  };
  const mergedChild = decodeMessage(nestedExtensionSchema, "Parent", Uint8Array.from([...wrapChild(firstChild), ...wrapChild(secondChild)])).child;
  assert.equal(mergedChild.$extensions.get(childExtensions[0]), 3);
  assert.deepEqual(mergedChild.$extensions.get(childExtensions[1]), [1, 4]);
  assert.equal(mergedChild.$extensions.get(childExtensions[2]).left, 2);
  assert.equal(mergedChild.$extensions.get(childExtensions[2]).right, 5);

  const messageSet = schema(`
    syntax = "proto2";
    message Set { option message_set_wire_format = true; extensions 4 to max; }
    message Detail { optional string label = 1; }
    extend Set { optional Detail detail = 1234; }
  `);
  const setExtension = messageSet.extensions.get("detail");
  const setValue = createMessage(messageSet, "Set");
  setValue.$extensions.set(setExtension, createMessage(messageSet, "Detail", { label: "x" }));
  const validMessageSetBytes = Uint8Array.of(0x0b, 0x10, 0xd2, 0x09, 0x1a, 0x03, 0x0a, 0x01, 0x78, 0x0c);
  const unknownMessageSetBytes = Uint8Array.of(0x0b, 0x20, 0x01, 0x0c);
  assert.deepEqual(decodeMessage(messageSet, "Set", unknownMessageSetBytes)[unknownFieldsSymbol], [unknownMessageSetBytes]);
  setExtension.field.type = "string";
  assert.throws(() => encodeMessage(messageSet, "Set", setValue), /not a valid MessageSet extension/);
  assert.throws(() => decodeMessage(messageSet, "Set", validMessageSetBytes), /not a valid MessageSet extension/);

  const invalidDefault = descriptors.extensions.get("wire.count");
  invalidDefault.field.type = { enum: "wire.State" };
  invalidDefault.field.defaultValue = { identifier: "MISSING" };
  assert.throws(() => getExtensionValue(descriptors, host, invalidDefault), /Unknown enum default/);

  const oneofSchema = schema(`syntax = "proto3"; message Choice { oneof selected_choice { string label = 1; } }`);
  oneofSchema.messages.get("Choice").fields[0].oneofPropertyName = undefined;
  assert.deepEqual(encodeMessage(oneofSchema, "Choice", { selectedChoice: { case: "label", value: "x" } }), Uint8Array.of(0x0a, 1, 0x78));

  const lowSurrogateSchema = schema(`syntax = "proto3"; message Text { string value = 1; }`);
  assert.throws(() => encodeMessage(lowSurrogateSchema, "Text", { value: "\udc00" }), /unpaired UTF-16 surrogate/);
});
