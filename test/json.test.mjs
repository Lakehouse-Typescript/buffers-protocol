import assert from "node:assert/strict";
import test from "node:test";
import {
  compileProtoFiles,
  compileProtoFilesWithDiagnostics,
  createMessage,
  fromJson,
  parseMessageJson,
  parseProto,
  stringifyMessage,
  toJson,
  WireFormatError,
} from "../dist/index.js";

function schema(source, name = "json.proto") {
  return compileProtoFiles([parseProto(source, name)]);
}

test("matches protobuf JSON names and validates ALLOW collisions", () => {
  const descriptors = schema(`
    edition = "2023";
    message Names {
      string double__under = 1;
      string foo_2bar = 2;
      string _start = 3;
      string trailing__ = 4;
    }
  `);
  assert.deepEqual(descriptors.messages.get("Names").fields.map((field) => [field.name, field.jsonName]), [
    ["double__under", "doubleUnder"],
    ["foo_2bar", "foo2bar"],
    ["_start", "Start"],
    ["trailing__", "trailing"],
  ]);

  const conflict = `edition = "2023"; message M { string foo_bar = 1; string other = 2 [json_name = "fooBar"]; }`;
  assert.throws(() => schema(conflict, "json-conflict.proto"), /custom JSON name of field "other".*conflicts with the default JSON name of field "foo_bar"/);
  assert.throws(() => schema('edition = "2023"; message M { string value = 1 [json_name = 7]; }'), /Expected string for JSON name/);
  assert.throws(() => schema('syntax = "proto3"; message M { string value = 1 [json_name = "bad\\000name"]; }'), /json_name cannot have embedded null characters/);
});

test("reports legacy ProtoJSON collisions as warnings with lexical overrides", () => {
  const source = 'syntax = "proto2"; message M { optional string foo_bar = 1; optional string other = 2 [json_name = "fooBar"]; }';
  const result = compileProtoFilesWithDiagnostics([parseProto(source, "legacy-json.proto")]);
  assert.equal(result.warnings.length, 1);
  assert.equal(result.warnings[0].severity, "warning");
  assert.match(result.warnings[0].message, /conflicts with the default JSON name/);
  assert.doesNotThrow(() => compileProtoFiles([parseProto(source, "legacy-json.proto")]));

  const inheritedLegacy = `
    edition = "2023";
    message Outer {
      option features.json_format = LEGACY_BEST_EFFORT;
      message Inner { string foo_bar = 1; string other = 2 [json_name = "fooBar"]; }
    }
  `;
  assert.equal(compileProtoFilesWithDiagnostics([parseProto(inheritedLegacy)]).warnings.length, 1);

  const overriddenAllow = `
    edition = "2023";
    option features.json_format = LEGACY_BEST_EFFORT;
    message Outer {
      message Inner {
        option features.json_format = ALLOW;
        string foo_bar = 1;
        string other = 2 [json_name = "fooBar"];
      }
    }
  `;
  assert.throws(() => compileProtoFiles([parseProto(overriddenAllow)]), /custom JSON name.*conflicts with the default JSON name/);
});

test("prioritizes effective JSON names over another field's proto name", () => {
  const descriptors = schema(`
    syntax = "proto2";
    message Names {
      optional string foo_bar = 1;
      optional string alias = 2 [json_name = "foo_bar"];
    }
  `);
  const original = { fooBar: "default JSON name", alias: "custom JSON name" };
  const json = toJson(descriptors, "Names", original);
  const decoded = fromJson(descriptors, "Names", json);
  assert.equal(decoded.fooBar, "default JSON name");
  assert.equal(decoded.alias, "custom JSON name");
});

