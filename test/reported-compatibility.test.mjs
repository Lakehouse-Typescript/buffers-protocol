import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  compileProtoFiles, decodeMessage, encodeMessage, fromJson, getFieldValue, hasField, parseMessageJson, parseProto, toJson,
} from '../dist/index.js';
import { fileDescriptorToProto } from '../dist/plugin/index.js';
import { encodeMessageField, encodeStringField, encodeVarintField } from '../dist/plugin/wire.js';

const compile = (source) => compileProtoFiles([parseProto(source, 'compatibility.proto')]);

test('accepts explicit unpacked fields of any type in Proto2 and Proto3', () => {
  for (const syntax of ['proto2', 'proto3']) {
    const label = syntax === 'proto2' ? 'optional ' : '';
    const source = `syntax = "${syntax}"; message Child {} message Root {
      ${label}string text = 1 [packed = false];
      repeated Child children = 2 [packed = false];
      map<string, Child> entries = 3 [packed = false];
    }`;
    assert.doesNotThrow(() => compile(source));
    assert.throws(() => compile(source.replaceAll('packed = false', 'packed = true')), /packed option can only be specified/);
  }
  assert.throws(() => compile('edition = "2023"; message M { repeated string x = 1 [packed = false]; }'), /Editions use/);
  assert.doesNotThrow(() => compile(`syntax = "proto2"; message Host { extensions 100 to 199; }
    message Child {} extend Host { repeated Child children = 100 [packed = false]; }`));
});

test('preserves oneof defaults in Proto2 and Editions', () => {
  for (const header of ['syntax = "proto2";', 'edition = "2023"; option features.field_presence = IMPLICIT;']) {
    const schema = compile(`${header} message M { oneof choice { int32 value = 1 [default = 7]; } }`);
    const empty = decodeMessage(schema, 'M', new Uint8Array());
    assert.equal(getFieldValue(schema, 'M', empty, 'value'), 7);
    assert.equal(hasField(schema, 'M', empty, 'value'), false);
    const selected = { choice: { case: 'value', value: 7 } };
    assert.deepEqual(encodeMessage(schema, 'M', selected), Uint8Array.of(8, 7));
    assert.equal(hasField(schema, 'M', decodeMessage(schema, 'M', Uint8Array.of(8, 7)), 'value'), true);
  }
});

test('accepts custom extension-range options, Any type URLs and high extension numbers', () => {
  const schema = compile(`syntax = "proto2"; package example;
    import "google/protobuf/descriptor.proto";
    import "google/protobuf/any.proto";
    extend google.protobuf.ExtensionRangeOptions { optional string note = 1001; }
    message Payload { optional string value = 1; }
    message Settings { optional google.protobuf.Any any = 1; }
    extend google.protobuf.FileOptions { optional Settings config = 1002; }
    option (config) = { any { [type.googleapis.com/example.Payload] { value: "hello" } } };
    message Host { extensions 500000000 to max [(note) = "range"]; }
    extend Host { optional string item = 525000000; }
  `);
  const range = schema.messages.get('example.Host').extensionRanges[0];
  assert.equal(range.options[0].name, '(note)');
  assert.equal(range.options[0].value, 'range');
  assert.ok(schema.extensions.has('example.item'));
  const config = schema.files.get('compatibility.proto').options.find((option) => option.name === '(config)');
  assert.equal(config.value.entries[0].value.entries[0].name, '[type.googleapis.com/example.Payload]');
  const edition = compile('edition = "2023"; message Host { extensions 500000000 to max; } extend Host { string item = 525000000; }');
  assert.ok(edition.extensions.has('item'));
});

test('applies aggregate Edition features and keeps map values length-prefixed', () => {
  const source = `edition = "2023";
    option features = { message_encoding: DELIMITED };
    message Child { string name = 1; }
    message Root { Child child = 1; map<string, Child> children = 2; repeated Child list = 3; }
  `;
  const schema = compile(source);
  const value = { child: { name: 'a' }, children: { k: { name: 'b' } }, list: [{ name: 'c' }] };
  // Produced by protoc with the same schema and values.
  const expected = Buffer.from('0b0a01610c12080a016b12030a01621b0a01631c', 'hex');
  assert.deepEqual(Buffer.from(encodeMessage(schema, 'Root', value)), expected);
  const decoded = decodeMessage(schema, 'Root', expected);
  assert.equal(decoded.child.name, 'a');
  assert.equal(decoded.children.k.name, 'b');
  assert.equal(decoded.list[0].name, 'c');
  assert.equal(schema.messages.get('Root').fieldsByName.get('children').messageEncoding, 'length-delimited');

  const numeric = compile(source.replace('DELIMITED', '2'));
  assert.deepEqual(encodeMessage(numeric, 'Root', value), encodeMessage(schema, 'Root', value));
  const local = compile(`edition = "2023"; message Child {} message Root {
    Child child = 1 [features = { message_encoding: DELIMITED }];
  }`);
  assert.deepEqual(encodeMessage(local, 'Root', { child: {} }), Uint8Array.of(11, 12));
});

