import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileProtoFiles, decodeMessage, encodeMessage, getExtensionValue, parseProto, SchemaRegistry, unknownFieldsSymbol } from '../dist/index.js';

const schema = compileProtoFiles([parseProto([
  'syntax = "proto3";',
  'message Root { int64 id = 1; Child child = 2; repeated Child children = 3;',
  '  repeated sint32 numbers = 4; string text = 5; bytes data = 6; bool enabled = 7; }',
  'message Child { string name = 1; sint32 score = 2; Root parent = 3; repeated uint32 values = 4; }',
].join('\n'), 'nested.proto')]);
const descriptor = schema.messages.get('Root');

// Keep the fields while selecting the general decoder throughout the message tree.
function asGeneral(registry) {
  const messages = new Map([...registry.messages].map(([name, message]) => [name, { ...message, syntax: 'proto2', extensionRanges: [{ start: 536870911, end: 536870911 }] }]));
  return { ...registry, messages };
}
const generalSchema = asGeneral(schema);
const general = generalSchema.messages.get('Root');

function outcome(message, bytes, options, registry = schema) {
  try { return { value: decodeMessage(registry, message, bytes, { omitEmptyExtensions: false, ...options }) }; }
  catch (error) { return { error: [error.name, error.message] }; }
}

function compare(bytes, options = {}) {
  assert.deepEqual(outcome(descriptor, bytes, options), outcome(general, bytes, options, generalSchema));
}

test('scalar children match general decoding through merges and malformed input', () => {
  const local = compileProtoFiles([parseProto(`syntax = "proto3";
    message Root { Leaf single = 1; repeated Leaf many = 2; }
    message Leaf { int32 count = 1; sint64 amount = 2; string text = 3; repeated uint32 values = 4; bytes data = 5; }
  `, 'scalar-child.proto')]);
  const fallback = asGeneral(local);
  const check = (bytes, options = {}) => assert.deepEqual(
    outcome('Root', bytes, options, local), outcome('Root', bytes, options, fallback),
  );
  const first = encodeMessage(local, 'Root', { single: { count: 7, values: [1] }, many: [{ text: '東京' }] });
  const second = encodeMessage(local, 'Root', { single: { amount: -9n, values: [2], data: Uint8Array.of(3) } });
  const merged = Uint8Array.from([...first, ...second]);
  check(merged);
  assert.deepEqual(decodeMessage(local, 'Root', merged).single.values, [1, 2]);
  let state = 0x5e1fc10d;
  const random = () => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return state >>> 0;
  };
  for (let index = 0; index < 2000; index++) {
    const bytes = new Uint8Array(merged);
    for (let count = 1 + random() % 3; count > 0; count--) bytes[random() % bytes.length] ^= 1 << (random() % 8);
    check(bytes, { preserveUnknownFields: Boolean(index & 1), recursionLimit: index % 4 });
  }
});

test('nested decoding matches the general decoder on valid and mutated messages', () => {
  let state = 0x81a73c45;
  function random() {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  }
  const child = (depth) => ({
    name: ['', 'plain', 'é', '東京', '🙂'][random() % 5], score: random() | 0,
    values: Array.from({ length: random() % 4 }, () => random()),
    ...(depth > 0 && random() % 3 === 0 ? { parent: root(depth - 1) } : {}),
  });
  const root = (depth) => ({
    id: BigInt.asIntN(64, (BigInt(random()) << 32n) | BigInt(random())),
    child: child(depth), children: Array.from({ length: random() % 4 }, () => child(0)),
    numbers: Array.from({ length: random() % 5 }, () => random() | 0),
    text: ['hello', 'λ', ''][random() % 3],
    data: Uint8Array.from({ length: random() % 8 }, () => random() & 255),
    enabled: Boolean(random() & 1),
  });
  for (let index = 0; index < 4000; index++) {
    const bytes = encodeMessage(schema, descriptor, root(2));
    compare(bytes);
    const mutated = new Uint8Array(bytes);
    for (let count = 1 + random() % 3; count > 0 && mutated.length; count--) {
      mutated[random() % mutated.length] ^= 1 << (random() % 8);
    }
    compare(mutated, { preserveUnknownFields: Boolean(index & 1), recursionLimit: index % 5 });
    if (index % 10 === 0) compare(Uint8Array.from([...bytes, ...bytes]));
  }
  for (let index = 0; index < 10000; index++) {
    compare(Uint8Array.from({ length: random() % 40 }, () => random() & 255));
  }
});