test("applies last-wins semantics to duplicate fields and optionally rejects them", () => {
  const descriptors = schema(`
    syntax = "proto3";
    message Fields {
      optional int32 explicit_value = 1;
      int32 implicit_value = 2;
      repeated int32 items = 3;
      map<string, int32> counts = 4;
      oneof choice { string first = 5; string second = 6; }
    }
  `);
  const value = parseMessageJson(descriptors, "Fields", `{
    "explicitValue": 1,
    "explicit_value": 2,
    "implicitValue": 3,
    "implicitValue": null,
    "items": [1],
    "items": null,
    "counts": {"a": 1},
    "counts": null,
    "second": "last"
  }`);
  assert.equal(value.explicitValue, 2);
  assert.equal(value.implicitValue, 0);
  assert.deepEqual(value.items, []);
  assert.deepEqual(Object.keys(value.counts), []);
  assert.deepEqual(value.choice, { case: "second", value: "last" });

  const preserved = parseMessageJson(descriptors, "Fields", `{"first":"set","second":null}`);
  assert.deepEqual(preserved.choice, { case: "first", value: "set" });
  const cleared = parseMessageJson(descriptors, "Fields", `{"first":"set","first":null}`);
  assert.equal(cleared.choice, undefined);
  const objectInput = fromJson(descriptors, "Fields", { explicitValue: 1, explicit_value: 2 });
  assert.equal(objectInput.explicitValue, 2);
  assert.deepEqual(fromJson(descriptors, "Fields", { first: "a", second: "b" }).choice, { case: "second", value: "b" });
  assert.deepEqual(parseMessageJson(descriptors, "Fields", `{"first":"a","second":"b"}`).choice, { case: "second", value: "b" });
  assert.throws(() => fromJson(descriptors, "Fields", { first: "a", second: "b" }, { rejectDuplicateFields: true }), /Multiple fields from oneof/);
  assert.throws(() => parseMessageJson(descriptors, "Fields", `{"first":"a","first":"b"}`, { rejectDuplicateFields: true }), /Duplicate JSON field/);
  assert.throws(() => parseMessageJson(descriptors, "Fields", `{"explicitValue":1,"explicit_value":2}`, { rejectDuplicateFields: true }), /Duplicate JSON field/);
});

test("checks keys within each map after conversion to the declared key type", () => {
  const descriptors = schema(`
    syntax = "proto3";
    enum State { UNKNOWN = 0; READY = 1; }
    message Inventory {
      map<string, int32> counts = 1;
      map<int64, string> labels = 2;
      map<bool, string> flags = 3;
      map<int32, State> states = 4;
      repeated Inventory children = 5;
    }
  `);
  const strict = { rejectDuplicateFields: true };
  const read = (text, options) => parseMessageJson(descriptors, "Inventory", text, options);
  for (const [text, field, key, expected] of [
    ['{"counts":{"tea":1,"tea":2}}', "counts", "tea", 2],
    [String.raw`{"counts":{"tea":1,"t\u0065a":3}}`, "counts", "tea", 3],
    ['{"counts":{"__proto__":1,"__proto__":4}}', "counts", "__proto__", 4],
    ['{"flags":{"false":"a","false":"b"}}', "flags", "false", "b"],
    ['{"labels":{"-0":"a","0":"b"}}', "labels", "0", "b"],
    ['{"labels":{"1":"a","01":"b"}}', "labels", "1", "b"],
    ['{"labels":{"09007199254740993":"a","9007199254740993":"b"}}', "labels", "9007199254740993", "b"],
  ]) {
    assert.equal(read(text)[field][key], expected, text);
    assert.throws(() => read(text, strict), /Duplicate JSON map key/, text);
    assert.throws(() => read(`{"children":[${text}]}`, strict), /Duplicate JSON map key/, text);
  }
  assert.throws(() => fromJson(descriptors, "Inventory", { labels: { "01": "a", "1": "b" } }, strict), /Duplicate JSON map key/);
  assert.throws(() => read('{"states":{"01":"FUTURE","1":"READY"}}', { ...strict, ignoreUnknownFields: true }), /Duplicate JSON map key/);
  const valid = read(`{
    "counts":{"1":1,"01":2}, "labels":{"9007199254740992":"a","9007199254740993":"b"},
    "children":[{"counts":{"1":3}},{"counts":{"1":4}}]
  }`, strict);
  assert.deepEqual({ ...valid.counts }, { "1": 1, "01": 2 });
  assert.deepEqual({ ...valid.labels }, { "9007199254740992": "a", "9007199254740993": "b" });
  assert.deepEqual(valid.children.map(child => child.counts["1"]), [3, 4]);
});

test("keeps exact numeric tokens distinct from JSON objects", () => {
  const descriptors = schema(`
    syntax = "proto3";
    import "google/protobuf/struct.proto";
    message Item { string raw = 1; }
    message Record {
      map<string, string> labels = 1;
      Item item = 2;
      google.protobuf.Struct meta = 3;
      google.protobuf.Value value = 4;
    }
  `);
  for (const rejectDuplicateFields of [false, true]) {
    const read = text => parseMessageJson(descriptors, "Record", text, { rejectDuplicateFields });
    for (const key of ["labels", "item", "meta"]) {
      for (const number of ["7", "9007199254740993"]) {
        assert.throws(() => read(`{"${key}":${number}}`), /must be .*JSON object/);
      }
    }
    const valid = { labels: { raw: "7" }, item: { raw: "7" }, meta: { raw: 7 }, value: 7 };
    assert.deepEqual(toJson(descriptors, "Record", read(JSON.stringify(valid))), valid);
  }
});