test('applies Edition features from compiler-plugin descriptors', () => {
  const field = (name, number, label, type, typeName) => encodeMessageField(2, [
    encodeStringField(1, name), encodeVarintField(3, number), encodeVarintField(4, label),
    encodeVarintField(5, type), ...(typeName ? [encodeStringField(6, typeName)] : []),
  ]);
  const descriptor = Buffer.concat([
    encodeStringField(1, 'compatibility.proto'), encodeStringField(12, 'editions'), encodeVarintField(14, 1000),
    encodeMessageField(8, [encodeMessageField(50, [encodeVarintField(5, 2)])]),
    encodeMessageField(4, [encodeStringField(1, 'Child'), field('name', 1, 1, 9)]),
    encodeMessageField(4, [encodeStringField(1, 'Root'), field('child', 1, 1, 11, '.Child'),
      field('children', 2, 3, 11, '.Root.ChildrenEntry'), field('list', 3, 3, 11, '.Child'),
      encodeMessageField(3, [encodeStringField(1, 'ChildrenEntry'), field('key', 1, 1, 9),
        field('value', 2, 1, 11, '.Child'), encodeMessageField(7, [encodeVarintField(7, 1)])]),
    ]),
  ]);
  const schema = compileProtoFiles([fileDescriptorToProto({ name: 'compatibility.proto', bytes: descriptor })]);
  const value = { child: { name: 'a' }, children: { k: { name: 'b' } }, list: [{ name: 'c' }] };
  const expected = Buffer.from('0b0a01610c12080a016b12030a01621b0a01631c', 'hex');
  assert.deepEqual(Buffer.from(encodeMessage(schema, 'Root', value)), expected);
  assert.equal(decodeMessage(schema, 'Root', expected).children.k.name, 'b');
});

test('validates aggregate Edition feature values and duplicate settings', () => {
  for (const source of [
    'syntax = "proto3"; option features = {}; message M {}',
    'edition = "2023"; option features = 2; message M {}',
    'edition = "2023"; option features = { unknown: OPEN }; message M {}',
    'edition = "2023"; option features = { message_encoding: 99 }; message M {}',
    'edition = "2023"; option features = { message_encoding: DELIMITED }; option features.message_encoding = LENGTH_PREFIXED; message M {}',
    'edition = "2023"; message M { map<string, M> children = 1 [features = { message_encoding: DELIMITED }]; }',
  ]) assert.throws(() => compile(source));
  assert.doesNotThrow(() => compile('edition = "2023"; option features = {}; message M {}'));
});

test('sorts deterministic map keys according to their declared types', () => {
  const schema = compile(`syntax = "proto3";
    message Maps { map<string, string> labels = 1; map<int64, string> counts = 2; map<bool, string> flags = 3; }
    message StringEntry { string key = 1; string value = 2; }
    message NumberEntry { int64 key = 1; string value = 2; }
    message BoolEntry { bool key = 1; string value = 2; }
    message Entries { repeated StringEntry labels = 1; repeated NumberEntry counts = 2; repeated BoolEntry flags = 3; }
  `);
  const labels = [['01', 'a'], ['001', 'b'], ['10', 'c'], ['2', 'd'], ['true', 'e'], ['false', 'f']];
  const counts = [['10', 'a'], ['-2', 'b'], ['2', 'c'], ['-10', 'd']];
  const encode = (reverse) => {
    const entries = (items) => Object.fromEntries(reverse ? [...items].reverse() : items);
    return encodeMessage(schema, 'Maps', { labels: entries(labels), counts: entries(counts),
      flags: entries([['true', 'yes'], ['false', 'no']]) }, { deterministic: true });
  };
  const bytes = encode(false);
  assert.deepEqual(bytes, encode(true));
  const entries = decodeMessage(schema, 'Entries', bytes);
  assert.deepEqual(entries.labels.map((entry) => entry.key), labels.map(([key]) => key).sort());
  assert.deepEqual(entries.counts.map((entry) => entry.key), [-10n, -2n, 2n, 10n]);
  assert.deepEqual(entries.flags.map((entry) => entry.key), [false, true]);
});

test('counts messages once in ProtoJSON nesting limits', () => {
  const schema = compile(`syntax = "proto3"; message Node {
    string text = 1; Node child = 2; repeated Node children = 3; map<string, Node> branches = 4; repeated int32 numbers = 5;
  }`);
  const chain = (depth, kind) => {
    let value = { text: 'leaf' };
    while (depth-- > 0) value = kind === 'child' ? { child: value }
      : kind === 'children' ? { children: [value] } : { branches: { key: value } };
    return value;
  };
  for (const kind of ['child', 'children', 'branches']) {
    const value = chain(100, kind);
    const json = toJson(schema, 'Node', value);
    assert.doesNotThrow(() => fromJson(schema, 'Node', json));
    assert.doesNotThrow(() => parseMessageJson(schema, 'Node', JSON.stringify(json)));
    assert.throws(() => toJson(schema, 'Node', chain(101, kind)), /JSON recursion exceeds 100/);
    assert.throws(() => fromJson(schema, 'Node', chain(101, kind)), /JSON recursion exceeds 100/);
  }
  assert.doesNotThrow(() => parseMessageJson(schema, 'Node', '{"numbers":[1,2]}', { recursionLimit: 0 }));
  assert.throws(() => fromJson(schema, 'Node', { child: {} }, { recursionLimit: 0 }), /JSON recursion exceeds 0/);
  for (const recursionLimit of [NaN, Infinity, 1.5]) {
    assert.throws(() => parseMessageJson(schema, 'Node', '{}', { recursionLimit }), /safe integer/);
    assert.throws(() => toJson(schema, 'Node', {}, { recursionLimit }), /safe integer/);
  }
});