test('nested decoding preserves unknowns, packed values and byte ownership', () => {
  const first = encodeMessage(schema, descriptor, { child: { name: 'first' }, data: Uint8Array.of(1, 2) });
  const second = encodeMessage(schema, descriptor, { child: { score: -5 } });
  const bytes = Buffer.from([...first, ...second, 0x20, 0x03, 0x22, 0x02, 0x01, 0x02, 0xa0, 0x06, 0x01]);
  compare(bytes);
  compare(bytes, { preserveUnknownFields: false });
  const value = decodeMessage(schema, descriptor, bytes);
  bytes.fill(0);
  assert.deepEqual(value.data, Uint8Array.of(1, 2));
  assert.deepEqual(value[unknownFieldsSymbol], [Uint8Array.of(0xa0, 0x06, 0x01)]);
  assert.equal(value.child.name, 'first');
  assert.equal(value.child.score, -5);
  assert.deepEqual(value.numbers, [-2, -1, 1]);
});

test('nested decoding merges unknown fields across repeated singular messages', () => {
  const first = encodeMessage(schema, 'Child', { name: 'first' });
  const second = encodeMessage(schema, 'Child', { score: -5 });
  const firstChild = Uint8Array.from([...first, 0xa0, 0x06, 0x01]);
  const secondChild = Uint8Array.from([...second, 0xa3, 0x06, 0x08, 0x01, 0xa4, 0x06]);
  const bytes = Uint8Array.from([0x12, firstChild.length, ...firstChild, 0x12, secondChild.length, ...secondChild]);
  compare(bytes);
  compare(bytes, { preserveUnknownFields: false });
  const decoded = decodeMessage(schema, descriptor, bytes);
  assert.equal(decoded.child.name, 'first');
  assert.equal(decoded.child.score, -5);
  assert.deepEqual(decoded.child[unknownFieldsSymbol], [
    Uint8Array.of(0xa0, 0x06, 0x01), Uint8Array.of(0xa3, 0x06, 0x08, 0x01, 0xa4, 0x06),
  ]);
  assert.equal(decodeMessage(schema, descriptor, bytes, { preserveUnknownFields: false }).child[unknownFieldsSymbol], undefined);
});

test('nested decoding covers every scalar wire type', () => {
  const samples = {
    double: [NaN, Infinity, -0], float: [1.25, -Infinity, -0],
    int32: [-2147483648, 0, 2147483647], uint32: [0, 128, 4294967295], sint32: [-2147483648, 0, 2147483647],
    int64: [-(1n << 63n), 0n, (1n << 63n) - 1n], uint64: [0n, 128n, (1n << 64n) - 1n],
    sint64: [-(1n << 63n), 0n, (1n << 63n) - 1n], fixed32: [0, 128, 4294967295],
    sfixed32: [-2147483648, 0, 2147483647], fixed64: [0n, 128n, (1n << 64n) - 1n],
    sfixed64: [-(1n << 63n), 0n, (1n << 63n) - 1n], bool: [false, true],
    string: ['', 'é', '🙂'], bytes: [new Uint8Array(), Uint8Array.of(0, 255)],
  };
  const types = Object.keys(samples);
  const fields = types.flatMap((type, index) => [
    `${type} v${index} = ${index + 1};`, `repeated ${type} r${index} = ${index + 17};`,
  ]).join(' ');
  const local = compileProtoFiles([parseProto(
    `syntax = "proto3"; message Parent { Child child = 1; } message Child { ${fields} }`, 'scalars.proto',
  )]);
  const parent = local.messages.get('Parent');
  const generalSchema = asGeneral(local);
  const generalParent = generalSchema.messages.get('Parent');
  for (let index = 0; index < 3; index++) {
    const child = {};
    for (const [position, type] of types.entries()) {
      child[`v${position}`] = samples[type][index % samples[type].length];
      child[`r${position}`] = samples[type];
    }
    const bytes = encodeMessage(local, parent, { child });
    assert.deepEqual(outcome(parent, bytes, {}, local), outcome(generalParent, bytes, {}, generalSchema));
  }
});