test("checks duplicate keys in Struct, nested Value and Any envelopes", () => {
  const descriptors = schema(`
    syntax = "proto3";
    import "google/protobuf/any.proto";
    import "google/protobuf/struct.proto";
    message Item { int32 item_id = 1; }
  `);
  const type = "type.googleapis.com/Item";
  const struct = "type.googleapis.com/google.protobuf.Struct";
  for (const [name, text, expected] of [
    ["Struct", '{"a":null,"a":2}', { a: 2 }],
    ["Value", String.raw`[{"tea":1,"t\u0065a":2}]`, [{ tea: 2 }]],
    ["Any", `{"@type":"${struct}","itemId":1,"@type":"${type}"}`, { "@type": type, itemId: 1 }],
    ["Any", `{"value":{"a":1},"@type":"${struct}","value":{"b":2}}`, { "@type": struct, value: { b: 2 } }],
    ["Any", `{"@type":"${struct}","value":{"a":1,"a":2}}`, { "@type": struct, value: { a: 2 } }],
    ["Any", `{"item_id":1,"@type":"${type}","itemId":2}`, { "@type": type, itemId: 2 }],
  ]) {
    const message = "google.protobuf." + name;
    assert.deepEqual(toJson(descriptors, message, parseMessageJson(descriptors, message, text)), expected);
    assert.throws(() => parseMessageJson(descriptors, message, text, { rejectDuplicateFields: true }), /Duplicate JSON field/, text);
  }
  const wrapped = { "@type": struct, value: { "@type": type, value: [{ a: 1 }, { a: 2 }] } };
  const value = parseMessageJson(descriptors, "google.protobuf.Any", JSON.stringify(wrapped), { rejectDuplicateFields: true });
  assert.deepEqual(toJson(descriptors, "google.protobuf.Any", value), wrapped);
});

test("maps ProtoJSON names, enums, base64, maps, oneofs, and 64-bit integers", () => {
  const descriptors = schema(`
    syntax = "proto3";
    package json;
    enum Color { COLOR_UNSPECIFIED = 0; COLOR_RED = 1; }
    message Record {
      int64 count = 1;
      uint32 small = 2;
      Color color = 3;
      bytes payload = 4;
      map<int64, string> labels = 5;
      optional int32 explicit_value = 6;
      repeated string names = 7;
      oneof selection { string first = 8; string second = 9; }
    }
  `);

  const decoded = parseMessageJson(descriptors, "json.Record", `{
    "count": "9223372036854775807",
    "small": "4294967295",
    "color": "COLOR_RED",
    "payload": "AQI",
    "labels": {"10": "ten", "-2": "negative"},
    "explicitValue": 0,
    "names": ["one", "two"],
    "second": "selected"
  }`);
  assert.equal(decoded.count, 9_223_372_036_854_775_807n);
  assert.equal(decoded.small, 4_294_967_295);
  assert.equal(decoded.color, 1);
  assert.deepEqual(decoded.payload, Uint8Array.of(1, 2));
  assert.equal(decoded.labels["-2"], "negative");
  assert.equal(decoded.explicitValue, 0);
  assert.deepEqual(decoded.selection, { case: "second", value: "selected" });

  const json = toJson(descriptors, "json.Record", decoded, { sortMapKeys: true });
  assert.deepEqual(JSON.parse(JSON.stringify(json)), {
    count: "9223372036854775807",
    small: 4_294_967_295,
    color: "COLOR_RED",
    payload: "AQI=",
    labels: { "-2": "negative", "10": "ten" },
    explicitValue: 0,
    names: ["one", "two"],
    second: "selected",
  });
  assert.equal(JSON.parse(stringifyMessage(descriptors, "json.Record", decoded)).count, "9223372036854775807");
  assert.throws(() => fromJson(descriptors, "json.Record", { unknown: 1 }), /Unknown JSON field/);
  assert.deepEqual(fromJson(descriptors, "json.Record", { first: "a", second: "b" }).selection, { case: "second", value: "b" });
  assert.throws(() => fromJson(descriptors, "json.Record", { color: 2 ** 40 }), /int32 range/);
  assert.throws(() => parseMessageJson(descriptors, "json.Record", `{"color":2147483648}`), /int32 range/);
  assert.throws(() => toJson(descriptors, "json.Record", { color: 2 ** 40 }), /int32 range/);
  assert.throws(() => toJson(descriptors, "json.Record", { count: 1n << 63n }), /outside the int64 range/);
  assert.equal(parseMessageJson(descriptors, "json.Record", `{"count":9007199254740993}`).count, 9_007_199_254_740_993n);
  assert.equal(parseMessageJson(descriptors, "json.Record", `{"count":9223372036854775807}`).count, 2n ** 63n - 1n);
  assert.throws(() => parseMessageJson(descriptors, "json.Record", `{"count":9223372036854775808}`), /outside the int64 range/);
  assert.throws(() => parseMessageJson(descriptors, "json.Record", `{"count":1.0000000000000001}`), /nonzero fractional portion/);
  assert.throws(() => fromJson(descriptors, "json.Record", { payload: "YQ=" }), /padding/);
  assert.throws(() => fromJson(descriptors, "json.Record", { labels: { nope: "value" } }), /integer map key/);
});

