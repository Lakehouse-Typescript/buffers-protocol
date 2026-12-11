import assert from "node:assert/strict";
import test from "node:test";
import { compileProtoFiles, parseProto } from "../dist/index.js";
import { ExtensionSet } from "../dist/runtime/extensions.js";
import {
  defaultRegistry,
  normalizeTypeName,
  registerFileDescriptor,
  registerSchemaDescriptor,
  resolveExtensionDescriptor,
  resolveMessageDescriptor,
  SchemaRegistry,
} from "../dist/runtime/registry.js";

function descriptors() {
  return compileProtoFiles([parseProto(`
    syntax = "proto2";
    package registry;
    enum State { UNKNOWN = 0; READY = 1; }
    message Host { extensions 100 to 120; }
    message Request {}
    service Api { rpc Call(Request) returns (Host); }
    extend Host { optional string label = 100; }
  `, "registry.proto")]);
}

test("registers, resolves, and clears schema descriptors", () => {
  const schema = descriptors();
  const file = schema.files.get("registry.proto");
  const extension = schema.extensions.get("registry.label");
  const registry = new SchemaRegistry();

  assert.equal(registry.registerFile(file), registry);
  assert.equal(registry.files.get(file.name), file);
  assert.equal(registry.getMessage("registry.Host"), schema.messages.get("registry.Host"));
  assert.equal(registry.getMessage(".registry.Host"), schema.messages.get("registry.Host"));
  assert.throws(() => registry.getMessage("registry.Missing"), /is not registered/);
  assert.equal(registry.enums.get("registry.State"), schema.enums.get("registry.State"));
  assert.equal(registry.services.get("registry.Api"), schema.services.get("registry.Api"));
  assert.equal(registry.getExtension(".registry.Host", 100), extension);
  assert.equal(registry.getExtension("registry.Host", 101), undefined);

  const schemaRegistry = new SchemaRegistry();
  assert.equal(schemaRegistry.registerSchema(schema), schemaRegistry);
  assert.equal(schemaRegistry.getExtension("registry.Host", 100), extension);
  assert.equal(resolveMessageDescriptor(schema, ".registry.Host"), schema.messages.get("registry.Host"));
  assert.equal(resolveMessageDescriptor(schema, schema.messages.get("registry.Host")), schema.messages.get("registry.Host"));
  assert.throws(() => resolveMessageDescriptor(schema, "registry.Missing"), /is not registered/);
  assert.equal(resolveExtensionDescriptor(schemaRegistry, ".registry.Host", 100), extension);
  assert.equal(resolveExtensionDescriptor({ extensions: schema.extensions }, ".registry.Host", 100), extension);
  assert.equal(resolveExtensionDescriptor(schema, "registry.Host", 101), undefined);
  assert.equal(normalizeTypeName(".registry.Host"), "registry.Host");
  assert.equal(normalizeTypeName("registry.Host"), "registry.Host");

  const duplicate = { ...extension, fullName: "registry.other_label" };
  const conflictingFile = {
    ...file,
    name: "conflicting.proto",
    extensions: new Map([...file.extensions, [duplicate.fullName, duplicate]]),
  };
  assert.throws(() => registry.registerFile(conflictingFile), /same field number/);

  registry.clear();
  assert.equal(registry.files.size, 0);
  assert.equal(registry.messages.size, 0);
  assert.equal(registry.enums.size, 0);
  assert.equal(registry.services.size, 0);
  assert.equal(registry.extensions.size, 0);
  assert.equal(registry.getExtension("registry.Host", 100), undefined);

  defaultRegistry.clear();
  try {
    assert.equal(registerFileDescriptor(file), file);
    assert.equal(defaultRegistry.getMessage("registry.Host"), schema.messages.get("registry.Host"));
    assert.equal(registerSchemaDescriptor(schema), defaultRegistry);
    assert.equal(defaultRegistry.getExtension("registry.Host", 100), extension);
  } finally {
    defaultRegistry.clear();
  }
});

test("tracks extension values and rejects descriptor mismatches", () => {
  const extension = descriptors().extensions.get("registry.label");
  const values = new ExtensionSet("registry.Host");
  assert.equal(values.size, 0);
  assert.equal(values.get(extension), undefined);
  assert.equal(values.has(extension), false);
  assert.equal(values.delete(extension), false);
  assert.equal(values.set(extension, "first"), values);
  assert.equal(values.size, 1);
  assert.equal(values.get(extension), "first");
  assert.equal(values.has(extension), true);
  assert.deepEqual([...values.entries()], [[extension, "first"]]);
  assert.deepEqual([...values], [[extension, "first"]]);
  values.set(extension, "second");
  assert.equal(values.get(extension), "second");
  assert.equal(values.delete(extension), true);
  assert.equal(values.has(extension), false);

  const wrongExtendee = { ...extension, extendee: "registry.Other" };
  assert.throws(() => values.get(wrongExtendee), /extends registry.Other, not registry.Host/);
  assert.throws(() => values.has(wrongExtendee), /extends registry.Other, not registry.Host/);
  assert.throws(() => values.set(wrongExtendee, "bad"), /extends registry.Other, not registry.Host/);
  assert.throws(() => values.delete(wrongExtendee), /extends registry.Other, not registry.Host/);

  const original = { ...extension };
  const replacement = { ...extension };
  const guarded = new ExtensionSet("registry.Host");
  guarded.set(original, "first");
  original.extendee = "registry.Other";
  assert.throws(() => guarded.set(replacement, "second"), /already registered for a different message/);

  values.set(extension, "final");
  values.clear();
  assert.equal(values.size, 0);
  assert.deepEqual([...values], []);
});