test('nested decoding follows changed, missing and required message descriptors', () => {
  const local = compileProtoFiles([parseProto(
    'syntax = "proto3"; message Parent { repeated Child children = 1; } message Child { string name = 1; }',
    'local.proto',
  )]);
  const legacy = compileProtoFiles([parseProto(
    'syntax = "proto2"; message Child { required string name = 1; }', 'legacy.proto',
  )]).messages.get('Child');
  const parent = local.messages.get('Parent');
  const original = local.messages.get('Child');
  const bytes = Uint8Array.of(0x0a, 0x00);
  function compareLocal(input, options = {}) {
    const generalSchema = asGeneral(local);
    assert.deepEqual(outcome(parent, input, options, local),
      outcome(generalSchema.messages.get('Parent'), input, options, generalSchema));
  }
  compareLocal(bytes);
  local.messages.set('Child', legacy);
  compareLocal(bytes);
  compareLocal(bytes, { checkRequired: false });
  assert.match(outcome(parent, bytes, {}, local).error[1], /missing a required field/);
  local.messages.delete('Child');
  compareLocal(new Uint8Array());
  compareLocal(bytes);
  local.messages.set('Child', original);
  compareLocal(bytes);
  const other = { ...local, messages: new Map(local.messages) };
  other.messages.set('Child', legacy);
  for (const registry of [other, local]) {
    const generalSchema = asGeneral(registry);
    assert.deepEqual(outcome(parent, bytes, {}, registry),
      outcome(generalSchema.messages.get('Parent'), bytes, {}, generalSchema));
  }
});

test('nested decoding falls back for unsupported child shapes', () => {
  const local = compileProtoFiles([parseProto(`syntax = "proto3";
    message Parent { int32 id = 1; Child child = 2; }
    message Child { map<string, int32> counts = 1; }
  `, 'map-child.proto')]);
  const bytes = encodeMessage(local, 'Parent', { id: 7, child: { counts: { one: 1, two: 2 } } });
  const general = asGeneral(local);
  assert.deepEqual(outcome('Parent', bytes, {}, local), outcome('Parent', bytes, {}, general));
});

test('planned decoding preserves open and closed enum values', () => {
  const local = compileProtoFiles([
    parseProto('syntax = "proto2"; package legacy; enum Status { UNKNOWN = 0; READY = 1; DONE = 2; }', 'legacy.proto'),
    parseProto(`edition = "2023"; import "legacy.proto";
      enum OpenStatus { UNSPECIFIED = 0; ACTIVE = 1; }
      message Parent { legacy.Status status = 1; repeated legacy.Status statuses = 2;
        OpenStatus open_status = 3; repeated OpenStatus open_statuses = 4; }
    `, 'parent.proto'),
  ]);
  const bytes = Uint8Array.of(0x08, 99, 0x12, 3, 0, 1, 99, 0x10, 2, 0x18, 99, 0x22, 2, 1, 99);
  const general = asGeneral(local);
  for (const options of [{}, { preserveUnknownFields: false }]) {
    assert.deepEqual(outcome('Parent', bytes, options, local), outcome('Parent', bytes, options, general));
  }
  const decoded = decodeMessage(local, 'Parent', bytes);
  assert.equal(decoded.status, undefined);
  assert.deepEqual(decoded.statuses, [0, 1, 2]);
  assert.equal(decoded.openStatus, 99);
  assert.deepEqual(decoded.openStatuses, [1, 99]);
  assert.deepEqual(decoded[unknownFieldsSymbol], [Uint8Array.of(0x08, 99), Uint8Array.of(0x10, 99)]);
  let state = 0x395a1f02;
  const random = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
  const values = [0, 1, 2, 99, 127];
  const tags = [0x08, 0x10, 0x18, 0x20];
  for (let index = 0; index < 5000; index++) {
    const input = [];
    for (let count = 1 + random() % 8; count > 0; count--) {
      const tag = tags[random() % tags.length];
      input.push(tag, values[random() % values.length]);
    }
    input.push(0x12, 3, values[random() % values.length], values[random() % values.length], 0x63);
    input.push(0x22, 2, values[random() % values.length], values[random() % values.length]);
    const options = { preserveUnknownFields: Boolean(index & 1) };
    assert.deepEqual(outcome('Parent', Uint8Array.from(input), options, local),
      outcome('Parent', Uint8Array.from(input), options, general));
  }
  local.enums.delete('legacy.Status');
  assert.deepEqual(outcome('Parent', bytes, {}, local), outcome('Parent', bytes, {}, general));
});

