import assert from "node:assert/strict";
import test from "node:test";
import {
  compileProtoFiles, createMessage, decodeMessage, encodeMessage, fromJson, parseMessageJson, parseProto,
  stringifyMessage, toJson, WireFormatError,
} from "../dist/index.js";

function schema(source) {
  return compileProtoFiles([parseProto(source, "json-interop.proto")]);
}

function throughWire(descriptors, type, value) {
  return decodeMessage(descriptors, type, encodeMessage(descriptors, type, value));
}

function invoiceSchema(version) {
  const legacy = version === "proto2";
  const edition = version === "2023";
  const optional = edition ? "" : "optional";
  return schema(`
    ${edition ? "edition" : "syntax"} = "${version}";
    package shop;
    enum State {
      ${edition ? "option features.enum_type = CLOSED;" : ""}
      option allow_alias = true;
      NEW = 0; PAID = 1; BILLED = 1; REFUND = -1;
    }
    message Invoice {
      ${optional} State status = 1;
      repeated State history = 2;
      map<string, State> labels = 3;
      oneof flag { State choice = 4; string note = 5; }
      ${optional} int64 id = 6;
      ${legacy ? "extensions 100 to 200;" : ""}
    }
    ${legacy ? "extend Invoice { optional State extra = 100; repeated State events = 101; }" : ""}
  `);
}

const type = "shop.Invoice";
const modern = invoiceSchema("proto3");
const legacy = invoiceSchema("proto2");
const edition = invoiceSchema("2023");

test("reads quoted enum integers and keeps aliases, open numbers and extensions across the wire", () => {
  for (const descriptors of [modern, legacy, edition]) {
    const input = { status: "01", history: ["-1", "BILLED", "0"], labels: { a: "+1" }, choice: "-0" };
    const expected = { status: "PAID", history: ["REFUND", "PAID", "NEW"], labels: { a: "PAID" }, choice: "NEW" };
    if (descriptors === legacy) {
      input["[shop.extra]"] = "-1";
      input["[shop.events]"] = ["0", "1"];
      expected["[shop.extra]"] = "REFUND";
      expected["[shop.events]"] = ["NEW", "PAID"];
    }
    for (const rejectDuplicateFields of [false, true]) {
      const value = parseMessageJson(descriptors, type, JSON.stringify(input), { rejectDuplicateFields });
      assert.deepEqual(toJson(descriptors, type, throughWire(descriptors, type, value)), expected);
    }
  }
  const input = { status: "99", history: ["-2147483648", "2147483647"], labels: { x: "42" }, choice: "-2" };
  const value = fromJson(modern, type, input, { ignoreUnknownFields: true });
  assert.deepEqual(toJson(modern, type, throughWire(modern, type, value)), {
    status: 99, history: [-2147483648, 2147483647], labels: { x: 42 }, choice: -2,
  });
  for (const status of ["2147483648", "-2147483649", 2147483648n, 1.5, "1.5", "0x1", ""]) {
    assert.throws(() => fromJson(modern, type, { status }), WireFormatError);
  }
});

test("prefers declared JSON names that look like enum numbers", () => {
  const descriptors = schema(`
    edition = "2026";
    import option "google/protobuf/json_enumvalue_options.proto";
    enum State { STATE_NEW = 0; STATE_PAID = 1 [(pb.enumvalue.json).string = "2"]; STATE_REFUND = 2; }
    message Order { State status = 1; }
  `);
  assert.equal(fromJson(descriptors, "Order", { status: "2" }).status, 1);
  assert.equal(fromJson(descriptors, "Order", { status: 2 }).status, 2);
});

