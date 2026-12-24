import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileProtoFiles, decodeMessage, encodeMessage, parseProto, unknownFieldsSymbol } from '../dist/index.js';

const schema = compileProtoFiles([
  parseProto('syntax = "proto2"; package legacy; enum Status { UNKNOWN = 0; READY = 1; }' +
    'message Payload { required string name = 1; }', 'legacy.proto'),
  parseProto(`edition = "2023"; import "legacy.proto"; option features.field_presence = IMPLICIT;
    message Root {
      oneof choice {
        string text = 1; Child child = 2; legacy.Status status = 3;
        int32 count = 4; bytes data = 5; legacy.Payload legacy = 6;
      }
      string note = 7 [features.field_presence = EXPLICIT];
      repeated sint32 numbers = 8;
      Child plain = 9;
      repeated Child children = 10;
      oneof second { bool active = 11; Child branch = 12; }
    }
    message Child {
      string name = 1; sint32 score = 2; repeated int32 values = 3;
      oneof detail { string label = 4; Child nested = 5; }
    }
    message Only {
      oneof choice {
        string text = 1; Child child = 2; legacy.Status status = 3;
        int32 count = 4; bytes data = 5; legacy.Payload legacy = 6;
      }
    }
    message Wrapper { Root root = 1; Only only = 2; }
  `, 'root.proto'),
]);
const general = { ...schema, messages: new Map([...schema.messages].map(([name, message]) =>
  [name, { ...message, syntax: 'proto2', extensionRanges: [{ start: 536870911, end: 536870911 }] }])) };
const concat = (...parts) => Uint8Array.from(parts.flatMap((part) => [...part]));
const encode = (value) => encodeMessage(schema, 'Root', value);
const choice = (name, value) => ({ choice: { case: name, value } });
function outcome(registry, bytes, options = {}, message = 'Root') {
  try { return { value: decodeMessage(registry, message, bytes, { omitEmptyExtensions: false, ...options }) }; }
  catch (error) { return { error: [error.name, error.message] }; }
}
function compare(bytes, options = {}) {
  for (const message of ['Root', 'Only']) {
    assert.deepEqual(outcome(schema, bytes, options, message), outcome(general, bytes, options, message));
  }
  const length = [];
  for (let size = bytes.length;; size >>>= 7) {
    if (size < 128) { length.push(size); break; }
    length.push((size & 127) | 128);
  }
  const wrapped = concat([0x0a, ...length], bytes, [0x0a, ...length], bytes, [0x12, ...length], bytes);
  assert.deepEqual(outcome(schema, wrapped, options, 'Wrapper'), outcome(general, wrapped, options, 'Wrapper'));
}

test('oneof decoding merges messages and preserves explicit and unknown values', () => {
  const first = encode(choice('child', { name: 'first', values: [1] }));
  const second = encode(choice('child', { score: -5, values: [2] }));
  const text = encode(choice('text', ''));
  const unknownStatus = Uint8Array.of(0x18, 99);
  const bytes = concat(first, unknownStatus, second);
  compare(bytes);
  compare(bytes, { preserveUnknownFields: false });
  const merged = decodeMessage(schema, 'Root', bytes);
  assert.equal(merged.choice.case, 'child');
  assert.equal(merged.choice.value.name, 'first');
  assert.equal(merged.choice.value.score, -5);
  assert.deepEqual(merged.choice.value.values, [1, 2]);
  assert.deepEqual(merged[unknownFieldsSymbol], [unknownStatus]);
  const switched = concat(first, text, second);
  compare(switched);
  assert.equal(decodeMessage(schema, 'Root', switched).choice.value.name, '');
  for (const value of [choice('text', ''), choice('count', 0), choice('status', 0),
    choice('data', new Uint8Array()), { note: '', second: { case: 'active', value: false } }]) {
    const encoded = encode(value);
    assert.ok(encoded.length > 0);
    compare(encoded);
  }
  const legacy = encode(choice('legacy', { name: 'required' }));
  compare(legacy);
  compare(Uint8Array.of(0x32, 0));
  compare(Uint8Array.of(0x32, 0), { checkRequired: false });
});

test('oneof decoding matches the general decoder on mixed and malformed fields', () => {
  let state = 0x62b7a91c;
  const random = () => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return state >>> 0;
  };
  const segments = [
    encode(choice('text', '')), encode(choice('text', '東京')), encode(choice('count', -1)),
    encode(choice('status', 1)), Uint8Array.of(0x18, 99), encode(choice('data', Uint8Array.of(0, 255))),
    encode(choice('child', { name: 'first', values: [1, 2] })),
    encode(choice('child', { score: -7, detail: { case: 'nested', value: { name: 'nested' } } })),
    encode({ note: '', numbers: [-1, 2], plain: { name: 'plain' } }),
    encode({ second: { case: 'branch', value: { name: 'branch' } } }),
    encode({ second: { case: 'active', value: false } }),
    encode(choice('legacy', { name: 'required' })), Uint8Array.of(0xa0, 0x06, 1),
    Uint8Array.of(0xa3, 0x06, 0x08, 1, 0xa4, 0x06),
  ];
  for (let index = 0; index < 10000; index++) {
    const parts = Array.from({ length: 1 + random() % 8 }, () => segments[random() % segments.length]);
    const bytes = concat(...parts);
    if (index % 3 === 0) bytes[random() % bytes.length] ^= 1 << (random() % 8);
    const input = index % 7 === 0 ? bytes.slice(0, random() % bytes.length) : bytes;
    compare(input, { preserveUnknownFields: Boolean(index & 1), checkRequired: Boolean(index & 2),
      recursionLimit: index % 5 });
  }
});