test('nested decoding checks required fields in separately registered extensions', () => {
  const local = compileProtoFiles([parseProto(
    'syntax = "proto3"; message Parent { Child child = 1; } message Child { string name = 1; }',
    'parent.proto',
  )]);
  const legacy = compileProtoFiles([parseProto(
    'syntax = "proto2"; message Child { extensions 100 to 199; }' +
      'message Required { required int32 id = 1; } extend Child { optional Required details = 100; }',
    'legacy.proto',
  )]);
  local.messages.set('Required', legacy.messages.get('Required'));
  for (const [name, extension] of legacy.extensions) local.extensions.set(name, extension);
  const parent = local.messages.get('Parent');
  const generalSchema = asGeneral(local);
  const generalParent = generalSchema.messages.get('Parent');
  for (const bytes of [
    Uint8Array.of(0x0a, 0x03, 0xa2, 0x06, 0x00),
    Uint8Array.of(0x0a, 0x05, 0xa2, 0x06, 0x02, 0x08, 0x01),
  ]) {
    for (const options of [{}, { checkRequired: false }, { preserveUnknownFields: false }]) {
      assert.deepEqual(outcome(parent, bytes, options, local), outcome(generalParent, bytes, options, generalSchema));
    }
  }
  assert.match(outcome(parent, Uint8Array.of(0x0a, 0x03, 0xa2, 0x06, 0x00), {}, local).error[1], /missing a required field/);
});

test('required checks follow the registry extension index', () => {
  const local = compileProtoFiles([parseProto(
    'syntax = "proto3"; message Parent { Child child = 1; } message Child { string name = 1; }',
    'parent.proto',
  )]);
  const legacy = compileProtoFiles([parseProto(
    'syntax = "proto2"; message Child { extensions 100 to 199; }' +
      'message Required { required int32 id = 1; } extend Child { optional Required details = 100; }',
    'legacy.proto',
  )]);
  const registry = new SchemaRegistry().registerSchema(local).registerSchema(legacy);
  registry.messages.set('Child', local.messages.get('Child'));
  registry.extensions.clear();
  assert.equal(registry.hasExtensions, true);
  const bytes = Uint8Array.of(0x0a, 0x03, 0xa2, 0x06, 0x00);
  assert.throws(() => decodeMessage(registry, 'Parent', bytes), /missing a required field/);
  assert.doesNotThrow(() => decodeMessage(registry, 'Parent', bytes, { checkRequired: false }));
  registry.clear();
  assert.equal(registry.hasExtensions, false);
});

test('required checks preserve the depth limit for omitted map message values', () => {
  const local = compileProtoFiles([parseProto(
    'syntax = "proto3"; message Parent { map<string, Child> children = 1; } message Child { string name = 1; }',
    'map.proto',
  )]);
  const bytes = Uint8Array.of(0x0a, 0x00);
  assert.throws(() => decodeMessage(local, 'Parent', bytes, { recursionLimit: 0 }), /recursion exceeds 0/);
  assert.doesNotThrow(() => decodeMessage(local, 'Parent', bytes, { recursionLimit: 1 }));
});

test('large schema graphs retain required checks when descriptors change', () => {
  const messages = Array.from({ length: 70 }, (_, index) =>
    `message M${index} { M${index + 1} child = 1; }`).join(' ');
  const local = compileProtoFiles([parseProto(
    `syntax = "proto3"; ${messages} message M70 { int32 id = 1; }`, 'chain.proto',
  )]);
  let value = {};
  for (let index = 0; index < 70; index++) value = { child: value };
  const bytes = encodeMessage(local, 'M0', value);
  assert.doesNotThrow(() => decodeMessage(local, 'M0', bytes));
  const original = local.messages.get('M70');
  const required = compileProtoFiles([parseProto(
    'syntax = "proto2"; message M70 { required int32 id = 1; }', 'required.proto',
  )]).messages.get('M70');
  local.messages.set('M70', required);
  assert.throws(() => decodeMessage(local, 'M0', bytes), /missing a required field/);
  local.messages.set('M70', original);
  assert.doesNotThrow(() => decodeMessage(local, 'M0', bytes));
});

