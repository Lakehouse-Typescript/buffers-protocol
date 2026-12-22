import assert from "node:assert/strict";
import test from "node:test";
import { compileProtoFiles, fromJson, parseMessageJson, parseProto, toJson } from "../dist/index.js";

const schema = compileProtoFiles([parseProto(`
  syntax = "proto3";
  import "google/protobuf/any.proto";
  import "google/protobuf/field_mask.proto";
  import "google/protobuf/struct.proto";
  enum State { UNKNOWN = 0; READY = 1; }
  message Sample {
    float single = 1;
    double wide = 2;
    string text = 3;
    bytes data = 4;
    optional State state = 5;
    repeated State states = 6;
    map<string, State> by_name = 7;
    oneof selection { State selected = 8; string name = 9; }
  }
`, "conformance.proto")]);

test("parses quoted floating-point numbers and rejects values outside the field range", () => {
  const value = parseMessageJson(schema, "Sample", '{"single":"1.25e2","wide":"-2.22507e-308"}');
  assert.equal(value.single, 125);
  assert.equal(value.wide, -2.22507e-308);
  assert.equal(fromJson(schema, "Sample", { single: "NaN" }).single.toString(), "NaN");
  assert.equal(fromJson(schema, "Sample", { wide: "-Infinity" }).wide, -Infinity);
  for (const single of [3.502823e38, -3.502823e38, "3.502823e38", "1e999", "", "12abc", "0x10"]) {
    assert.throws(() => fromJson(schema, "Sample", { single }));
  }
  assert.throws(() => parseMessageJson(schema, "Sample", '{"wide":1e999}'));
});

test("validates Unicode in JSON strings and map keys", () => {
  assert.equal(parseMessageJson(schema, "Sample", String.raw`{"text":"\ud83d\ude00"}`).text, "😀");
  for (const text of ["\ud800", "\udc00", "\ude01\ud83d"]) {
    assert.throws(() => fromJson(schema, "Sample", { text }), /unpaired UTF-16 surrogate/);
    assert.throws(() => fromJson(schema, "Sample", { byName: { [text]: "READY" } }), /unpaired UTF-16 surrogate/);
    assert.throws(() => fromJson(schema, "google.protobuf.Value", text), /unpaired UTF-16 surrogate/);
    assert.throws(() => toJson(schema, "Sample", { text }), /unpaired UTF-16 surrogate/);
  }
  assert.throws(() => parseMessageJson(schema, "Sample", String.raw`{"text":"\ud800"}`), /unpaired UTF-16 surrogate/);
  assert.throws(() => parseMessageJson(schema, "Sample", String.raw`{"\udc00":1}`), /unpaired UTF-16 surrogate/);
});

test("accepts standard and URL-safe base64 with optional padding", () => {
  for (const data of ["-__w", "+//w", "-__w="]) {
    if (data.endsWith("=")) assert.throws(() => fromJson(schema, "Sample", { data }));
    else assert.deepEqual(fromJson(schema, "Sample", { data }).data, Uint8Array.of(0xfb, 0xff, 0xf0));
  }
  assert.deepEqual(fromJson(schema, "Sample", { data: "-_" }).data, Uint8Array.of(0xfb));
  assert.deepEqual(fromJson(schema, "Sample", { data: "/x==" }).data, Uint8Array.of(0xff));
  for (const data of ["A", "A=", "AA=", "A===", "AA=A", "!", "+_8"]) {
    assert.throws(() => fromJson(schema, "Sample", { data }));
  }
});

test("ignores unknown enum names in singular, repeated, map and oneof fields when requested", () => {
  const input = { state: "MISSING", states: ["READY", "MISSING", "UNKNOWN"], byName: { a: "READY", b: "MISSING" }, selected: "MISSING" };
  assert.throws(() => fromJson(schema, "Sample", input), /Unknown enum value/);
  const value = fromJson(schema, "Sample", input, { ignoreUnknownFields: true });
  assert.equal(value.state, undefined);
  assert.deepEqual(value.states, [1, 0]);
  assert.deepEqual(Object.entries(value.byName), [["a", 1]]);
  assert.equal(value.selection, undefined);
  assert.throws(() => fromJson(schema, "Sample", { state: false }, { ignoreUnknownFields: true }));
  assert.deepEqual(fromJson(schema, "Sample", { selected: "MISSING", name: "ok" }, { ignoreUnknownFields: true }).selection, { case: "name", value: "ok" });
});

test("round-trips representable field masks and empty Any values", () => {
  const mask = fromJson(schema, "google.protobuf.FieldMask", "fooBar,child.item2");
  assert.deepEqual(mask.paths, ["foo_bar", "child.item2"]);
  assert.equal(toJson(schema, "google.protobuf.FieldMask", mask), "fooBar,child.item2");
  for (const path of ["fooBar", "foo_3_bar", "foo__bar", "foo_", "foo_.bar"]) {
    assert.throws(() => toJson(schema, "google.protobuf.FieldMask", { paths: [path] }), /cannot be represented/);
  }
  for (const json of ["foo_bar", "foo-bar", "foo/Bar", "fooé"]) {
    assert.throws(() => fromJson(schema, "google.protobuf.FieldMask", json), /Invalid ProtoJSON FieldMask/);
  }
  const empty = fromJson(schema, "google.protobuf.Any", {});
  assert.equal(empty.typeUrl, "");
  assert.deepEqual(toJson(schema, "google.protobuf.Any", empty), {});
  assert.throws(() => fromJson(schema, "google.protobuf.Any", { unexpected: true }), /requires a string @type/);
});
