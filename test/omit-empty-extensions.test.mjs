import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cloneMessage, compileProtoFiles, decodeMessage, encodeMessage, parseProto, unknownFieldsSymbol,
} from '../dist/index.js';

const compile = source => compileProtoFiles([parseProto(source, 'extensions.proto')]);
const schema = compile(`syntax = "proto3";
  message Leaf { int32 count = 1; string text = 2; }
  message Choice { oneof selection { Leaf leaf = 1; string text = 2; } }
  message Root {
    Leaf leaf = 1; repeated Leaf leaves = 2; map<string, Leaf> entries = 3; Choice choice = 4;
  }
`);
const compact = { omitEmptyExtensions: true };

test('omits empty Proto3 extension sets by default and can retain them on request', () => {
  const bytes = encodeMessage(schema, 'Root', {
    leaf: { count: 7 }, leaves: [{ text: 'a' }, { count: 2 }],
    entries: { key: { text: 'b' } }, choice: { selection: { case: 'leaf', value: { count: 9 } } },
  });
  const regular = decodeMessage(schema, 'Root', bytes, { omitEmptyExtensions: false });
  const decoded = decodeMessage(schema, 'Root', bytes, compact);
  assert.deepEqual(decodeMessage(schema, 'Root', bytes), decoded);
  for (const value of [regular, regular.leaf, regular.leaves[0], regular.entries.key, regular.choice,
    regular.choice.selection.value]) assert.equal(value.$extensions.size, 0);
  for (const value of [decoded, decoded.leaf, ...decoded.leaves, decoded.entries.key, decoded.choice,
    decoded.choice.selection.value]) assert.equal(Object.hasOwn(value, '$extensions'), false);
  assert.equal(Object.hasOwn(decodeMessage(schema, 'Root', bytes, { omitEmptyExtensions: false }), '$extensions'), true);
  assert.deepEqual(encodeMessage(schema, 'Root', decoded), bytes);
  assert.deepEqual(encodeMessage(schema, 'Root', cloneMessage(schema, 'Root', decoded)), bytes);
});

test('handles synthesized map values, duplicate messages and unknown fields', () => {
  // The map entry contains a key and no value. The leaf fields arrive in two occurrences.
  const bytes = Uint8Array.of(26, 3, 10, 1, 107, 10, 5, 8, 7, 160, 1, 10, 10, 3, 18, 1, 120);
  const decoded = decodeMessage(schema, 'Root', bytes, compact);
  assert.equal(Object.hasOwn(decoded.entries.k, '$extensions'), false);
  assert.equal(Object.hasOwn(decoded.leaf, '$extensions'), false);
  assert.equal(decoded.leaf.count, 7);
  assert.equal(decoded.leaf.text, 'x');
  assert.deepEqual(decoded.leaf[unknownFieldsSymbol], [Uint8Array.of(160, 1, 10)]);
  const regular = decodeMessage(schema, 'Root', bytes);
  assert.deepEqual(encodeMessage(schema, 'Root', decoded), encodeMessage(schema, 'Root', regular));
  assert.equal(decodeMessage(schema, 'Root', bytes, { ...compact, preserveUnknownFields: false }).leaf[unknownFieldsSymbol], undefined);
});

test('retains extension storage for Proto2 and materializes dynamically registered extensions', () => {
  const legacy = compile(`syntax = "proto2";
    message Host { extensions 100 to 199; }
    extend Host { optional int32 extra = 100; }
  `);
  const descriptor = legacy.messages.get('Host');
  const extension = legacy.extensions.get('extra');
  const bytes = Uint8Array.of(160, 6, 7);
  const decoded = decodeMessage(legacy, descriptor, bytes, compact);
  assert.equal(decoded.$extensions.get(extension), 7);
  assert.deepEqual(encodeMessage(legacy, descriptor, decoded), bytes);

  // A caller can supply a descriptor separately from the registered extension.
  const external = { ...descriptor, syntax: 'proto3', extensionRanges: [] };
  const resolved = decodeMessage(legacy, external, bytes, compact);
  assert.equal(resolved.$extensions.get(extension), 7);
  assert.equal(decodeMessage(legacy, external, bytes).$extensions.get(extension), 7);
  assert.deepEqual(encodeMessage(legacy, descriptor, resolved), bytes);
});

test('retains extension storage in nested Proto2 messages', () => {
  const mixed = compileProtoFiles([
    parseProto('syntax = "proto2"; package legacy; message Host { extensions 100 to 199; } '
      + 'extend Host { optional int32 extra = 100; }', 'legacy.proto'),
    parseProto('syntax = "proto3"; import "legacy.proto"; message Wrapper { legacy.Host host = 1; }', 'wrapper.proto'),
  ]);
  const bytes = Uint8Array.of(10, 3, 160, 6, 7);
  const decoded = decodeMessage(mixed, 'Wrapper', bytes, compact);
  assert.equal(Object.hasOwn(decoded, '$extensions'), false);
  assert.equal(decoded.host.$extensions.get(mixed.extensions.get('legacy.extra')), 7);
  assert.deepEqual(encodeMessage(mixed, 'Wrapper', decoded), bytes);
});

test('matches regular decoding on malformed and varied wire data', () => {
  let state = 0x873a912b;
  const random = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
  const outcome = (bytes, options) => {
    try {
      const value = decodeMessage(schema, 'Root', bytes, options);
      return { bytes: encodeMessage(schema, 'Root', value) };
    } catch (error) { return { error: [error.name, error.message] }; }
  };
  for (let index = 0; index < 5000; index++) {
    const bytes = Uint8Array.from({ length: random() % 40 }, () => random() & 255);
    assert.deepEqual(outcome(bytes, compact), outcome(bytes, {}));
  }
});
