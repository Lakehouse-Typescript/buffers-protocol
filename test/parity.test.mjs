import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  compileProtoFiles, createMessage, decodeMessage, defaultRegistry, encodeMessage, fromJson,
  generateTypeScript, parseMessageJson, parseMessageText, parseProto, registerCompactFile, stringifyMessage,
  stringifyMessageText, toJson, unknownFieldsSymbol, wellKnownProtoSources,
} from "../dist/index.js";
import { fileDescriptorToProto } from "../dist/plugin/index.js";
import { compactFile, defineFile } from "../dist/runtime/define-file.js";

const descriptorBase64 = [
  "CgxzY29wZXMucHJvdG8SAWEiFQoBYhIQCgN0b3AYASABKAVSA3RvcCLsAQoFT3V0ZXISGgoFZmllbGQYASABKAsyBC5hLmJSBWZpZWxkEi8KB2",
  "VudHJpZXMYAiADKAsyFS5hLk91dGVyLkVudHJpZXNFbnRyeVIHZW50cmllcxIdCgpzbmFrZV9jYXNlGAMgASgFUglzbmFrZUNhc2USFQoGY3Vz",
  "dG9tGAQgASgFUgVvdGhlchoeCgFhGhkKAWISFAoFd3JvbmcYASABKAlSBXdyb25nGkAKDEVudHJpZXNFbnRyeRIQCgNrZXkYASABKAlSA2tleR",
  "IaCgV2YWx1ZRgCIAEoCzIELmEuYlIFdmFsdWU6AjgB",
].join("");

const compile = (source, name = "parity.proto") => compileProtoFiles([parseProto(source, name)]);
const hex = (bytes) => Buffer.from(bytes).toString("hex");
const bytes = (text) => Uint8Array.from(Buffer.from(text.replaceAll(" ", ""), "hex"));

test("keeps a field with another wire type as an unknown field", () => {
  const schema = compile(`
    syntax = "proto3";
    message Child { int32 id = 1; }
    message Record {
      int32 number = 1; string text = 2; Child child = 3; repeated string names = 4;
      oneof pick { double ratio = 5; } map<string, int32> counts = 6;
    }
  `);
  for (const [field, input] of [
    ["number", "0a 01 61"], ["text", "10 05"], ["child", "18 05"], ["names", "20 05"], ["pick", "28 05"], ["counts", "30 05"],
  ]) {
    const value = decodeMessage(schema, "Record", bytes(input));
    assert.deepEqual(value[field], decodeMessage(schema, "Record", new Uint8Array())[field], field);
    assert.deepEqual(value[unknownFieldsSymbol], [bytes(input)], field);
    assert.equal(hex(encodeMessage(schema, "Record", value)), input.replaceAll(" ", ""), field);
  }
  // Like protoc's runtimes, a mistyped key or value inside a map entry is dropped.
  const entry = decodeMessage(schema, "Record", bytes("32 04 08 01 10 07"));
  assert.deepEqual({ ...entry.counts }, { "": 7 });
});

test("writes both fields of a map entry and sorts string keys by UTF-8 bytes", () => {
  const schema = compile(`syntax = "proto3"; message Record { map<string, int32> counts = 1; }`);
  assert.equal(hex(encodeMessage(schema, "Record", { counts: { "": 0 } })), "0a040a001000");
  const counts = { "\u{1f600}": 1, "\uffee": 2, "é": 3, z: 4 };
  const written = encodeMessage(schema, "Record", { counts }, { deterministic: true });
  // UTF-16 order would put the emoji before U+FFEE.
  assert.deepEqual(Object.keys(decodeMessage(schema, "Record", written).counts), ["z", "é", "\uffee", "\u{1f600}"]);
});

test("reads unquoted 64-bit JSON integers exactly", () => {
  const schema = compile(`syntax = "proto3"; message Record { int64 count = 1; uint64 wide = 2; repeated sint64 list = 3; }`);
  const read = (json) => parseMessageJson(schema, "Record", json);
  assert.equal(read(`{"count":9007199254740993}`).count, 9007199254740993n);
  assert.equal(read(`{"count":-9223372036854775808}`).count, -(2n ** 63n));
  assert.equal(read(`{"wide":18446744073709551615}`).wide, 2n ** 64n - 1n);
  assert.deepEqual(read(`{"list":[1,9007199254740993, 1e3,1.50e1]}`).list, [1n, 9007199254740993n, 1000n, 15n]);
  for (const json of [
    `{"count":9223372036854775808}`, `{"wide":18446744073709551616}`, `{"wide":-1}`, `{"count":0.5}`,
    `{"count":123456789012345e5}`, `{"count":1.0000000000000000001}`, `{"count":0.99999999999999999999}`, `{"count":1e-400}`, `{"count":1e400}`,
  ]) assert.throws(() => read(json), Error, json);
});

