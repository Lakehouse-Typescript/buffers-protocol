import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileProtoFiles, decodeMessage, encodeMessage, parseProto } from '../dist/index.js';

test('encodes selected oneofs in declaration and deterministic field order', () => {
  const schema = compileProtoFiles([parseProto(`syntax = "proto3";
    message Child { string value = 1; }
    message Root {
      oneof alpha { string text = 7; int32 count = 2; Child child = 9; }
      string label = 3;
      oneof beta { bool enabled = 4; bytes raw = 5; }
      int32 tail = 1;
    }
    message Single {
      string before = 1;
      oneof pick { int32 count = 2; string text = 3; Child child = 4; }
      bool after = 5;
    }
  `, 'encode.proto')]);
  const value = {
    alpha: { case: 'text', value: '' }, label: 'x',
    beta: { case: 'enabled', value: false }, tail: 1,
  };
  assert.deepEqual(encodeMessage(schema, 'Root', value), Uint8Array.of(0x3a, 0, 0x1a, 1, 0x78, 0x20, 0, 0x08, 1));
  assert.deepEqual(encodeMessage(schema, 'Root', value, { deterministic: true }),
    Uint8Array.of(0x08, 1, 0x1a, 1, 0x78, 0x20, 0, 0x3a, 0));
  const child = { alpha: { case: 'child', value: { value: 'nested' } }, beta: { case: 'raw', value: new Uint8Array() } };
  const restored = decodeMessage(schema, 'Root', encodeMessage(schema, 'Root', child));
  assert.equal(restored.alpha.value.value, 'nested');
  assert.deepEqual(restored.beta, { case: 'raw', value: new Uint8Array() });
  assert.throws(() => encodeMessage(schema, 'Root', { alpha: { case: 'unknown', value: 1 } }), /invalid selection/);
  assert.deepEqual(encodeMessage(schema, 'Single', { before: 'a', pick: { case: 'count', value: 0 }, after: true }),
    Uint8Array.of(0x0a, 1, 0x61, 0x10, 0, 0x28, 1));
  assert.deepEqual(encodeMessage(schema, 'Single', { before: 'a', after: true }), Uint8Array.of(0x0a, 1, 0x61, 0x28, 1));
});