test("round-trips well-known types through their ProtoJSON representations", () => {
  const descriptors = schema(`
    syntax = "proto3";
    package json;
    import "google/protobuf/any.proto";
    import "google/protobuf/duration.proto";
    import "google/protobuf/field_mask.proto";
    import "google/protobuf/struct.proto";
    import "google/protobuf/timestamp.proto";
    import "google/protobuf/wrappers.proto";
    message Child { string name = 1; }
    message WellKnown {
      google.protobuf.Timestamp at = 1;
      google.protobuf.Duration elapsed = 2;
      google.protobuf.FieldMask mask = 3;
      google.protobuf.StringValue title = 4;
      google.protobuf.Struct data = 5;
      google.protobuf.Value arbitrary = 6;
      google.protobuf.Any any = 7;
    }
  `);

  const value = parseMessageJson(descriptors, "json.WellKnown", `{
    "at": "1970-01-01T01:00:00.123456+01:00",
    "elapsed": "-1.5s",
    "mask": "userName.displayName,field2",
    "title": "hello",
    "data": {"message": "hi", "values": [1, null, true]},
    "arbitrary": null,
    "any": {"@type": "type.googleapis.com/json.Child", "name": "User01"}
  }`);
  assert.equal(value.at.seconds, 0n);
  assert.equal(value.at.nanos, 123_456_000);
  assert.equal(value.elapsed.seconds, -1n);
  assert.equal(value.elapsed.nanos, -500_000_000);
  assert.deepEqual(value.mask.paths, ["user_name.display_name", "field2"]);
  assert.deepEqual(value.arbitrary.kind, { case: "nullValue", value: 0 });
  assert.ok(value.any.value instanceof Uint8Array);

  const output = toJson(descriptors, "json.WellKnown", value);
  assert.equal(output.at, "1970-01-01T00:00:00.123456Z");
  assert.equal(output.elapsed, "-1.500s");
  assert.equal(output.mask, "userName.displayName,field2");
  assert.equal(output.title, "hello");
  assert.deepEqual(JSON.parse(JSON.stringify(output.data)), { message: "hi", values: [1, null, true] });
  assert.equal(output.arbitrary, null);
  assert.deepEqual(JSON.parse(JSON.stringify(output.any)), { "@type": "type.googleapis.com/json.Child", name: "User01" });

  const absentTitle = fromJson(descriptors, "google.protobuf.StringValue", null);
  assert.equal(absentTitle.value, "");
  assert.throws(() => fromJson(descriptors, "google.protobuf.Value", Infinity), /non-finite JSON numbers/);
  assert.throws(() => parseMessageJson(descriptors, "google.protobuf.Value", "1e400"), /non-finite JSON numbers/);
  assert.throws(() => toJson(descriptors, "google.protobuf.Value", { kind: { case: "numberValue", value: Infinity } }), /non-finite JSON numbers/);
  const maximumDuration = fromJson(descriptors, "google.protobuf.Duration", "315576000000.000000001s");
  assert.equal(maximumDuration.seconds, 315_576_000_000n);
  assert.equal(maximumDuration.nanos, 1);
  assert.equal(toJson(descriptors, "google.protobuf.Duration", maximumDuration), "315576000000.000000001s");
  const minimumDuration = fromJson(descriptors, "google.protobuf.Duration", "-315576000000.000000001s");
  assert.equal(minimumDuration.seconds, -315_576_000_000n);
  assert.equal(minimumDuration.nanos, -1);
  const invalidTimestamp = createMessage(descriptors, "google.protobuf.Timestamp", { seconds: 0n, nanos: 1.5 });
  assert.throws(() => toJson(descriptors, "google.protobuf.Timestamp", invalidTimestamp), /nanos must be an integer/);
  const timestamp = createMessage(descriptors, "google.protobuf.Timestamp", { seconds: -1n, nanos: 500_000_000 });
  assert.equal(toJson(descriptors, "google.protobuf.Timestamp", timestamp), "1969-12-31T23:59:59.500Z");
});

