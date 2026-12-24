import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileProtoFiles, decodeMessage, encodeMessage, parseProto, unknownFieldsSymbol } from '../dist/index.js';

const compile = (source) => compileProtoFiles([parseProto(source, 'merge.proto')]);

test('merges a large number of singular message occurrences', () => {
  const schema = compile(`syntax = "proto3";
    message Child { repeated uint32 values = 1; }
    message Root { Child child = 1; }
  `);
  const count = 54_600;
  const bytes = new Uint8Array(count * 5);
  for (let index = 0; index < count; index++) bytes.set([10, 3, 10, 1, 1], index * 5);
  const result = decodeMessage(schema, 'Root', bytes);
  assert.equal(result.child.values.length, count);
  assert.ok(result.child.values.every((value) => value === 1));
});
const join = (...parts) => Uint8Array.from(Buffer.concat(parts.map((part) => Buffer.from(part))));
const varint = (value) => {
  const bytes = [];
  while (value > 127) { bytes.push((value & 127) | 128); value >>>= 7; }
  return Uint8Array.from([...bytes, value]);
};
const tag = (number, wire) => varint(number * 8 + wire);
const number = (field, value) => join(tag(field, 0), varint(value));
const bytes = (field, value) => join(tag(field, 2), varint(value.length), value);
const text = (field, value) => bytes(field, Buffer.from(value));

test('encodes map entries with default keys, long values and nested messages', () => {
  const schema = compile(`syntax = "proto3";
    message Leaf { string value = 1; }
    message Root { map<string, string> labels = 1; map<string, Leaf> children = 2; }
  `);
  const long = 'ü'.repeat(150);
  const labels = Object.fromEntries([['', ''], ['__proto__', 'safe'], ['long', long]]);
  const value = { labels, children: { child: { value: long } } };
  const expected = join(bytes(1, join(text(1, ''), text(2, ''))), bytes(1, join(text(1, '__proto__'), text(2, 'safe'))),
    bytes(1, join(text(1, 'long'), text(2, long))), bytes(2, join(text(1, 'child'), bytes(2, text(1, long)))));
  assert.deepEqual(encodeMessage(schema, 'Root', value), expected);
  const decoded = decodeMessage(schema, 'Root', expected);
  assert.deepEqual(Object.entries(decoded.labels), Object.entries(labels));
  assert.equal(decoded.children.child.value, long);
});

test('merges nested messages in wire order, including oneofs and map entries', () => {
  const schema = compile(`syntax = "proto3"; package merge;
    message Leaf { int32 count = 1; string a = 2; string b = 3; repeated int32 values = 4; }
    message Choice { oneof selection { Leaf leaf = 1; string text = 2; } }
    message Root { Leaf leaf = 1; Choice choice = 2; map<string, Leaf> items = 3; repeated Leaf list = 4; }
  `);
  const a = join(number(1, 42), text(2, 'A'), number(4, 1));
  const b = join(number(1, 0), text(3, 'B'), number(4, 2));
  const decode = (input, options) => decodeMessage(schema, 'merge.Root', input, options);
  const checkMerged = (leaf) => {
    assert.equal(leaf.count, 0);
    assert.equal(leaf.a, 'A');
    assert.equal(leaf.b, 'B');
    assert.deepEqual(leaf.values, [1, 2]);
  };
  checkMerged(decode(join(bytes(1, a), bytes(1, b))).leaf);
  checkMerged(decode(join(bytes(2, bytes(1, a)), bytes(2, bytes(1, b)))).choice.selection.value);
  const switched = decode(join(bytes(2, bytes(1, a)), bytes(2, join(text(2, 'switch'), bytes(1, b)))));
  assert.equal(switched.choice.selection.case, 'leaf');
  assert.equal(switched.choice.selection.value.a, '');
  assert.deepEqual(switched.choice.selection.value.values, [2]);
  const key = text(1, 'key');
  const entry = (value) => bytes(3, join(key, bytes(2, value)));
  const sameEntry = bytes(3, join(key, bytes(2, a), bytes(2, b)));
  checkMerged(decode(sameEntry).items.key);
  const separate = decode(join(entry(a), entry(b))).items.key;
  assert.equal(separate.a, '');
  assert.deepEqual(separate.values, [2]);
  assert.deepEqual(decode(join(bytes(4, a), bytes(4, b))).list.map((leaf) => leaf.values), [[1], [2]]);

  const unknownA = number(20, 7), unknownB = number(21, 8);
  const input = join(bytes(1, join(a, unknownA)), bytes(1, join(b, unknownB)));
  const merged = decode(input).leaf;
  checkMerged(merged);
  assert.deepEqual(merged[unknownFieldsSymbol], [unknownA, unknownB]);
  assert.equal(decode(input, { preserveUnknownFields: false }).leaf[unknownFieldsSymbol], undefined);
});

test('merges groups, extensions and MessageSet payloads in wire order', () => {
  const schema = compile(`syntax = "proto2"; package legacy;
    message Payload { optional int32 count = 1; optional string a = 2; optional string b = 3; repeated int32 values = 4; }
    message Host {
      optional group Group = 1 {
        optional int32 count = 1; optional string a = 2; optional string b = 3; repeated int32 values = 4;
      }
      extensions 100 to 199;
    }
    extend Host { optional Payload extra = 100; }
    message Set { option message_set_wire_format = true; extensions 4 to max; }
    extend Set { optional Payload item = 1000; }
  `);
  const a = join(number(1, 42), text(2, 'A'), number(4, 1));
  const b = join(number(1, 0), text(3, 'B'), number(4, 2));
  const checkMerged = (value) => {
    assert.equal(value.count, 0);
    assert.equal(value.a, 'A');
    assert.equal(value.b, 'B');
    assert.deepEqual(value.values, [1, 2]);
  };
  const group = (value) => join(tag(1, 3), value, tag(1, 4));
  const host = decodeMessage(schema, 'legacy.Host', join(group(a), group(b), bytes(100, a), bytes(100, b)));
  checkMerged(host.group);
  checkMerged(host.$extensions.get(schema.extensions.get('legacy.extra')));
  const item = (value, reversed) => {
    const type = number(2, 1000), payload = bytes(3, value);
    return join(tag(1, 3), ...(reversed ? [payload, type] : [type, payload]), tag(1, 4));
  };
  const set = decodeMessage(schema, 'legacy.Set', join(item(a, false), item(b, true)));
  checkMerged(set.$extensions.get(schema.extensions.get('legacy.item')));
});
