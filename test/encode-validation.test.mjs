import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileProtoFiles, decodeMessage, encodeMessage, parseProto } from '../dist/index.js';

test('encoding checks required fields throughout the tree', () => {
  const schema = compileProtoFiles([parseProto(`syntax = "proto2";
    message Child { required string id = 1; optional Child next = 2; }
    message Root {
      required string id = 1; optional Child child = 2; repeated Child children = 3;
      map<string, Child> keyed = 4; oneof selection { Child selected = 5; string text = 6; }
      extensions 100 to 199;
    }
    extend Root { optional Child extra = 100; }
  `, 'validation.proto')]);
  const extension = schema.extensions.get('extra');
  const encode = (value, options) => encodeMessage(schema, 'Root', value, options);
  const valid = { id: 'root', child: { id: 'a', next: { id: 'b' } },
    children: [{ id: 'c' }], keyed: { x: { id: 'd' } },
    selection: { case: 'selected', value: { id: 'e' } } };
  const bytes = encode(valid);
  assert.equal(decodeMessage(schema, 'Root', bytes).child.next.id, 'b');
  assert.deepEqual(encode(valid, Object.create({ deterministic: true })), encode(valid, { deterministic: true }));
  for (const value of [
    {}, { id: 'root', child: {} }, { id: 'root', child: { id: 'a', next: {} } },
    { id: 'root', children: [{}] }, { id: 'root', keyed: { x: {} } },
    { id: 'root', selection: { case: 'selected', value: {} } },
    { id: 'root', $extensions: { extendee: 'Root', get() {}, set() {}, *[Symbol.iterator]() { yield [extension, {}]; } } },
  ]) {
    assert.throws(() => encode(value), /Message Root is missing a required field/);
    assert.doesNotThrow(() => encode(value, { checkRequired: false }));
  }
  assert.throws(() => encode(valid, { recursionLimit: 1 }), /recursion exceeds 1/);
  assert.throws(() => encode(valid, { recursionLimit: 1, checkRequired: false }), /recursion exceeds 1/);
  let reads = 0;
  const changing = { id: 'root', get child() { return ++reads === 1 ? { id: 'valid' } : {}; } };
  assert.throws(() => encode(changing), /Message Child is missing a required field/);
});
