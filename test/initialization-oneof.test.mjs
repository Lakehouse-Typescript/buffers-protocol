import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileProtoFiles, isInitialized, parseProto } from '../dist/index.js';

test('checks the selected oneof message and preserves validation order', () => {
  const schema = compileProtoFiles([parseProto(`syntax = "proto2";
    message Child { required string id = 1; optional Child next = 2; }
    message Root {
      oneof first { Child left = 1; Child right = 2; string label = 3; }
      optional Child ordinary = 4;
      oneof second { Child nested = 5; int32 count = 6; }
      required string last = 7;
    }
  `, 'initialization.proto')]);
  const initialized = (value, limit) => isInitialized(schema, 'Root', value, limit);
  assert.equal(initialized({ first: { case: 'label', value: '' }, last: 'ok' }), true);
  assert.equal(initialized({ first: { case: 'right', value: {} }, last: 'ok' }), false);
  assert.equal(initialized({ first: { case: 'right', value: { id: 'a' } },
    second: { case: 'nested', value: {} }, last: 'ok' }), false);
  assert.equal(initialized({ first: { case: 'right', value: { id: 'a' } },
    second: { case: 'count', value: 0 }, last: 'ok' }), true);
  assert.throws(() => initialized({ first: { case: 'left', value: { id: 'a' } }, last: 'ok' }, 0), /recursion exceeds 0/);
  assert.equal(initialized({ first: { case: 'label', value: '' }, last: 'ok' }, 0), true);
  const child = schema.messages.get('Child');
  try {
    schema.messages.delete('Child');
    assert.throws(() => initialized({ first: { case: 'right', value: {} } }), /Message Child is not registered/);
    assert.equal(initialized({ first: { case: 'label', value: '' }, last: 'ok' }), true);
  } finally {
    schema.messages.set('Child', child);
  }
});
