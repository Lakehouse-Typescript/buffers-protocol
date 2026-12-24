import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileProtoFiles, decodeMessage, encodeMessage, parseProto, unknownFieldsSymbol } from '../dist/index.js';

function schema(header) {
  return compileProtoFiles([parseProto(`${header}
    enum State { UNKNOWN = 0; READY = 1; }
    message Root { map<string, State> states = 1; map<int32, State> ids = 2; }
  `, 'states.proto')]);
}

test('closed enum maps preserve entire unknown entries', () => {
  const known = Uint8Array.of(10, 5, 10, 1, 97, 16, 1);
  const unknown = Uint8Array.of(10, 5, 10, 1, 97, 16, 99);
  const unknownFirst = Uint8Array.of(10, 7, 10, 1, 98, 16, 99, 16, 1);
  const unknownLast = Uint8Array.of(10, 7, 10, 1, 99, 16, 1, 16, 99);
  const missingValue = Uint8Array.of(10, 3, 10, 1, 100);
  const numericUnknown = Uint8Array.of(18, 4, 8, 7, 16, 99);
  const bytes = Uint8Array.from([known, unknown, unknownFirst, unknownLast, missingValue, numericUnknown].flatMap((v) => [...v]));
  for (const header of ['syntax = "proto2";', 'edition = "2023"; option features.enum_type = CLOSED;']) {
    const descriptors = schema(header);
    const value = decodeMessage(descriptors, 'Root', bytes);
    assert.deepEqual(Object.entries(value.states), [['a', 1], ['d', 0]]);
    assert.deepEqual(Object.entries(value.ids), []);
    assert.deepEqual(value[unknownFieldsSymbol], [unknown, unknownFirst, unknownLast, numericUnknown]);
    assert.deepEqual(decodeMessage(descriptors, 'Root', encodeMessage(descriptors, 'Root', value)), value);
    const withoutUnknown = decodeMessage(descriptors, 'Root', bytes, { preserveUnknownFields: false });
    assert.deepEqual(Object.entries(withoutUnknown.states), [['a', 1], ['d', 0]]);
    assert.equal(withoutUnknown[unknownFieldsSymbol], undefined);
    // A value with another wire type does not count as the value of the entry.
    assert.deepEqual(Object.entries(decodeMessage(descriptors, 'Root', Uint8Array.of(10, 2, 18, 0)).states), [['', 0]]);
  }
});

test('open enum maps retain unknown numeric values', () => {
  for (const header of ['syntax = "proto3";', 'edition = "2023";']) {
    const descriptors = schema(header);
    const bytes = Uint8Array.of(10, 5, 10, 1, 97, 16, 99, 18, 4, 8, 7, 16, 99);
    const value = decodeMessage(descriptors, 'Root', bytes);
    assert.deepEqual(Object.entries(value.states), [['a', 99]]);
    assert.deepEqual(Object.entries(value.ids), [['7', 99]]);
    assert.equal(value[unknownFieldsSymbol], undefined);
    assert.deepEqual(decodeMessage(descriptors, 'Root', encodeMessage(descriptors, 'Root', value)), value);
  }
});