test("validates ProtoJSON nesting, ranges, and singular null behavior", () => {
  const descriptors = schema(`syntax = "proto3"; enum State { ZERO = 0; } message Input { int32 number = 1; repeated int32 values = 2; double ratio = 3; int64 wide = 4; State state = 5; }`);
  const absent = fromJson(descriptors, "Input", { number: null, values: null });
  assert.equal(absent.number, 0);
  assert.deepEqual(absent.values, []);
  assert.throws(() => parseMessageJson(descriptors, "Input", `{"number": 1e999999}`), /Expected an integer/);
  assert.throws(() => parseMessageJson(descriptors, "Input", `{"ratio": 1e400}`), /outside the finite range/);
  assert.throws(() => fromJson(descriptors, "Input", { ratio: Infinity }), /finite JSON number/);
  assert.throws(() => fromJson(descriptors, "Input", { ratio: 1n }), /floating-point special string/);
  assert.throws(() => fromJson(descriptors, "Input", { state: 2 ** 40 }), /int32 range/);
  assert.equal(parseMessageJson(descriptors, "Input", `{"wide":9007199254740993}`).wide, 9_007_199_254_740_993n);
  assert.equal(parseMessageJson(descriptors, "Input", `{"wide":"9007199254740993"}`).wide, 9_007_199_254_740_993n);
  assert.throws(() => fromJson(descriptors, "Input", { number: 2 ** 40 }), /int32 range/);
  assert.throws(() => fromJson(descriptors, "Input", { values: [1, null] }), /cannot contain null/);
  assert.throws(() => parseMessageJson(descriptors, "Input", `{"number":`), WireFormatError);
});

test("maps registered extensions through their bracketed ProtoJSON names", () => {
  const descriptors = compileProtoFiles([
    parseProto(`syntax = "proto2"; package jsonext; message Envelope { required int32 id = 1; extensions 100 to max; }`, "base.proto"),
    parseProto(`
      syntax = "proto2";
      package jsonext;
      import "base.proto";
      extend Envelope {
        optional string trace_id = 100;
        repeated int32 retries = 101;
      }
    `, "extensions.proto"),
  ]);
  const value = fromJson(descriptors, "jsonext.Envelope", {
    id: 9,
    "[jsonext.trace_id]": "request-9",
    "[jsonext.retries]": [2, 4],
  });
  assert.equal(value.$extensions.get(descriptors.extensions.get("jsonext.trace_id")), "request-9");
  assert.deepEqual(value.$extensions.get(descriptors.extensions.get("jsonext.retries")), [2, 4]);
  assert.deepEqual(JSON.parse(JSON.stringify(toJson(descriptors, "jsonext.Envelope", value))), {
    id: 9,
    "[jsonext.trace_id]": "request-9",
    "[jsonext.retries]": [2, 4],
  });
  assert.throws(() => fromJson(descriptors, "jsonext.Envelope", { "[jsonext.missing]": 1 }), /Unknown JSON field/);
});

test("checks required fields when converting ProtoJSON", () => {
  const descriptors = schema('syntax = "proto2"; message Required { required int32 id = 1; }');
  assert.throws(() => fromJson(descriptors, "Required", {}), /missing a required field/);
  assert.throws(() => fromJson(descriptors, "Required", { id: null }), /missing a required field/);
  assert.throws(() => toJson(descriptors, "Required", {}), /missing a required field/);
  assert.deepEqual(JSON.parse(JSON.stringify(toJson(descriptors, "Required", { id: 7 }))), { id: 7 });
});

