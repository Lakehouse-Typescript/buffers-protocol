import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import ts from 'typescript';
import { compileProtoFiles, decodeMessage, defaultRegistry, encodeMessage, generateTypeScript, parseProto, unknownFieldsSymbol } from '../dist/index.js';

const execute = promisify(execFile);
const runtime = fileURLToPath(new URL('../dist/runtime/index.js', import.meta.url));
const schemaModule = fileURLToPath(new URL('../dist/index.js', import.meta.url));

test('generated scalar codecs match the general codec', async (t) => {
  const schema = compileProtoFiles([parseProto(`syntax = "proto3"; package binarytest;
    message Scalars {
      double double_value = 1; float float_value = 2; int32 int32_value = 3; int64 int64_value = 4;
      uint32 uint32_value = 5; uint64 uint64_value = 6; sint32 sint32_value = 7; sint64 sint64_value = 8;
      fixed32 fixed32_value = 9; fixed64 fixed64_value = 10; sfixed32 sfixed32_value = 11;
      sfixed64 sfixed64_value = 12; bool bool_value = 13; string string_value = 14; bytes bytes_value = 15;
      repeated sint32 packed = 16; repeated fixed64 unpacked = 17 [packed = false];
      repeated string strings = 18; repeated bytes blobs = 19;
    }
    message PackedNumbers {
      repeated float f = 1; repeated double d = 2; repeated fixed32 u = 3;
      repeated sfixed32 i = 4; repeated fixed64 big = 5; repeated sfixed64 signed = 6;
    }
    message Optional { optional string value = 1; }
    message Nested { Scalars value = 1; }
    message Choice { oneof choice { string text = 1; bytes raw = 2; } }
    enum Color { COLOR_UNSPECIFIED = 0; RED = 1; BLUE = 2; }
    message Enums { Color color = 1; repeated Color colors = 2; repeated Color raw = 3 [packed = false]; }
  `, 'binary.proto')]);
  const options = { runtimeModule: runtime, schemaModule, fastBinary: true };
  const source = generateTypeScript(schema, options)[0].content;
  assert.match(source, /\$\$protobuf_runtime\.decodeWith/);
  assert.match(source, /\$\$protobuf_runtime\.encodeWith/);
  assert.match(generateTypeScript(schema, { runtimeModule: runtime, schemaModule })[0].content, /\$\$protobuf_runtime\.decodeWith/);
  assert.doesNotMatch(generateTypeScript(schema, { runtimeModule: runtime, schemaModule, fastBinary: false })[0].content, /\$\$protobuf_runtime\.decodeWith/);
  const root = await mkdtemp(join(process.cwd(), '.generated-binary-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'binary_pb.ts');
  await writeFile(file, source);
  const program = ts.createProgram([file], { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext, strict: true, skipLibCheck: true, noEmit: true });
  assert.deepEqual(ts.getPreEmitDiagnostics(program).map((item) => ts.flattenDiagnosticMessageText(item.messageText, '\n')), []);
  const javascript = ts.transpileModule(await readFile(file, 'utf8'), { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
  } }).outputText;
  const output = join(root, 'binary_pb.js');
  await writeFile(output, javascript);
  const generated = await import(pathToFileURL(output).href);
  const numbers = { f: [-0, 1.5, Infinity], d: [Number.MIN_VALUE, -Infinity, NaN],
    u: [0, 0xffffffff], i: [-2147483648, 2147483647], big: [0n, (1n << 64n) - 1n], signed: [-(1n << 63n), 1n] };
  const block = encodeMessage(schema, 'binarytest.PackedNumbers', numbers);
  assert.deepEqual(generated.PackedNumbers.encode(numbers), block);
  // Start off alignment, interleave an empty segment and an unpacked zero, then repeat every segment.
  const packedSegments = Uint8Array.of(0, ...block, 10, 0, 13, 0, 0, 0, 0, ...block).subarray(1);
  for (const decode of [generated.PackedNumbers.decode, (bytes) => decodeMessage(schema, 'binarytest.PackedNumbers', bytes)]) {
    const actual = decode(packedSegments);
    for (const [key, values] of Object.entries(numbers)) {
      assert.deepEqual(actual[key], [...values, ...(key === 'f' ? [0] : []), ...values]);
    }
    for (const [index, type] of ['float', 'double', 'fixed32', 'sfixed32', 'fixed64', 'sfixed64'].entries()) {
      // The next valid field must not be used to complete a partial element.
      assert.throws(() => decode(Uint8Array.of(index * 8 + 10, 1, 0, 13, 0, 0, 0, 0)), new RegExp('Truncated ' + type));
    }
  }
  for (const value of ['\ufeff', '\ufeffhello', '\ufeff\ufeffhello', 'hello\ufeffworld']) {
    const bytes = encodeMessage(schema, 'binarytest.Scalars', { stringValue: value, strings: [value] });
    const decoded = generated.Scalars.decode(bytes);
    assert.equal(decoded.stringValue, value);
    assert.deepEqual(decoded.strings, [value]);
    assert.deepEqual(generated.Scalars.encode(decoded), bytes);
  }
  const input = { doubleValue: -0, floatValue: 1.25, int32Value: -2147483648, int64Value: -(1n << 63n),
    uint32Value: 0xffffffff, uint64Value: (1n << 64n) - 1n, sint32Value: -123456, sint64Value: -(1n << 63n),
    fixed32Value: 0xdeadbeef, fixed64Value: 0xfedcba9876543210n, sfixed32Value: -123, sfixed64Value: -987654321n,
    boolValue: true, stringValue: 'こんにちは', bytesValue: Uint8Array.of(0, 255), packed: [-1, 0, 1, 123456],
    unpacked: [0n, 1n, (1n << 64n) - 1n], strings: ['', 'hello'], blobs: [Uint8Array.of(1), Uint8Array.of()] };
  for (const value of [{}, input]) {
    const bytes = encodeMessage(schema, 'binarytest.Scalars', value);
    assert.deepEqual(generated.Scalars.encode(value), bytes);
    assert.deepEqual(generated.Scalars.decode(bytes), decodeMessage(schema, 'binarytest.Scalars', bytes));
    const withUnknown = Uint8Array.from([...bytes, 0xc0, 0x0c, 1]);
    const decoded = generated.Scalars.decode(withUnknown);
    assert.deepEqual(decoded, decodeMessage(schema, 'binarytest.Scalars', withUnknown));
    assert.equal(decoded[unknownFieldsSymbol].length, 1);
    assert.deepEqual(generated.Scalars.encode(decoded), encodeMessage(schema, 'binarytest.Scalars', decoded));
    assert.deepEqual(generated.Scalars.encode(generated.Scalars.create(value)), bytes);
  }
  for (const unknown of [false, true]) {
    const bytes = generated.Scalars.encode({ bytesValue: Uint8Array.of(1, 2) });
    const input = Buffer.from(unknown ? [...bytes, 0xc0, 0x0c, 1] : bytes);
    const decoded = generated.Scalars.decode(input);
    input.fill(0);
    assert.deepEqual(decoded.bytesValue, Uint8Array.of(1, 2));
    if (unknown) assert.deepEqual(decoded[unknownFieldsSymbol], [Uint8Array.of(0xc0, 0x0c, 1)]);
  }
  let state = 0x9e3779b9;
  const random = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
  const wide = () => (BigInt(random()) << 32n) | BigInt(random());
  for (let i = 0; i < 300; i++) {
    const value = { doubleValue: (random() - 0x80000000) / 37, floatValue: (random() - 0x80000000) / 101,
      int32Value: random() | 0, int64Value: BigInt.asIntN(64, wide()), uint32Value: random(), uint64Value: wide(),
      sint32Value: random() | 0, sint64Value: BigInt.asIntN(64, wide()), fixed32Value: random(), fixed64Value: wide(),
      sfixed32Value: random() | 0, sfixed64Value: BigInt.asIntN(64, wide()), boolValue: (random() & 1) !== 0,
      stringValue: ['hello', 'é', '東京', '🙂'][random() % 4], bytesValue: Uint8Array.of(random() & 255, random() & 255),
      packed: [random() | 0, random() | 0], unpacked: [wide(), wide()] };
    const bytes = encodeMessage(schema, 'binarytest.Scalars', value);
    assert.deepEqual(generated.Scalars.encode(value), bytes);
    assert.deepEqual(generated.Scalars.decode(bytes), decodeMessage(schema, 'binarytest.Scalars', bytes));
  }
  const mixed = Uint8Array.of(0x80, 1, 1, 0x82, 1, 2, 1, 2, 0x8a, 1, 8, ...Array(8).fill(0));
  assert.deepEqual(generated.Scalars.decode(mixed), decodeMessage(schema, 'binarytest.Scalars', mixed));
  const outcome = (decode, bytes) => {
    try { return { value: decode(bytes) }; }
    catch (error) { return { error: [error.name, error.message] }; }
  };
  for (const value of [null, [], { int32Value: 2 ** 31 }, { uint32Value: -1 }, { int64Value: 1n << 63n },
    { uint64Value: -1n }, { boolValue: 1 }, { stringValue: '\ud800' }, { bytesValue: [1] },
    { packed: [1, 'bad'] }, { unpacked: 'bad' }, { $extensions: null }, Object.create({ int32Value: 7 })]) {
    assert.deepEqual(outcome(generated.Scalars.encode, value), outcome((item) => encodeMessage(schema, 'binarytest.Scalars', item), value));
  }
  for (const field of ['doubleValue', 'floatValue', 'int32Value', 'int64Value', 'uint32Value', 'uint64Value',
    'sint32Value', 'sint64Value', 'fixed32Value', 'fixed64Value', 'sfixed32Value', 'sfixed64Value',
    'boolValue', 'stringValue', 'bytesValue']) {
    for (const item of [undefined, null, {}, [], 'bad', 1, -1, 2 ** 32, NaN, Infinity, 1n, -1n, 1n << 64n, Symbol('bad')]) {
      const value = { [field]: item };
      assert.deepEqual(outcome(generated.Scalars.encode, value), outcome((input) => encodeMessage(schema, 'binarytest.Scalars', input), value));
    }
  }
  let reads = 0;
  const accessor = Object.defineProperty({}, 'int32Value', { get() { reads++; return 7; } });
  const encodedAccessor = generated.Scalars.encode(accessor);
  assert.equal(reads, 1);
  assert.deepEqual(encodedAccessor, encodeMessage(schema, 'binarytest.Scalars', { int32Value: 7 }));
  for (const encode of [generated.Scalars.encode, (value) => encodeMessage(schema, 'binarytest.Scalars', value)]) {
    let itemReads = 0, fieldReads = 0;
    const packed = Object.defineProperty([], 0, { get() { itemReads++; return 7; }, configurable: true });
    const value = Object.defineProperty({ packed }, 'strings', { get() { fieldReads++; return []; } });
    encode(value);
    assert.equal(itemReads, 1);
    assert.equal(fieldReads, 1);
  }
  for (const encode of [generated.Scalars.encode, (value) => encodeMessage(schema, 'binarytest.Scalars', value)]) {
    let itemReads = 0;
    const packed = Object.defineProperty([], 0, { get() { itemReads++; return 7; }, configurable: true });
    assert.throws(() => encode({ packed, strings: [123] }), /Field strings must be a string/);
    assert.equal(itemReads, 1);
  }
  const extensionReads = (encode) => {
    let reads = 0;
    const value = generated.Scalars.create({});
    Object.defineProperty(value.$extensions, 'size', { get() { reads++; return 0; } });
    encode(value);
    return reads;
  };
  assert.ok(extensionReads(generated.Scalars.encode) <= extensionReads((value) => encodeMessage(schema, 'binarytest.Scalars', value)));
  const changingValue = (invalidExtension = false) => {
    const value = { packed: [] };
    Object.defineProperty(value.packed, 0, { get() {
      value.strings = ['updated'];
      value[unknownFieldsSymbol] = [Uint8Array.of(0xc0, 0x0c, 1)];
      if (invalidExtension) value.$extensions = null;
      return 7;
    } });
    return value;
  };
  for (const invalidExtension of [false, true]) {
    assert.deepEqual(outcome(generated.Scalars.encode, changingValue(invalidExtension)),
      outcome((value) => encodeMessage(schema, 'binarytest.Scalars', value), changingValue(invalidExtension)));
  }
  for (const value of [{ doubleValue: -0, floatValue: NaN }, { doubleValue: Infinity, floatValue: -Infinity }]) {
    assert.deepEqual(generated.Scalars.encode(value), encodeMessage(schema, 'binarytest.Scalars', value));
  }
  for (const value of [{}, { color: 0, colors: [], raw: [] },
    { color: 99, colors: [0, 1, 99, -1, -2147483648, 2147483647], raw: [2, 99, -1] }]) {
    const bytes = encodeMessage(schema, 'binarytest.Enums', value);
    assert.deepEqual(generated.Enums.encode(value), bytes);
    assert.deepEqual(generated.Enums.decode(bytes), decodeMessage(schema, 'binarytest.Enums', bytes));
  }
  for (const value of [{ color: 2 ** 31 }, { colors: [1, 'bad'] }, { raw: [1, -2147483649] }]) {
    assert.deepEqual(outcome(generated.Enums.encode, value), outcome((item) => encodeMessage(schema, 'binarytest.Enums', item), value));
  }
  const color = defaultRegistry.enums.get('binarytest.Color');
  try {
    defaultRegistry.enums.set('binarytest.Color', { ...color, open: false });
    const bytes = encodeMessage(defaultRegistry, 'binarytest.Enums', { color: 99, colors: [1, 99] });
    assert.deepEqual(generated.Enums.decode(bytes), decodeMessage(defaultRegistry, 'binarytest.Enums', bytes));
    assert.deepEqual(generated.Enums.encode({ color: 99, colors: [1, 99] }), bytes);
    defaultRegistry.enums.set('binarytest.Color', { ...color, values: new Map([['RED', 1], ['COLOR_UNSPECIFIED', 0]]) });
    assert.deepEqual(generated.Enums.decode(new Uint8Array()), decodeMessage(defaultRegistry, 'binarytest.Enums', new Uint8Array()));
    assert.deepEqual(generated.Enums.encode({ color: 1 }), encodeMessage(defaultRegistry, 'binarytest.Enums', { color: 1 }));
  } finally { defaultRegistry.enums.set('binarytest.Color', color); }
  for (let i = 0; i < 1000; i++) {
    const bytes = Uint8Array.from({ length: random() % 32 }, () => random() & 255);
    assert.deepEqual(outcome(generated.Scalars.decode, bytes), outcome((value) => decodeMessage(schema, 'binarytest.Scalars', value), bytes));
  }
  for (const bytes of [Uint8Array.of(0), Uint8Array.of(0x72, 1, 0xff),
    Uint8Array.of(0x82, 1, 1, 0x80), Uint8Array.of(0x08, ...Array(10).fill(0x80)),
    new Uint8Array(64 * 1024 * 1024 + 1)]) {
    let expected;
    try { decodeMessage(schema, 'binarytest.Scalars', bytes); } catch (error) { expected = error; }
    assert.ok(expected);
    assert.throws(() => generated.Scalars.decode(bytes), { name: expected.name, message: expected.message });
  }
  // A field written with another wire type stays as an unknown field.
  const mistyped = generated.Scalars.decode(Uint8Array.of(0x0a, 0));
  assert.deepEqual(mistyped, decodeMessage(schema, 'binarytest.Scalars', Uint8Array.of(0x0a, 0)));
  assert.deepEqual(mistyped[unknownFieldsSymbol], [Uint8Array.of(0x0a, 0)]);
  const descriptor = defaultRegistry.messages.get('binarytest.Scalars');
  try {
    defaultRegistry.messages.set('binarytest.Scalars', { ...descriptor });
    const bytes = encodeMessage(schema, 'binarytest.Scalars', input);
    assert.deepEqual(generated.Scalars.encode(input), bytes);
    assert.deepEqual(generated.Scalars.decode(bytes), decodeMessage(schema, 'binarytest.Scalars', bytes));
  } finally { defaultRegistry.messages.set('binarytest.Scalars', descriptor); }
  for (const name of ['Optional', 'Nested', 'Choice']) {
    assert.deepEqual(generated[name].decode(new Uint8Array()), decodeMessage(schema, 'binarytest.' + name, new Uint8Array()));
  }
});

test('the CLI enables binary codecs by default and accepts an override', async (t) => {
  const root = await mkdtemp(join(process.cwd(), '.generated-binary-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'sample.proto'), 'syntax = "proto3"; message Sample { string value = 1; }');
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  await execute(process.execPath, [cli, 'generate', '-I', root, '-o', root, join(root, 'sample.proto')]);
  assert.match(await readFile(join(root, 'sample_pb.ts'), 'utf8'), /\$\$protobuf_runtime\.decodeWith/);
  await execute(process.execPath, [cli, 'generate', '--fast-binary', '-I', root, '-o', root, join(root, 'sample.proto')]);
  assert.match(await readFile(join(root, 'sample_pb.ts'), 'utf8'), /\$\$protobuf_runtime\.decodeWith/);
  await execute(process.execPath, [cli, 'generate', '--fast-binary=false', '-I', root, '-o', root, join(root, 'sample.proto')]);
  assert.doesNotMatch(await readFile(join(root, 'sample_pb.ts'), 'utf8'), /\$\$protobuf_runtime\.decodeWith/);
  await assert.rejects(execute(process.execPath, [cli, 'generate', '--fast-binary=invalid', join(root, 'sample.proto')]), /expects true or false/);
});
