import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { compileProtoFiles, generateTypeScript, generateTypeScriptFile, parseProto } from "../dist/index.js";

test("shares generated field descriptors across their indexes", async () => {
  const schema = compileProtoFiles([parseProto(`syntax = "proto3";
    message Sample { string title = 1; oneof choice { int32 count = 2; string name = 3; } }
  `, "descriptor.proto")]);
  const directory = await mkdtemp(join(process.cwd(), ".generated-descriptor-"));
  try {
    for (const fastBinary of [true, false]) {
      const { content } = generateTypeScript(schema, {
        runtimeModule: fileURLToPath(new URL("../dist/runtime/index.js", import.meta.url)),
        schemaModule: fileURLToPath(new URL("../dist/index.js", import.meta.url)),
        fastBinary,
      })[0];
      const javascript = ts.transpileModule(content, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText;
      const path = join(directory, `descriptor-${fastBinary}.js`);
      await writeFile(path, javascript);
      const generated = await import(pathToFileURL(path).href);
      const message = generated.protobufFileDescriptor.messages.get("Sample");
      for (const field of message.fields) {
        assert.equal(message.fieldsByName.get(field.name), field);
        assert.equal(message.fieldsByPropertyName.get(field.propertyName), field);
        assert.equal(message.fieldsByNumber.get(field.number), field);
      }
      assert.equal(message.oneofs.get("choice")[0], message.fields[1]);
      assert.equal(message.oneofs.get("choice")[1], message.fields[2]);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("emits locale-independent source ordering", () => {
  const schema = compileProtoFiles([
    parseProto(`syntax = "proto3"; package alpha; message First { string value = 1; }`, "A.proto"),
    parseProto(`syntax = "proto3"; package zeta; message Last { string value = 1; }`, "z.proto"),
    parseProto(`syntax = "proto3"; package api; import "z.proto"; import "A.proto"; message Root { alpha.First first = 1; zeta.Last last = 2; }`, "root.proto"),
  ]);
  const expected = generateTypeScript(schema);
  const localeCompare = String.prototype.localeCompare;
  try {
    String.prototype.localeCompare = () => { throw new Error("locale-sensitive ordering is not reproducible"); };
    assert.deepEqual(generateTypeScript(schema), expected);
  } finally {
    String.prototype.localeCompare = localeCompare;
  }
});

test("validates generated suffixes and relative output paths", () => {
  const schema = compileProtoFiles([
    parseProto(`syntax = "proto3"; message Safe {}`, "safe.proto"),
  ]);
  assert.throws(() => generateTypeScript(schema, { outputSuffix: "../_pb.ts" }), /output suffix/i);

  const escapingSchema = compileProtoFiles([
    parseProto(`syntax = "proto3"; message Unsafe {}`, "../escape.proto"),
  ]);
  assert.throws(() => generateTypeScript(escapingSchema), /Generated file name .* cannot contain .*\.\./);
});

test("generates one requested file and reports missing files", () => {
  const schema = compileProtoFiles([parseProto('syntax = "proto3"; message Sample {}', "sample.proto")]);
  const generated = generateTypeScriptFile(schema, "./sample.proto");
  assert.equal(generated.name, "sample_pb.ts");
  assert.match(generated.content, /interface Sample/);
  assert.throws(() => generateTypeScriptFile(schema, "missing.proto"), /not present in the compiled schema/);
});

test("validates raw option wire data while projecting runtime descriptors", () => {
  const schema = compileProtoFiles([parseProto('syntax = "proto3"; message Sample {}', "wire-options.proto")]);
  const file = schema.files.get("wire-options.proto");
  const malformedOptions = [
    Uint8Array.of(0x0e),
    Uint8Array.of(0x08, 0x80),
    Uint8Array.of(0x09, 1, 2),
    Uint8Array.of(0x0a, 0x05, 1),
    Uint8Array.of(0x0b),
    Uint8Array.of(0x0b, 0x14),
    Uint8Array.from([0x08, ...Array(9).fill(0x80), 0x02]),
  ];
  for (const rawOptionsBytes of malformedOptions) {
    file.options.push({ name: "$protobuf_options_wire", value: "", span: file.span, rawOptionsBytes });
    assert.throws(() => generateTypeScript(schema, { files: [file.name] }), /Option message|Option group/);
    file.options.pop();
  }

  const validWire = Uint8Array.of(
    0x08, 1,
    0x11, 1, 2, 3, 4, 5, 6, 7, 8,
    0x1a, 2, 9, 10,
    0x25, 11, 12, 13, 14,
    0x2b, 0x30, 1, 0x2c,
  );
  file.options.push({ name: "$protobuf_options_wire", value: "", span: file.span, rawOptionsBytes: validWire });
  assert.match(generateTypeScript(schema, { files: [file.name] })[0].content, /\$protobuf_options_wire/);

  const validTenByteVarint = Uint8Array.from([0x08, ...Array(9).fill(0x80), 0x01]);
  const mixedGroup = Uint8Array.from([
    0x2b, 0x30, 1,
    0x39, 1, 2, 3, 4, 5, 6, 7, 8,
    0x42, 2, 9, 10,
    0x4b, 0x55, 1, 2, 3, 4, 0x4c,
    0x2c,
  ]);
  for (const rawOptionsBytes of [validTenByteVarint, mixedGroup]) {
    file.options.push({ name: "$protobuf_options_wire", value: "", span: file.span, rawOptionsBytes });
    assert.match(generateTypeScript(schema, { files: [file.name] })[0].content, /\$protobuf_options_wire/);
    file.options.pop();
  }

  const tooDeepGroup = Uint8Array.from([...Array(102).fill(0x0b), ...Array(102).fill(0x0c)]);
  file.options.push({ name: "$protobuf_options_wire", value: "", span: file.span, rawOptionsBytes: tooDeepGroup });
  assert.throws(() => generateTypeScript(schema, { files: [file.name] }), /Option group nesting exceeds 100/);
  file.options.pop();
});

test("computes sibling module paths and rejects unsupported descriptor literals", () => {
  const schema = compileProtoFiles([
    parseProto(`syntax = "proto3"; package shared; message Child {}`, "shared/nested/base.proto"),
    parseProto(`syntax = "proto3"; package api; import "shared/nested/base.proto"; message Root { shared.Child child = 1; }`, "shared/nested/root.proto"),
  ]);
  const output = generateTypeScript(schema, { files: ["shared/nested/root.proto"] })[0].content;
  assert.match(output, /from "\.\/base_pb\.js"/);

  const file = schema.files.get("shared/nested/root.proto");
  file.options.push({ name: "unsupported", value: Symbol("unsupported"), span: file.span });
  assert.throws(() => generateTypeScript(schema, { files: [file.name] }), /Cannot emit a TypeScript literal for symbol/);
});


test("omits source-retained extension declarations from runtime descriptors by default", () => {
  const source = [
    'edition = "2023";',
    "message Container {",
    "  extensions 100 to 102 [",
    "    verification = DECLARATION,",
    '    declaration = { number: 100, full_name: ".extensions.trace", type: "string" }',
    "  ];",
    "}",
  ].join("\n");
  const schema = compileProtoFiles([parseProto(source, "container.proto")]);
  const defaultOutput = generateTypeScript(schema, { files: ["container.proto"] })[0].content;
  assert.doesNotMatch(defaultOutput, /"verification": "declaration"/);
  assert.doesNotMatch(defaultOutput, /"declarations": \[/);

  const sourceOutput = generateTypeScript(schema, {
    files: ["container.proto"],
    includeSourceOptions: true,
  })[0].content;
  assert.match(sourceOutput, /"verification": "declaration"/);
  assert.match(sourceOutput, /"declarations": \[/);
});

test("generates typed modules that compile and run with dependency and WKT descriptors", async () => {
  const descriptors = compileProtoFiles([
    parseProto(`syntax = "proto3"; package shared; message Child { string label = 1; }`, "shared/common.proto"),
    parseProto(`
      syntax = "proto2";
      package api;
      enum State { ZERO = 0; ONE = 1; }
      message Legacy { optional group Header = 1 { optional string source = 2; } }
      message Defaults {
        optional int32 count = 1 [default = 7];
        optional bytes raw = 2 [default = "\\xff"];
        optional State state = 3 [default = ONE];
        oneof selection { int32 selected_count = 4; }
      }
    `, "legacy.proto"),
    parseProto(`edition = "2023"; package api; message EditionDefaults { int32 count = 1 [default = 7]; }`, "edition_defaults.proto"),
    parseProto(`
      syntax = "proto3";
      package api;
      import "shared/common.proto";
      import "google/protobuf/timestamp.proto";
      message Record {
        shared.Child child = 1;
        google.protobuf.Timestamp created_at = 2;
        oneof payload { string text = 3; bytes raw = 4; }
        string name = 5;
        repeated int32 values = 6;
        map<string, string> labels = 7;
      }
      message class { string default = 1; }
      enum type { TYPE_UNSPECIFIED = 0; }
      service Records { rpc Get (Record) returns (Record); rpc Watch (stream Record) returns (stream Record); }
    `, "api.proto"),
  ]);
  const outputs = generateTypeScript(descriptors);
  assert.deepEqual(outputs.map((file) => file.name).sort(), ["api_pb.ts", "edition_defaults_pb.ts", "legacy_pb.ts", "shared/common_pb.ts"]);
  assert.match(outputs.find((file) => file.name === "api_pb.ts").content, /RecordPayloadChoice/);
  assert.match(outputs.find((file) => file.name === "api_pb.ts").content, /AsyncIterable<Record>/);
  assert.match(outputs.find((file) => file.name === "api_pb.ts").content, /export interface \$class/);
  assert.match(outputs.find((file) => file.name === "api_pb.ts").content, /export const \$type/);

  const directory = await mkdtemp(join(process.cwd(), ".generated-codegen-"));
  try {
    const sourceFiles = [];
    for (const file of outputs) {
      const path = join(directory, file.name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, file.content);
      sourceFiles.push(path);
    }
    const usagePath = join(directory, "usage.ts");
    await writeFile(usagePath, `
      import { Record } from "./api_pb.js";
      import { Defaults, State } from "./legacy_pb.js";
      import { EditionDefaults } from "./edition_defaults_pb.js";
      const record = Record.create({});
      const name: string = record.name;
      const defaultChildLabel: string = Record.getChild(record).label;
      const values: number[] = record.values;
      const labels: { [key: string]: string } = record.labels;
      const defaults = Defaults.create({});
      const count: number = Defaults.getCount(defaults);
      const raw: Uint8Array = Defaults.getRaw(defaults);
      const state: State = Defaults.getState(defaults);
      const selectedCount: number = Defaults.getSelectedCount(defaults);
      const editionCount: number = EditionDefaults.getCount(EditionDefaults.create({}));
      void [name, defaultChildLabel, values, labels, count, raw, state, selectedCount, editionCount];
    `);
    sourceFiles.push(usagePath);
    const program = ts.createProgram(sourceFiles, {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      skipLibCheck: true,
      noEmit: true,
    });
    const diagnostics = ts.getPreEmitDiagnostics(program);
    assert.deepEqual(diagnostics.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")), []);

    for (const path of sourceFiles) {
      const source = await import("node:fs/promises").then(({ readFile }) => readFile(path, "utf8"));
      const javascript = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText;
      await writeFile(path.replace(/\.ts$/, ".js"), javascript);
    }
    const generated = await import(pathToFileURL(join(directory, "api_pb.js")).href);
    const legacy = await import(pathToFileURL(join(directory, "legacy_pb.js")).href);
    const edition = await import(pathToFileURL(join(directory, "edition_defaults_pb.js")).href);
    const value = generated.Record.create({
      child: { label: "generated" },
      createdAt: { seconds: 1n, nanos: 2 },
      payload: { case: "raw", value: Uint8Array.of(9) },
    });
    const decoded = generated.Record.decode(generated.Record.encode(value));
    assert.equal(decoded.child.label, "generated");
    assert.equal(decoded.createdAt.seconds, 1n);
    assert.deepEqual(decoded.payload, { case: "raw", value: Uint8Array.of(9) });
    assert.deepEqual(JSON.parse(JSON.stringify(generated.Record.toJson(value))), {
      child: { label: "generated" },
      createdAt: "1970-01-01T00:00:01.000000002Z",
      raw: "CQ==",
    });
    assert.equal(value.name, "");
    const absentChild = generated.Record.create({});
    assert.equal(generated.Record.getChild(absentChild).label, "");
    assert.equal(generated.Record.hasChild(absentChild), false);
    assert.deepEqual(value.values, []);
    assert.deepEqual(Object.keys(value.labels), []);
    const legacyValue = legacy.Legacy.create({ header: { source: "group" } });
    const decodedLegacy = legacy.Legacy.decode(legacy.Legacy.encode(legacyValue));
    assert.equal(decodedLegacy.header.source, "group");

    const defaults = legacy.Defaults.create({});
    assert.equal(legacy.Defaults.getCount(defaults), 7);
    assert.equal(legacy.Defaults.hasCount(defaults), false);
    assert.deepEqual(legacy.Defaults.getRaw(defaults), Uint8Array.of(0xff));
    assert.equal(legacy.Defaults.getState(defaults), 1);
    assert.equal(legacy.Defaults.hasState(defaults), false);
    assert.equal(legacy.Defaults.getSelectedCount(defaults), 0);
    assert.equal(legacy.Defaults.hasSelectedCount(defaults), false);
    defaults.selection = { case: "selectedCount", value: 9 };
    assert.equal(legacy.Defaults.getSelectedCount(defaults), 9);
    assert.equal(legacy.Defaults.hasSelectedCount(defaults), true);
    legacy.Defaults.clearSelectedCount(defaults);
    assert.equal(legacy.Defaults.hasSelectedCount(defaults), false);

    defaults.raw = Uint8Array.of(2);
    assert.equal(legacy.Defaults.hasRaw(defaults), true);
    legacy.Defaults.clearRaw(defaults);
    assert.equal(legacy.Defaults.hasRaw(defaults), false);
    assert.deepEqual(legacy.Defaults.getRaw(defaults), Uint8Array.of(0xff));
    const editionDefaults = edition.EditionDefaults.create({});
    assert.equal(edition.EditionDefaults.getCount(editionDefaults), 7);
    assert.equal(edition.EditionDefaults.hasCount(editionDefaults), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("allocates collision-free internal names for valid protobuf identifiers", async () => {
  const descriptors = compileProtoFiles([
    parseProto(`syntax = "proto3"; package a.b; message C { string value = 1; }`, "dotted.proto"),
    parseProto(`syntax = "proto3"; package a_b; message C { string value = 1; }`, "underscored.proto"),
    parseProto(`
      syntax = "proto2";
      message Accessors {
        optional string fooBar = 1;
        optional string FooBar = 2;
        optional string FooBar2 = 3;
        optional string FooBar_2 = 4;
      }
    `, "accessors.proto"),
    parseProto(`
      syntax = "proto3";
      package api;
      import "dotted.proto";
      import "underscored.proto";
      message _dep_a_b_C {}
      message protobufFileDescriptor {}
      message protobufSchema {}
      message Container { a.b.C dotted = 1; a_b.C underscored = 2; }
    `, "main.proto"),
  ]);
  const outputs = generateTypeScript(descriptors);
  const main = outputs.find((file) => file.name === "main_pb.ts");
  assert.ok(main);
  const importedAliases = [...main.content.matchAll(/C as (\$\$protobuf_dep_a_b_C(?:__\d+)?)/g)].map((match) => match[1]);
  assert.equal(importedAliases.length, 2);
  assert.equal(new Set(importedAliases).size, 2);
  assert.match(main.content, /export const protobufFileDescriptor_2 =/);
  assert.match(main.content, /export const protobufSchema_2 =/);
  const accessorSource = outputs.find((file) => file.name === "accessors_pb.ts").content;
  const accessorNames = [...accessorSource.matchAll(/^  (?:get|has|clear)([A-Za-z0-9_$]+)\(value:/gm)].map((match) => match[0]);
  assert.equal(new Set(accessorNames).size, accessorNames.length);
  assert.match(accessorSource, /getFooBar_2_2\(value:/);

  const directory = await mkdtemp(join(process.cwd(), ".generated-name-collisions-"));
  try {
    const sourceFiles = [];
    for (const file of outputs) {
      const path = join(directory, file.name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, file.content);
      sourceFiles.push(path);
    }
    const program = ts.createProgram(sourceFiles, {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      skipLibCheck: true,
      noEmit: true,
    });
    assert.deepEqual(ts.getPreEmitDiagnostics(program).map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("preserves built-in names in generated codecs and service types", async () => {
  const names = ["Object", "Array", "Number", "BigInt", "Reflect", "Uint8Array", "Map", "Partial", "Pick",
    "Promise", "AsyncIterable", "String", "Set", "Symbol", "globalThis"];
  const descriptors = compileProtoFiles([
    parseProto(`syntax = "proto3"; package builtins;
      ${names.map((name) => `message ${name} { bytes payload = 1; int64 id = 2; repeated int32 values = 3; }`).join("\n")}
      service Streamer { rpc Both (stream Object) returns (stream Array); rpc Unary (Map) returns (Promise); }
    `, "builtins.proto"),
    parseProto(`syntax = "proto2"; package legacybuiltins;
      message Pick { required int32 value = 1; } message Partial {}
      enum globalThis { NONE = 0; SOME = 1; }
    `, "legacybuiltins.proto"),
  ]);
  const outputs = generateTypeScript(descriptors, { fastBinary: true });
  const directory = await mkdtemp(join(process.cwd(), ".generated-builtins-"));
  try {
    const paths = [];
    for (const output of outputs) {
      const path = join(directory, output.name);
      await writeFile(path, output.content);
      paths.push(path);
    }
    const program = ts.createProgram(paths, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext, strict: true, skipLibCheck: true, noEmit: true });
    assert.deepEqual(ts.getPreEmitDiagnostics(program).map((item) => ts.flattenDiagnosticMessageText(item.messageText, "\n")), []);
    for (const [index, output] of outputs.entries()) {
      const javascript = ts.transpileModule(output.content, { compilerOptions: {
        target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
      } }).outputText;
      await writeFile(paths[index].replace(/\.ts$/, ".js"), javascript);
    }
    const generated = await import(pathToFileURL(join(directory, "builtins_pb.js")).href);
    const legacy = await import(pathToFileURL(join(directory, "legacybuiltins_pb.js")).href);
    assert.equal(legacy.globalThis.SOME, 1);
    for (const name of names) {
      const value = { payload: Uint8Array.of(1, 2), id: 3n, values: [4, 5] };
      const decoded = generated[name].decode(generated[name].encode(value));
      assert.deepEqual(decoded.payload, value.payload);
      assert.equal(decoded.id, value.id);
      assert.deepEqual(decoded.values, value.values);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("allocates stable exports for flattened protobuf type and API name collisions", async () => {
  const descriptors = compileProtoFiles([
    parseProto(`
      syntax = "proto3";
      package collision;
      message Outer { message Inner {} oneof inner { string value = 1; } }
      message Outer_Inner {}
      message OuterInnerChoice {}
      message ApiClient {}
      service Api { rpc Get (ApiClient) returns (ApiClient); }
    `, "types.proto"),
    parseProto(`
      syntax = "proto3";
      package consumer;
      import "types.proto";
      message Box {
        collision.Outer.Inner nested = 1;
        collision.Outer_Inner flat = 2;
        collision.OuterInnerChoice choice = 3;
        collision.ApiClient api = 4;
      }
    `, "consumer.proto"),
  ]);
  const outputs = generateTypeScript(descriptors);
  const typesFile = outputs.find((output) => output.name === "types_pb.ts");
  const consumerFile = outputs.find((output) => output.name === "consumer_pb.ts");
  assert.match(typesFile.content, /export interface Outer_Inner \{/);
  assert.match(typesFile.content, /export interface Outer_Inner_2 \{/);
  assert.match(typesFile.content, /export type OuterInnerChoice_2 =/);
  assert.match(typesFile.content, /export interface ApiClient_2 \{/);
  assert.match(consumerFile.content, /Outer_Inner as \$\$protobuf_dep_collision_Outer_Inner/);
  assert.match(consumerFile.content, /Outer_Inner_2 as \$\$protobuf_dep_collision_Outer_Inner__2/);

  const directory = await mkdtemp(join(process.cwd(), ".generated-codegen-collision-"));
  try {
    const sourceFiles = [];
    for (const output of outputs) {
      const path = join(directory, output.name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, output.content);
      sourceFiles.push(path);
    }
    const program = ts.createProgram(sourceFiles, {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      skipLibCheck: true,
      noEmit: true,
    });
    assert.deepEqual(ts.getPreEmitDiagnostics(program).map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("allocates well-known oneof names without colliding with local declarations", async () => {
  const descriptors = compileProtoFiles([
    parseProto(`
      syntax = "proto3";
      import "google/protobuf/struct.proto";
      message _wkt_google_protobuf_Value {}
      message Wrapper { google.protobuf.Value value = 1; }
    `, "wrapper.proto"),
  ]);
  const [generated] = generateTypeScript(descriptors);
  assert.match(generated.content, /type _wkt_google_protobuf_ValueKindChoice =/);
  assert.match(generated.content, /export interface _wkt_google_protobuf_Value_2 \{/);

  const directory = await mkdtemp(join(process.cwd(), ".generated-codegen-wkt-"));
  try {
    const path = join(directory, generated.name);
    await writeFile(path, generated.content);
    const program = ts.createProgram([path], {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      skipLibCheck: true,
      noEmit: true,
    });
    assert.deepEqual(ts.getPreEmitDiagnostics(program).map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("generates typed extension identifiers and registers extensions across modules", async () => {
  const descriptors = compileProtoFiles([
    parseProto(`
      syntax = "proto2";
      package extension;
      message Envelope {
        required int32 id = 1;
        optional string foo_bar = 2;
        optional string fooBar = 3;
        optional string payloadChoice = 4;
        oneof payload_choice { string raw = 5; }
        extensions 100 to max;
      }
    `, "base.proto"),
    parseProto(`
      syntax = "proto2";
      package extension;
      import "base.proto";
      message Detail { required int32 code = 1; }
      extend Envelope {
        optional string trace = 100;
        repeated int32 retries = 101 [packed = true];
        optional Detail detail = 102;
      }
    `, "extensions.proto"),
  ]);
  const outputs = generateTypeScript(descriptors);
  const directory = await mkdtemp(join(process.cwd(), ".generated-extensions-"));
  try {
    const sourceFiles = [];
    for (const file of outputs) {
      const path = join(directory, file.name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, file.content);
      sourceFiles.push(path);
    }
    const usagePath = join(directory, "usage.ts");
    await writeFile(usagePath, `
      import { getExtensionValue } from "buffers-protocol/runtime";
      import { Envelope, protobufSchema } from "./base_pb.js";
      import { extension_extension_trace } from "./extensions_pb.js";
      const envelope = Envelope.create({ id: 4 });
      const trace: string = getExtensionValue(protobufSchema, envelope, extension_extension_trace);
      // @ts-expect-error required fields must be present in generated factory inputs
      Envelope.create({});
      const collisionSafe = Envelope.create({ id: 4, foo_bar: "snake", fooBar: "camel", payloadChoice: "field", payload_choice: { case: "raw", value: "oneof" } });
      void [collisionSafe, trace];
      envelope.$extensions.set(extension_extension_trace, "ready");
      // @ts-expect-error extension values retain their declared type
      envelope.$extensions.set(extension_extension_trace, 42);
    `);
    sourceFiles.push(usagePath);

    const program = ts.createProgram(sourceFiles, {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      skipLibCheck: true,
      noEmit: true,
    });
    assert.deepEqual(ts.getPreEmitDiagnostics(program).map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")), []);

    for (const path of sourceFiles.filter((file) => file.endsWith(".ts") && file !== usagePath)) {
      const source = await import("node:fs/promises").then(({ readFile }) => readFile(path, "utf8"));
      const javascript = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText;
      await writeFile(path.replace(/\.ts$/, ".js"), javascript);
    }

    const baseModule = await import(pathToFileURL(join(directory, "base_pb.js")).href);
    const extensionsModule = await import(pathToFileURL(join(directory, "extensions_pb.js")).href);
    assert.throws(() => baseModule.Envelope.create({}), /missing a required field/);
    assert.throws(() => baseModule.Envelope.fromJson({}), /missing a required field/);
    assert.throws(() => baseModule.Envelope.toJson({}), /missing a required field/);
    const message = baseModule.Envelope.create({ id: 4 });
    message.$extensions.set(extensionsModule.extension_extension_trace, "ready");
    message.$extensions.set(extensionsModule.extension_extension_retries, [2, 5, 9]);
    const decoded = baseModule.Envelope.decode(baseModule.Envelope.encode(message));
    assert.equal(decoded.$extensions.get(extensionsModule.extension_extension_trace), "ready");
    assert.deepEqual(decoded.$extensions.get(extensionsModule.extension_extension_retries), [2, 5, 9]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