test("reads JSON integers with a positive exponent exactly", () => {
  const schema = compile(`syntax = "proto3"; message Record { int64 count = 1; uint64 wide = 2; }`);
  const read = (json) => parseMessageJson(schema, "Record", json);
  assert.equal(read(`{"count":123456789012345e4}`).count, 1234567890123450000n);
  assert.equal(read(`{"wide":1234567891.23e9}`).wide, 1234567891230000000n);
  let seed = 7;
  const random = (limit) => (seed = seed * 48271 % 0x7fffffff) % limit;
  for (let index = 0; index < 5000; index++) {
    const exponent = 1 + random(16);
    const digits = String(1 + random(9)) + Array.from({ length: random(19 - exponent) }, () => random(10)).join("");
    const point = random(Math.min(digits.length, exponent + 1));
    const mantissa = point === 0 ? digits : `${digits.slice(0, -point)}.${digits.slice(-point)}`;
    const expected = BigInt(digits) * 10n ** BigInt(exponent - point);
    assert.equal(read(`{"wide":${mantissa}e${exponent}}`).wide, expected, `${mantissa}e${exponent}`);
  }
});

test("uses the last JSON value of a field, a oneof, and a map key", () => {
  const schema = compile(`
    syntax = "proto3";
    message Record { oneof pick { int32 a = 1; int32 b = 2; } int32 foo_bar = 3; map<int32, int32> counts = 4; Record child = 5; }
  `);
  const read = (json) => parseMessageJson(schema, "Record", json);
  for (const [json, expected] of [
    [`{"a":1,"b":2,"a":3}`, { case: "a", value: 3 }], [`{"a":1,"b":2}`, { case: "b", value: 2 }],
    [`{"a":5,"b":1,"b":null}`, undefined], [`{"b":null,"a":5,"b":1,"b":null}`, undefined], [`{"a":1,"b":2,"a":null}`, { case: "b", value: 2 }],
  ]) {
    assert.deepEqual(read(json).pick, expected, json);
    assert.deepEqual(read(`{"child":${json}}`).child.pick, expected, json);
  }
  for (const [json, expected] of [
    [`{"fooBar":1,"foo_bar":2,"fooBar":3}`, 3], [`{"foo_bar":1,"fooBar":2,"foo_bar":3}`, 3], [`{"fooBar":1,"foo_bar":2,"fooBar":null}`, 0],
  ]) assert.equal(read(json).fooBar, expected, json);
  assert.deepEqual({ ...read(`{"counts":{"01":1,"1":2}}`).counts }, { 1: 2 });
  assert.deepEqual({ ...read(`{"counts":{"1":1,"01":2}}`).counts }, { 1: 2 });
  assert.deepEqual({ ...read(`{"counts":{"1":1,"01":2,"1":3}}`).counts }, { 1: 3 });
});

test("reports duplicate keys, bad surrogates, and syntax errors whichever JSON parser runs", () => {
  const schema = compile(`syntax = "proto3"; message Record { string text = 1; int32 id = 2; }`);
  assert.equal(parseMessageJson(schema, "Record", String.raw`{"text":"\ud83d\ude00"}`).text, "😀");
  for (const json of [
    String.raw`{"text":"\ud83d"}`, `{"text":"\ud83d"}`, `{"id":1,"id":2}`, `{"id":1,}`, `{"id":01}`, `{"id":1} x`, `{'id':1}`, "",
  ]) assert.throws(() => parseMessageJson(schema, "Record", json, { rejectDuplicateFields: true }), Error, json);
});

test("reads similar map keys with escapes", () => {
  const schema = compile(`syntax = "proto3"; message Record { map<string, int32> counts = 1; string text = 2; }`);
  const ends = ["\\", '"', "/", "n", "\n", "\t", "\u0001", "é"];
  for (const first of ends) {
    for (const second of ends) {
      if (first === second) continue;
      // After a key that ends in a backslash, JSON.parse of Node.js 24 returns wrong keys.
      const expected = [[`a${first}`, 1], [`a${second}`, 2]];
      const json = `{"counts":{${expected.map(([key, value]) => `${JSON.stringify(key)} : ${value}`).join(",")}}}`;
      assert.deepEqual(Object.entries(parseMessageJson(schema, "Record", json).counts), expected, json);
    }
  }
  assert.equal(parseMessageJson(schema, "Record", String.raw`{"text":"a\"b\\"}`).text, 'a"b\\');
  assert.throws(() => parseMessageJson(schema, "Record", String.raw`{"text":"a\"`), /ProtoJSON|JSON/);
});