test('nested readers preserve sibling boundaries when replaying registered extensions', () => {
  const local = compileProtoFiles([parseProto(
    'syntax = "proto3"; message Parent { int32 before = 1; Child first = 2;' +
      'repeated Child children = 3; int32 after = 4; } message Child { string name = 1; }',
    'parent.proto',
  )]);
  const legacy = compileProtoFiles([parseProto(
    'syntax = "proto2"; message Child { extensions 100 to 199; }' +
      'extend Child { optional int32 extra = 100; }', 'legacy.proto',
  )]);
  for (const [name, extension] of legacy.extensions) local.extensions.set(name, extension);
  const extension = [...legacy.extensions.values()][0];
  const bytes = Uint8Array.of(
    0xff, 0x08, 0x05, 0x12, 0x06, 0x0a, 0x01, 0x61, 0xa0, 0x06, 0x07,
    0x1a, 0x06, 0x0a, 0x01, 0x62, 0xa0, 0x06, 0x08, 0x20, 0x09, 0xff,
  ).subarray(1, -1);
  const decoded = decodeMessage(local, 'Parent', bytes);
  assert.equal(decoded.before, 5);
  assert.equal(decoded.after, 9);
  assert.equal(decoded.first.name, 'a');
  assert.equal(decoded.children[0].name, 'b');
  assert.equal(getExtensionValue(local, decoded.first, extension), 7);
  assert.equal(getExtensionValue(local, decoded.children[0], extension), 8);
  const generalSchema = asGeneral(local);
  assert.deepEqual(decodeMessage(local, 'Parent', bytes, { omitEmptyExtensions: false }),
    decodeMessage(generalSchema, 'Parent', bytes, { omitEmptyExtensions: false }));
  assert.throws(() => decodeMessage(local, 'Parent', Uint8Array.of(0x12, 0x03, 0x0a, 0x02, 0x61, 0x20, 0x09)),
    /Length-delimited field extends past the end/);
});

test('nested scalar messages preserve unknown groups and their recursion limits', () => {
  const local = compileProtoFiles([parseProto(
    'syntax = "proto3"; message Parent { Child child = 1; } message Child { string name = 1; }',
    'groups.proto',
  )]);
  const parent = local.messages.get('Parent');
  const generalSchema = asGeneral(local);
  const generalParent = generalSchema.messages.get('Parent');
  for (const bytes of [
    Uint8Array.of(0x0a, 0x02, 0x13, 0x14),
    Uint8Array.of(0x0a, 0x04, 0x13, 0x1b, 0x1c, 0x14),
    Uint8Array.of(0x0a, 0x02, 0x13, 0x1c),
  ]) {
    for (const recursionLimit of [0, 1, 2, 3, 10]) {
      const options = { recursionLimit, preserveUnknownFields: true };
      assert.deepEqual(outcome(parent, bytes, options, local), outcome(generalParent, bytes, options, generalSchema));
    }
  }
});

test('nested decoding respects recursion limits and required imported messages', () => {
  const local = compileProtoFiles([
    parseProto('syntax = "proto2"; package legacy; message Child { required int32 id = 1; }', 'legacy.proto'),
    parseProto('syntax = "proto3"; import "legacy.proto"; message Parent { legacy.Child child = 1; }', 'parent.proto'),
  ]);
  const parent = local.messages.get('Parent');
  const generalSchema = asGeneral(local);
  const generalParent = generalSchema.messages.get('Parent');
  for (const options of [{}, { checkRequired: false }, { recursionLimit: 0 }]) {
    assert.deepEqual(outcome(parent, Uint8Array.of(0x0a, 0), options, local),
      outcome(generalParent, Uint8Array.of(0x0a, 0), options, generalSchema));
  }
  let value = { text: 'end' };
  for (let index = 0; index < 40; index++) value = { child: { parent: value } };
  const bytes = encodeMessage(schema, descriptor, value);
  for (const recursionLimit of [0, 1, 39, 40, 79, 80, 100]) compare(bytes, { recursionLimit });
});

test('nested decoding handles the maximum supported recursion depth', () => {
  const local = compileProtoFiles([parseProto(
    'syntax = "proto3"; message Node { Node child = 1; }', 'depth.proto',
  )]);
  const node = local.messages.get('Node');
  let bytes = new Uint8Array();
  for (let depth = 1; depth <= 513; depth++) {
    const length = [];
    for (let value = bytes.length; ; value >>>= 7) {
      length.push((value & 127) | (value > 127 ? 128 : 0));
      if (value <= 127) break;
    }
    bytes = Uint8Array.from([10, ...length, ...bytes]);
    if (depth === 512) {
      let value = decodeMessage(local, node, bytes, { recursionLimit: 512 });
      let count = 0;
      while (value.child !== undefined) { value = value.child; count++; }
      assert.equal(count, depth);
    }
  }
  assert.throws(() => decodeMessage(local, node, bytes, { recursionLimit: 512 }), /recursion exceeds 512/);
});