test("applies JSON output options and validates repeated, map, enum, and byte values", () => {
  const descriptors = schema(`
    syntax = "proto3";
    enum State { ZERO = 0; READY = 1; }
    message Options {
      int32 field_name = 1;
      repeated int32 values = 2;
      map<bool, string> labels = 3;
      State state = 4;
      bytes payload = 5;
    }
  `);
  const empty = createMessage(descriptors, "Options");
  assert.deepEqual(JSON.parse(JSON.stringify(toJson(descriptors, "Options", empty))), {});
  assert.deepEqual(JSON.parse(JSON.stringify(toJson(descriptors, "Options", empty, {
    emitDefaultValues: true,
    useProtoFieldNames: true,
    enumsAsNumbers: true,
  }))), {
    field_name: 0,
    values: [],
    labels: {},
    state: 0,
    payload: "",
  });

  const value = fromJson(descriptors, "Options", {
    field_name: 3,
    values: [1, 2],
    labels: { true: "yes", false: "no" },
    state: "READY",
    payload: "-_8",
    ignored: "field",
  }, { ignoreUnknownFields: true });
  assert.equal(value.fieldName, 3);
  assert.deepEqual(value.payload, Uint8Array.of(0xfb, 0xff));
  assert.equal(toJson(descriptors, "Options", value).state, "READY");
  assert.equal(toJson(descriptors, "Options", value, { enumsAsNumbers: true }).state, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(toJson(descriptors, "Options", value, { sortMapKeys: true }))).labels, {
    false: "no",
    true: "yes",
  });

  assert.throws(() => fromJson(descriptors, "Options", { values: "one" }), /must be a JSON array/);
  assert.throws(() => fromJson(descriptors, "Options", { values: [1, null] }), /cannot contain null/);
  assert.throws(() => fromJson(descriptors, "Options", { labels: [] }), /must be a JSON object/);
  assert.throws(() => fromJson(descriptors, "Options", { labels: { maybe: "value" } }), /Invalid bool map key/);
  assert.throws(() => fromJson(descriptors, "Options", { labels: { true: null } }), /cannot contain null values/);
  assert.throws(() => fromJson(descriptors, "Options", { payload: "+_8" }), /Invalid base64 value/);
  assert.deepEqual(fromJson(descriptors, "Options", { payload: "AB==" }).payload, Uint8Array.of(0));
  assert.throws(() => toJson(descriptors, "Options", { payload: "bytes" }), /Uint8Array/);
  assert.throws(() => toJson(descriptors, "Options", { state: 1.5 }), /must be integers/);
  assert.throws(() => fromJson(descriptors, "Options", { state: "MISSING" }), /Unknown enum value/);
});

test("validates special ProtoJSON values, timestamps, durations, and nesting limits", () => {
  const descriptors = schema(`
    syntax = "proto3";
    import "google/protobuf/any.proto";
    import "google/protobuf/duration.proto";
    import "google/protobuf/field_mask.proto";
    import "google/protobuf/struct.proto";
    import "google/protobuf/timestamp.proto";
    import "google/protobuf/wrappers.proto";
    message Node { Node child = 1; }
    message Holder {
      google.protobuf.Any any = 1;
      google.protobuf.Duration duration = 2;
      google.protobuf.FieldMask mask = 3;
      google.protobuf.Struct object = 4;
      google.protobuf.Timestamp timestamp = 5;
      google.protobuf.Int32Value count = 6;
      Node node = 7;
    }
  `);
  assert.equal(fromJson(descriptors, "google.protobuf.FieldMask", "").paths.length, 0);
  assert.deepEqual(fromJson(descriptors, "google.protobuf.FieldMask", "userName.displayName").paths, ["user_name.display_name"]);
  assert.throws(() => fromJson(descriptors, "google.protobuf.Any", []), /must be represented by a JSON object/);
  assert.throws(() => fromJson(descriptors, "google.protobuf.Any", { name: "missing" }), /requires a string @type/);
  assert.throws(() => fromJson(descriptors, "google.protobuf.Any", { "@type": "" }), /requires a string @type/);
  assert.throws(() => fromJson(descriptors, "google.protobuf.Any", { "@type": "type.googleapis.com/google.protobuf.Timestamp" }), /requires a value field/);
  assert.throws(() => fromJson(descriptors, "google.protobuf.Any", {
    "@type": "type.googleapis.com/google.protobuf.Timestamp",
    value: "1970-01-01T00:00:00Z",
    extra: true,
  }), /accepts only @type and value/);
  assert.throws(() => fromJson(descriptors, "google.protobuf.Timestamp", 0), /RFC 3339 string/);
  for (const timestamp of [
    "not-a-time",
    "0000-01-01T00:00:00Z",
    "2023-02-29T00:00:00Z",
    "2023-01-01T00:00:00.1234567890Z",
    "2023-01-01T00:00:00+24:00",
    "0001-01-01T00:00:00+23:59",
  ]) {
    assert.throws(() => fromJson(descriptors, "google.protobuf.Timestamp", timestamp), WireFormatError);
  }
  assert.throws(() => fromJson(descriptors, "google.protobuf.Duration", "1.1234567890s"), /Invalid ProtoJSON Duration/);
  assert.throws(() => fromJson(descriptors, "google.protobuf.Duration", "315576000001s"), /outside its valid range/);
  assert.throws(() => toJson(descriptors, "google.protobuf.Duration", { seconds: 1n, nanos: -1 }), /share the same sign/);
  assert.throws(() => fromJson(descriptors, "google.protobuf.Struct", []), /must be represented by a JSON object/);
  assert.throws(() => fromJson(descriptors, "google.protobuf.ListValue", {}), /must be represented by a JSON array/);
  assert.throws(() => fromJson(descriptors, "google.protobuf.Int32Value", "not an integer"), /integer JSON value/);

  const nested = createMessage(descriptors, "Holder", {
    node: createMessage(descriptors, "Node", { child: createMessage(descriptors, "Node") }),
  });
  assert.throws(() => toJson(descriptors, "Holder", nested, { recursionLimit: 0 }), /JSON recursion exceeds 0/);
  assert.throws(() => fromJson(descriptors, "Holder", { node: { child: {} } }, { recursionLimit: 0 }), /JSON recursion exceeds 0/);
  assert.throws(() => parseMessageJson(descriptors, "Holder", "{} trailing"), /trailing content/);
  assert.throws(() => parseMessageJson(descriptors, "Holder", '{"any":"\\q"}'), /Invalid ProtoJSON string/);
  assert.throws(() => parseMessageJson(descriptors, "Holder", '{"any": [1,]}'), /Invalid ProtoJSON value/);
});