test("reads null elements of repeated Value and NullValue fields", () => {
  const schema = compile(`
    syntax = "proto3";
    import "google/protobuf/struct.proto";
    message Record {
      repeated google.protobuf.Value values = 1; repeated google.protobuf.NullValue nulls = 2; repeated int32 ids = 3;
    }
  `);
  const value = fromJson(schema, "Record", { values: [null, 1], nulls: [null, "NULL_VALUE"] });
  assert.equal(value.values[0].kind.case, "nullValue");
  assert.deepEqual(value.nulls, [0, 0]);
  assert.deepEqual(toJson(schema, "Record", value), { values: [null, 1], nulls: [null, null] });
  assert.throws(() => fromJson(schema, "Record", { ids: [null] }));
});

test("writes ProtoJSON into plain objects and keeps a __proto__ key", () => {
  const schema = compile(`syntax = "proto3"; message Record { map<string, int32> counts = 1; }`);
  const value = parseMessageJson(schema, "Record", `{"counts":{"__proto__":1,"a":2}}`);
  const json = toJson(schema, "Record", value);
  assert.equal(Object.getPrototypeOf(json), Object.prototype);
  assert.equal(Object.getPrototypeOf(json.counts), Object.prototype);
  assert.deepEqual(Object.entries(json.counts), [["__proto__", 1], ["a", 2]]);
  assert.equal(stringifyMessage(schema, "Record", value), `{"counts":{"__proto__":1,"a":2}}`);
});

test("prints a float with the fewest digits that keep its value", () => {
  const schema = compile(`syntax = "proto3"; message Record { float ratio = 1; double wide = 2; repeated float list = 3; }`);
  const list = [0.1, 1e-45, 16777216, 1.1754943508222875e-38, 3.4028234663852886e38, -0].map(Math.fround);
  const value = createMessage(schema, "Record", { ratio: Math.fround(0.1), wide: Math.fround(0.1), list });
  assert.equal(stringifyMessage(schema, "Record", value),
    `{"ratio":0.1,"wide":0.10000000149011612,"list":[0.1,1.4013e-45,16777216,1.1754944e-38,3.4028234663852886e+38,-0.0]}`);
  assert.match(stringifyMessageText(schema, "Record", value), /^ratio: 0\.1\n/);
  assert.deepEqual(parseMessageJson(schema, "Record", stringifyMessage(schema, "Record", value)).list, list);
  assert.deepEqual(parseMessageText(schema, "Record", stringifyMessageText(schema, "Record", value)).list, list);
  // A JSON number for a float field is rounded to a float, as it is on the wire.
  assert.equal(fromJson(schema, "Record", { ratio: 0.1 }).ratio, Math.fround(0.1));
});

test("rebuilds every bundled descriptor from its compact form", () => {
  // Generated files leave out source positions, and what only protoc needs of an extension range.
  const omitted = new Set(["span", "valueSpans", "oneofSpans", "declarations", "verification"]);
  const comparable = (value) => {
    if (value instanceof Map) return [...value].map(([key, item]) => [key, comparable(item)]);
    if (Array.isArray(value)) return value.map(comparable);
    if (value === null || typeof value !== "object" || value instanceof Uint8Array) return value;
    return Object.fromEntries(Object.entries(value).filter(([key]) => !omitted.has(key)).map(([key, item]) => [key, comparable(item)]));
  };
  const schema = compileProtoFiles([...wellKnownProtoSources].map(([name, source]) => parseProto(source, name)));
  for (const file of schema.files.values()) {
    assert.deepEqual(comparable(defineFile(compactFile(file))), comparable(file), file.name);
  }
});

test("rebuilds custom JSON names of enum values that share a number", () => {
  const name = (text) => `[(pb.enumvalue.json).string = "${text}"]`;
  for (const values of [
    `Z = 0; A = 1 ${name("x")}; B = 1 ${name("x")}; C = 2; D = 3;`,
    `Z = 0; A = 1 ${name("x")}; B = 1; C = 1 ${name("y")}; D = 3;`,
    `Z = 0 ${name("zero")}; A = 1 ${name("B")}; B = 1 ${name("A")}; C = 2; D = 3;`,
  ]) {
    const schema = compile(`
      edition = "2026"; import option "google/protobuf/json_enumvalue_options.proto";
      enum State { option allow_alias = true; ${values.replace(/\b([ZABCD]) =/g, "STATE_$1 =")} }
    `);
    const expected = schema.enums.get("State");
    const file = [...schema.files.values()].find((item) => item.enums.has("State"));
    const rebuilt = defineFile(compactFile(file)).enums.get("State");
    assert.deepEqual(rebuilt.jsonNameByNumber, expected.jsonNameByNumber, values);
    assert.deepEqual(rebuilt.numberByJsonName, expected.numberByJsonName, values);
  }
});

