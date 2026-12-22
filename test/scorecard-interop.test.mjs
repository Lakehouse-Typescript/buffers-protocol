import assert from "node:assert/strict";
import test from "node:test";
import {
  compileProtoFiles, createMessage, parseMessageJson, parseProto, stringifyMessage, toJson,
} from "../dist/index.js";

function schema(source) {
  return compileProtoFiles([parseProto(source, "interop.proto")]);
}

test("uses the lowercase proto name for multiword proto2 groups", () => {
  const descriptors = schema(`syntax = "proto2";
    message Parent { optional group FooBar = 1 { optional string source = 2; } }
  `);
  const value = createMessage(descriptors, "Parent", { foobar: { source: "sender" } });
  assert.equal(stringifyMessage(descriptors, "Parent", value), '{"foobar":{"source":"sender"}}');
  assert.equal(parseMessageJson(descriptors, "Parent", '{"foobar":{"source":"sender"}}').foobar.source, "sender");
});

test("preserves negative zero in ProtoJSON", () => {
  const descriptors = schema('syntax = "proto3"; message Values { float a = 1; double b = 2; }');
  const value = createMessage(descriptors, "Values", { a: -0, b: -0 });
  assert.ok(Object.is(toJson(descriptors, "Values", value).a, -0));
  const json = stringifyMessage(descriptors, "Values", value);
  assert.match(json, /-0/);
  const decoded = parseMessageJson(descriptors, "Values", json);
  assert.ok(Object.is(decoded.a, -0));
  assert.ok(Object.is(decoded.b, -0));
});