test("covers scalar edge cases, Any validation, WKT values, and lossless JSON parsing", () => {
  const descriptors = schema(`
    syntax = "proto2";
    import "google/protobuf/any.proto";
    import "google/protobuf/struct.proto";
    import "google/protobuf/timestamp.proto";
    import "google/protobuf/duration.proto";
    enum State { READY = 1; }
    message EdgeCases {
      optional float ratio = 1;
      optional bool enabled = 2;
      optional uint64 count = 3;
      optional State state = 4 [default = READY];
      optional bytes payload = 5 [default = "abc"];
      optional google.protobuf.Any any = 6;
      optional google.protobuf.Value value = 7;
      optional string name = 8;
    }
  `);

  const scalars = fromJson(descriptors, "EdgeCases", {
    ratio: "-Infinity",
    enabled: false,
    count: "18446744073709551615",
    state: 1n,
    payload: "YQ",
  });
  assert.equal(scalars.ratio, -Infinity);
  assert.equal(scalars.enabled, false);
  assert.equal(scalars.count, (1n << 64n) - 1n);
  assert.equal(toJson(descriptors, "EdgeCases", scalars).ratio, "-Infinity");
  assert.equal(toJson(descriptors, "EdgeCases", { ratio: Infinity }).ratio, "Infinity");
  assert.equal(toJson(descriptors, "EdgeCases", { ratio: NaN }).ratio, "NaN");
  assert.equal(toJson(descriptors, "EdgeCases", { enabled: true }).enabled, true);
  assert.equal(toJson(descriptors, "EdgeCases", { count: 0n }).count, "0");
  assert.throws(() => toJson(descriptors, "EdgeCases", { state: 0 }), /Unknown enum value 0/);
  assert.equal(toJson(descriptors, "EdgeCases", { state: 1 }).state, "READY");
  assert.equal(toJson(descriptors, "EdgeCases", { payload: Uint8Array.of(97) }).payload, "YQ==");
  assert.equal(toJson(descriptors, "EdgeCases", { payload: Uint8Array.of(97, 98) }).payload, "YWI=");
  assert.equal(toJson(descriptors, "EdgeCases", { payload: Uint8Array.of(97, 98, 99) }).payload, "YWJj");
  assert.throws(() => toJson(descriptors, "EdgeCases", { state: 0 }, { enumsAsNumbers: true }), /Unknown enum value 0/);
  assert.throws(() => fromJson(descriptors, "EdgeCases", { state: 0 }), /Unknown enum value 0/);
  assert.equal(parseMessageJson(descriptors, "EdgeCases", `{"state":1}`).state, 1);
  assert.equal(fromJson(descriptors, "EdgeCases", { ratio: 1.5 }).ratio, 1.5);
  assert.equal(parseMessageJson(descriptors, "EdgeCases", `{"ratio":2.5}`).ratio, 2.5);
  assert.equal(fromJson(descriptors, "EdgeCases", { name: "User01" }).name, "User01");
  assert.throws(() => fromJson(descriptors, "EdgeCases", { count: "-1" }), /uint64 range/);
  assert.throws(() => parseMessageJson(descriptors, "EdgeCases", `{"count":1e999}`), /Expected an integer/);
  assert.throws(() => fromJson(descriptors, "EdgeCases", { ratio: "not-a-float" }), /floating-point special string/);
  assert.throws(() => fromJson(descriptors, "EdgeCases", { ratio: Infinity }), /finite JSON number/);
  assert.throws(() => toJson(descriptors, "EdgeCases", { enabled: 1 }), /booleans/);
  assert.throws(() => fromJson(descriptors, "EdgeCases", { name: 1 }), /Expected a JSON string/);
  assert.throws(() => fromJson(descriptors, "EdgeCases", { payload: 1 }), /Expected a base64 JSON string/);

  const edgeDescriptor = descriptors.messages.get("EdgeCases");
  const stateField = edgeDescriptor.fields.find((field) => field.name === "state");
  stateField.presence = "implicit";
  stateField.defaultValue = { identifier: "READY" };
  edgeDescriptor.fields.find((field) => field.name === "payload").presence = "implicit";
  const defaults = toJson(descriptors, "EdgeCases", { state: 1, payload: Uint8Array.of(97, 98, 99) });
  assert.deepEqual(Object.keys(defaults), []);
  assert.equal(toJson(descriptors, "EdgeCases", { state: 1 }, { emitDefaultValues: true }).state, "READY");
  assert.deepEqual(toJson(descriptors, "google.protobuf.Any", { typeUrl: "", value: new Uint8Array() }), {});
  assert.throws(() => toJson(descriptors, "google.protobuf.Any", { typeUrl: "", value: Uint8Array.of(1) }), /requires a typeUrl/);

  assert.equal(fromJson(descriptors, "google.protobuf.Value", 2.5).kind.value, 2.5);
  assert.equal(fromJson(descriptors, "google.protobuf.Value", { x: 1 }).kind.case, "structValue");
  assert.equal(fromJson(descriptors, "google.protobuf.Value", [])["kind"].case, "listValue");
  assert.equal(fromJson(descriptors, "google.protobuf.Value", "text").kind.value, "text");
  assert.equal(fromJson(descriptors, "google.protobuf.Value", false).kind.value, false);
  assert.throws(() => fromJson(descriptors, "google.protobuf.Value", 1n), /numbers must be JSON numbers/);
  assert.throws(() => fromJson(descriptors, "google.protobuf.Value", Symbol("unsupported")), /cannot represent this JSON value/);
  assert.throws(() => toJson(descriptors, "google.protobuf.Value", { kind: { case: "numberValue", value: Infinity } }), /non-finite JSON numbers/);
  assert.throws(() => toJson(descriptors, "google.protobuf.Timestamp", { seconds: 253_402_300_800n, nanos: 0 }), /outside their valid range/);
  assert.throws(() => toJson(descriptors, "google.protobuf.Duration", { seconds: 315_576_000_001n, nanos: 0 }), /outside their valid range/);

  assert.equal(fromJson(descriptors, "google.protobuf.Duration", "1.25s").nanos, 250_000_000);
  assert.equal(parseMessageJson(descriptors, "EdgeCases", `{"count":1.00}`).count, 1n);
  assert.equal(parseMessageJson(descriptors, "google.protobuf.Value", `[]`).kind.case, "listValue");
  assert.equal(parseMessageJson(descriptors, "google.protobuf.Value", `false`).kind.value, false);
  assert.throws(() => parseMessageJson(descriptors, "EdgeCases", `{"ratio":"unterminated}`), /unterminated string/);
  assert.throws(() => parseMessageJson(descriptors, "EdgeCases", `@`), /Invalid ProtoJSON value/);
  assert.throws(() => parseMessageJson(descriptors, "EdgeCases", `{"count":1e-1001}`), /exponent is too small/);

  const oneofSchema = schema(`syntax = "proto3"; message Choice { oneof selected_choice { string label = 1; } }`);
  oneofSchema.messages.get("Choice").fields[0].oneofPropertyName = undefined;
  assert.deepEqual(fromJson(oneofSchema, "Choice", { label: "chosen" }).selectedChoice, { case: "label", value: "chosen" });
  assert.equal(toJson(oneofSchema, "Choice", { selectedChoice: { case: "label", value: "chosen" } }).label, "chosen");
});
