import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileProtoFiles, parseProto } from '../dist/index.js';

test('Proto3 permits custom options on descriptor option messages', () => {
  const targets = ['FileOptions', 'MessageOptions', 'FieldOptions', 'OneofOptions', 'EnumOptions',
    'EnumValueOptions', 'ServiceOptions', 'MethodOptions', 'ExtensionRangeOptions'];
  const extensions = targets.map((target, index) =>
    `extend google.protobuf.${target} { bool option_${index} = 50001; }`).join('\n');
  const file = parseProto(`syntax = "proto3"; package options;
    import "google/protobuf/descriptor.proto"; ${extensions}
    extend google.protobuf.MessageOptions { repeated string labels = 50002; }
    message Record { option (option_1) = true; option (labels) = "first"; string name = 1; }
  `, 'options.proto');
  const schema = compileProtoFiles([file]);
  targets.forEach((target, index) => {
    assert.equal(schema.extensions.get(`options.option_${index}`).extendee, `google.protobuf.${target}`);
  });
  assert.equal(schema.extensions.get('options.labels').field.label, 'repeated');
  assert.equal(schema.messages.get('options.Record').options[0].value, true);
});

test('Proto3 rejects extensions of ordinary messages and required options', () => {
  const host = parseProto('syntax = "proto2"; package shared; message Host { extensions 100 to 200; }', 'host.proto');
  const ordinary = parseProto(`syntax = "proto3"; import "host.proto";
    extend shared.Host { string value = 100; }`, 'ordinary.proto');
  assert.throws(() => compileProtoFiles([host, ordinary]), /only define custom options/);
  const required = parseProto(`syntax = "proto3"; import "google/protobuf/descriptor.proto";
    extend google.protobuf.MessageOptions { required bool value = 50001; }`, 'required.proto');
  assert.throws(() => compileProtoFiles([required]), /cannot be required/);
});