test("keeps the registered descriptors when an equal generated file is loaded again", () => {
  const compact = (type) => ({ name: "again.proto", syntax: "proto3", messages: [{ fullName: "again.Record", fields: [{ name: "id", number: 1, type }] }] });
  registerCompactFile(compact("int32"));
  const first = defaultRegistry.messages.get("again.Record");
  registerCompactFile(compact("int32"));
  assert.equal(defaultRegistry.messages.get("again.Record"), first);
  registerCompactFile(compact("string"));
  assert.equal(defaultRegistry.messages.get("again.Record").fields[0].type, "string");
});

test("generated files read and write messages of other files", async (t) => {
  const directory = await mkdtemp(join(process.cwd(), ".parity-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const schema = compileProtoFiles([
    parseProto(`syntax = "proto3"; package parity; message Child { int32 id = 1; Child next = 2; }`, "child.proto"),
    parseProto(`
      syntax = "proto3"; package parity; import "child.proto";
      message Parent { Child child = 1; repeated Child list = 2; map<string, Child> named = 3; oneof pick { Child one = 4; } }
    `, "parent.proto"),
  ]);
  const runtime = fileURLToPath(new URL("../dist/runtime/index.js", import.meta.url));
  for (const file of generateTypeScript(schema, { runtimeModule: runtime, schemaModule: runtime })) {
    await writeFile(join(directory, file.name.replace(/\.ts$/, ".js")), ts.transpileModule(file.content, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText.replaceAll("child_pb.ts", "child_pb.js"));
  }
  const { Parent } = await import(join(directory, "parent_pb.js"));
  const child = { id: 1, next: { id: 2 } };
  const input = { child, list: [child, {}], named: { a: child }, pick: { case: "one", value: child } };
  const written = Parent.encode(Parent.create(input));
  assert.equal(hex(written), hex(encodeMessage(schema, "parity.Parent", input)));
  assert.deepEqual(Parent.decode(written), decodeMessage(schema, "parity.Parent", written));
  // Unknown fields of a child in another file survive a round trip.
  const unknown = bytes("0a 05 08 01 98 06 07");
  assert.equal(hex(Parent.encode(Parent.decode(unknown))), hex(unknown));
  assert.throws(() => Parent.encode({ list: [null] }), /must be an object/);
  assert.throws(() => Parent.encode({ named: { a: null } }), /must be an object/);
});

test("resolves full type names from protoc without searching nested scopes", () => {
  const source = parseProto(`
    syntax = "proto2";
    package a;
    message b { optional int32 top = 1; }
    message Outer {
      message a { message b { optional string wrong = 1; } }
      optional .a.b field = 1;
      map<string, .a.b> entries = 2;
      optional int32 snake_case = 3;
      optional int32 custom = 4 [json_name = "other"];
    }
  `, "scopes.proto");
  assert.deepEqual(compileProtoFiles([source]).messages.get("a.Outer").fields.slice(0, 2).map((field) => field.type.message), ["a.b", "a.b"]);

  // FileDescriptorProto of the same schema, as protoc 37.1 writes it.
  const descriptor = Buffer.from(descriptorBase64, "base64");
  const compiled = compileProtoFiles([fileDescriptorToProto({ name: "scopes.proto", bytes: descriptor })]);
  const fields = compiled.messages.get("a.Outer").fields;
  assert.deepEqual(fields.slice(0, 2).map((field) => field.type.message), ["a.b", "a.b"]);
  assert.deepEqual(fields.map((field) => field.jsonName), ["field", "entries", "snakeCase", "other"]);
  assert.deepEqual(fields.map((field) => field.options.map((option) => option.value)), [[], [], [], ["other"]]);
});

test("loads with require()", { skip: !process.features.require_module && "This Node.js version cannot require ES modules." }, () => {
  const script = `for (const path of ["", "/compiler", "/runtime", "/codegen", "/plugin", "/errors"]) {
    if (Object.keys(require("buffers-protocol" + path)).length === 0) throw new Error(path);
  }`;
  execFileSync(process.execPath, ["--no-warnings", "--input-type=commonjs", "-e", script], { cwd: fileURLToPath(new URL("..", import.meta.url)) });
});
