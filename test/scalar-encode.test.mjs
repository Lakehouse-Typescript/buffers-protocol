import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileProtoFiles, encodeMessage, parseProto, unknownFieldsSymbol } from '../dist/index.js';

const schema = compileProtoFiles([parseProto([
  'syntax = "proto3";',
  'message Scalars { int32 signed = 8; uint32 unsigned = 2; sint32 zigzag = 3;',
  '  int64 signed64 = 4; uint64 unsigned64 = 5; sint64 zigzag64 = 6;',
  '  bool active = 7; string text = 1; bytes payload = 9; }',
  'message High { int64 value = 536870911; }',
].join('\n'), 'scalars.proto')]);
const descriptor = schema.messages.get('Scalars');
// Preserve the fields while selecting the general encoder.
const general = { ...descriptor, syntax: 'proto2', extensionRanges: [{ start: 536870911, end: 536870911 }] };

function outcome(message, value, options) {
  try { return { bytes: encodeMessage(schema, message, value, options) }; }
  catch (error) { return { error: [error.name, error.message] }; }
}

function compare(value, options = {}) {
  assert.deepEqual(outcome(descriptor, value, options), outcome(general, value, options));
}

test('scalar encoding matches the general encoder at boundaries and for invalid values', () => {
  const fields = ['signed', 'unsigned', 'zigzag', 'signed64', 'unsigned64', 'zigzag64', 'active', 'text', 'payload'];
  const values = [
    undefined, null, false, true, 0, -0, 1, -1, 0x7fffffff, -0x80000000, 0xffffffff,
    2 ** 32, NaN, Infinity, 0n, -1n, 1n, -(1n << 63n), (1n << 64n) - 1n, 1n << 64n,
    '', 'é😀', '\ud800', Uint8Array.of(), Uint8Array.of(0, 255), Buffer.from([1, 2]),
    [], {}, Symbol('invalid'),
  ];
  for (const field of fields) {
    for (const value of values) compare({ [field]: value });
  }
  const value = { signed: -7, unsigned: 8, zigzag: -9, signed64: -10n, unsigned64: 11n,
    zigzag64: -12n, active: true, text: 'hello', payload: Uint8Array.of(1, 2),
    [unknownFieldsSymbol]: [Uint8Array.of(0xa0, 0x06, 1)] };
  compare(value);
  compare(value, { deterministic: true });
  compare(value, { checkRequired: false });
  const high = schema.messages.get('High');
  assert.deepEqual(outcome(high, { value: -1n }), outcome({ ...high, syntax: 'proto2', extensionRanges: [{ start: 536870911, end: 536870911 }] }, { value: -1n }));
});

test('scalar encoding matches the general encoder on varied messages', () => {
  let state = 0x12345678;
  function random() {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  }
  const wide = () => (BigInt(random()) << 32n) | BigInt(random());
  for (let index = 0; index < 5000; index++) {
    compare({
      signed: random() | 0, unsigned: random(), zigzag: random() | 0,
      signed64: BigInt.asIntN(64, wide()), unsigned64: wide(), zigzag64: BigInt.asIntN(64, wide()),
      active: Boolean(random() & 1), text: ['plain', 'é', '東京', '🙂'][random() % 4],
      payload: Uint8Array.from({ length: random() % 12 }, () => random() & 255),
    });
  }
});

test('scalar encoding preserves property access and custom defaults', () => {
  function readOrder(message) {
    const reads = [];
    const value = Object.defineProperties({}, Object.fromEntries(
      ['signed', 'text', 'active'].map((name) => [name, {
        get() { reads.push(name); return name === 'text' ? 'hello' : name === 'active' ? true : 1; },
      }]),
    ));
    return { bytes: encodeMessage(schema, message, value), reads };
  }
  assert.deepEqual(readOrder(descriptor), readOrder(general));
  const fields = descriptor.fields.map((field) => field.name === 'signed' ? { ...field, defaultValue: 7 } : field);
  const custom = { ...descriptor, fields };
  const customGeneral = { ...custom, syntax: 'proto2', extensionRanges: [{ start: 536870911, end: 536870911 }] };
  for (const signed of [0, 7, 8]) {
    assert.deepEqual(outcome(custom, { signed }), outcome(customGeneral, { signed }));
  }
});