test("rejects undeclared numbers in closed enums before a wire round trip can lose them", () => {
  for (const descriptors of [legacy, edition]) {
    for (const input of [{ status: 99 }, { status: "-2" }, { history: [0, 99] }, { labels: { a: 99 } }, { choice: 99 }]) {
      for (const rejectDuplicateFields of [false, true]) {
        const opts = { ignoreUnknownFields: true, rejectDuplicateFields };
        assert.throws(() => parseMessageJson(descriptors, type, JSON.stringify(input), opts), /Unknown enum value/);
      }
    }
    const unknown = Uint8Array.of(8, 99);
    const decoded = decodeMessage(descriptors, type, unknown);
    assert.deepEqual(toJson(descriptors, type, decoded), {});
    assert.deepEqual(encodeMessage(descriptors, type, decoded), unknown);
    assert.throws(() => fromJson(descriptors, type, { status: 99n }), /Unknown enum value/);
    for (const enumsAsNumbers of [false, true]) {
      assert.throws(() => toJson(descriptors, type, { status: 99 }, { enumsAsNumbers }), /Unknown enum value/);
    }
  }
  assert.throws(() => fromJson(legacy, type, { "[shop.events]": ["99"] }), /Unknown enum value/);
});

test("ignoring an unknown enum name keeps the previous value with either JSON parser", () => {
  const fields = `"status":"PAID","status":"FUTURE","labels":{"a":"REFUND","a":"FUTURE"},
    "choice":"PAID","choice":"FUTURE","[shop.extra]":"PAID","[shop.extra]":"FUTURE"`;
  for (const id of ["1", "999999999999999999"]) {
    const text = `{${fields},"id":${id}}`;
    const value = parseMessageJson(legacy, type, text, { ignoreUnknownFields: true });
    assert.deepEqual(toJson(legacy, type, value), {
      status: "PAID", labels: { a: "REFUND" }, choice: "PAID", "[shop.extra]": "PAID", id,
    });
    assert.throws(() => parseMessageJson(legacy, type, text, {
      ignoreUnknownFields: true, rejectDuplicateFields: true,
    }), /Duplicate JSON field/);
  }
});

const boxes = schema(`
  syntax = "proto3";
  import "google/protobuf/wrappers.proto";
  enum State { NEW = 0; PAID = 1; }
  message Item {
    int32 item_count = 1;
    optional string reference = 2;
    repeated string codes = 3;
    map<int32, bool> flags = 4;
    State state = 5;
    bytes data = 6;
    uint64 amount = 7;
  }
  message Box {
    google.protobuf.BoolValue paid = 1;
    repeated google.protobuf.StringValue keys = 2;
    map<string, google.protobuf.UInt64Value> counts = 3;
    oneof choice { google.protobuf.BytesValue data = 4; string text = 5; }
    Item item = 6;
    repeated Item items = 7;
    map<string, Item> clients = 8;
  }
`);

test("present empty wrappers keep their default scalar in fields, lists, maps and oneofs", () => {
  for (const [name, expected] of Object.entries({
    Bool: false, Bytes: "", String: "", Int32: 0, UInt32: 0, Int64: "0", UInt64: "0", Double: 0, Float: 0,
  })) {
    assert.equal(toJson(boxes, `google.protobuf.${name}Value`, {}), expected);
  }
  const box = createMessage(boxes, "Box", {
    paid: {}, keys: [{}, { value: "a" }], counts: { x: {} }, choice: { case: "data", value: {} },
  });
  const json = stringifyMessage(boxes, "Box", box);
  assert.deepEqual(JSON.parse(json), { paid: false, keys: ["", "a"], counts: { x: "0" }, data: "" });
  const restored = parseMessageJson(boxes, "Box", json);
  assert.deepEqual(encodeMessage(boxes, "Box", restored), encodeMessage(boxes, "Box", box));
});

test("emitDefaultValues supplies implicit fields on partial objects while preserving explicit presence", () => {
  const empty = Object.freeze({});
  const box = { item: empty, items: [empty], clients: { x: empty } };
  const item = { item_count: 0, codes: [], flags: {}, state: 0, data: "", amount: "0" };
  const options = { emitDefaultValues: true, useProtoFieldNames: true, enumsAsNumbers: true };
  assert.deepEqual(toJson(boxes, "Box", box, options), { keys: [], counts: {}, item, items: [item], clients: { x: item } });
  assert.deepEqual(toJson(boxes, "Box", box, options), toJson(boxes, "Box", throughWire(boxes, "Box", box), options));
  assert.deepEqual(toJson(boxes, "Box", box), box);
  assert.deepEqual(toJson(boxes, "Item", { reference: "" }), { reference: "" });
  assert.deepEqual(toJson(legacy, type, {}, options), { history: [], labels: {} });
});
