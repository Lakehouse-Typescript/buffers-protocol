import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import {
  compileProtoFiles, decodeMessage, defaultRegistry, encodeMessage, generateTypeScript, parseProto,
} from '../dist/index.js';

test('generated oneof decoding preserves presence, merging and wire errors', async (t) => {
  const schema = compileProtoFiles([
    parseProto('syntax = "proto3"; package choices; message External { string name = 1; repeated int32 values = 2; }', 'external.proto'),
    parseProto('syntax = "proto2"; package choices; message Required { required string a = 1; required string b = 2; }', 'legacy.proto'),
    parseProto(`syntax = "proto3"; package choices; import "external.proto"; import "legacy.proto";
      enum Shade { SHADE_UNSPECIFIED = 0; LIGHT = 1; }
      message Choice {
        oneof first_choice {
          string text = 1; int32 count = 2; bool enabled = 3; bytes data = 4; Shade shade = 5;
          Choice child = 6; External external = 7; Required required = 8;
        }
        oneof second_choice { sint64 offset = 9; double ratio = 10; Choice branch = 11; }
        string label = 12;
        repeated int32 values = 13;
        oneof numbers {
          int64 signed_wide = 14; uint64 unsigned_wide = 15; sint32 zigzag = 16;
          uint32 unsigned = 17; fixed32 fixed = 18; sfixed32 signed_fixed = 19;
          fixed64 wide_fixed = 20; sfixed64 signed_wide_fixed = 21; float short_float = 22;
        }
      }
    `, 'choice.proto'),
  ]);
  const directory = await mkdtemp(join(process.cwd(), '.generated-oneof-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runtimeModule = fileURLToPath(new URL('../dist/runtime/index.js', import.meta.url));
  const schemaModule = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  const files = generateTypeScript(schema, { runtimeModule, schemaModule });
  for (const file of files) await writeFile(join(directory, file.name), file.content);
  const program = ts.createProgram(files.map((file) => join(directory, file.name)), {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, skipLibCheck: true, noEmit: true,
  });
  assert.deepEqual(ts.getPreEmitDiagnostics(program).map((item) =>
    ts.flattenDiagnosticMessageText(item.messageText, '\n')), []);
  const source = files.find((file) => file.name === 'choice_pb.ts').content;
  assert.match(source, /value\["firstChoice"\]\?\.case === "child"/);
  assert.match(source, /case: "enabled", value: reader\.readBoolean\(\)/);
  const javascript = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
  } }).outputText;
  const path = join(directory, 'choice.mjs');
  await writeFile(path, javascript);
  const { Choice } = await import(pathToFileURL(path).href);
  const encode = (value, options) => encodeMessage(schema, 'choices.Choice', value, options);
  const decode = (bytes) => decodeMessage(schema, 'choices.Choice', bytes);
  const concat = (...parts) => Uint8Array.from(Buffer.concat(parts.map((part) => Buffer.from(part))));
  const outcome = (fn, input) => {
    try { return { value: fn(input) }; }
    catch (error) { return { error: [error.name, error.message] }; }
  };
  const first = (name, value) => ({ firstChoice: { case: name, value } });
  const second = (name, value) => ({ secondChoice: { case: name, value } });
  const values = [
    {}, first('text', ''), first('count', 0), first('enabled', false),
    first('data', new Uint8Array()), first('shade', 0), first('shade', 12345),
    first('child', first('text', 'nested')), first('external', { name: 'remote', values: [1, 2] }),
    first('required', { a: 'a', b: 'b' }), second('offset', 0n), second('ratio', -0),
    { ...first('count', -1), ...second('branch', first('enabled', true)), label: 'both', values: [0, -1] },
  ];
  for (const value of values) {
    const bytes = encode(value);
    assert.deepEqual(Choice.encode(value), bytes);
    assert.deepEqual(Choice.decode(bytes), decode(bytes));
  }
  for (const [name, value] of [
    ['signedWide', -(1n << 63n)], ['unsignedWide', (1n << 64n) - 1n], ['zigzag', -2147483648],
    ['unsigned', 0xffffffff], ['fixed', 0], ['signedFixed', -1], ['wideFixed', (1n << 64n) - 1n],
    ['signedWideFixed', -(1n << 63n)], ['shortFloat', -0], ['shortFloat', 1.25],
  ]) {
    const input = { numbers: { case: name, value } };
    assert.deepEqual(Choice.encode(input), encode(input));
    assert.deepEqual(Choice.decode(encode(input)), decode(encode(input)));
  }
  for (const value of [
    { firstChoice: null }, { firstChoice: {} }, first('missing', 1), first('text', null),
    first('text', 42), first('count', 2 ** 31), first('enabled', 1), first('data', [1]),
    first('shade', 2 ** 31), first('child', []), first('external', 1), first('required', {}),
    second('offset', 1n << 63n), second('ratio', 'bad'), { firstChoice: 'text' },
  ]) assert.deepEqual(outcome(Choice.encode, value), outcome(encode, value));
  const changingChoice = () => {
    let reads = 0;
    const value = { get firstChoice() {
      return [{ case: 'count', value: 7 }, { case: 'text', value: 'changed' }][reads++ % 2];
    }, label: 'label' };
    return { value, reads: () => reads };
  };
  // The required check reads the selection first, then the writer reads it once and cannot mix two selections.
  const changing = changingChoice();
  assert.deepEqual(Choice.encode(changing.value), encode({ ...first('text', 'changed'), label: 'label' }));
  assert.equal(changing.reads(), 2);
  const a = encode(first('child', { label: 'first', values: [1] }));
  const b = encode(first('child', { ...first('count', 2), values: [2] }));
  const switchCase = encode(first('text', ''));
  const scalar = encode(first('enabled', false));
  const partialA = encode(first('required', { a: 'a' }), { checkRequired: false });
  const partialB = encode(first('required', { b: 'b' }), { checkRequired: false });
  for (const bytes of [
    concat(a, b), concat(a, switchCase, b), concat(switchCase, scalar, switchCase),
    concat(partialA, partialB), partialA, concat(a, Uint8Array.of(0xa0, 0x06, 1)),
    Uint8Array.of(0x30, 1), Uint8Array.of(0x32, 2, 0x0a, 2),
  ]) assert.deepEqual(outcome(Choice.decode, bytes), outcome(decode, bytes));
  const merged = Choice.decode(concat(a, b)).firstChoice.value;
  assert.equal(merged.label, 'first');
  assert.deepEqual(merged.values, [1, 2]);
  const storage = encode(first('data', Uint8Array.of(1, 2, 3)));
  const decoded = Choice.decode(storage);
  storage.fill(0);
  assert.deepEqual(decoded.firstChoice.value, Uint8Array.of(1, 2, 3));

  let state = 0x91e10da5;
  const random = () => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return state >>> 0;
  };
  const choice = (depth = 0) => {
    const options = [
      () => first('text', ['', 'é', '東京', 'hello'][random() % 4]),
      () => first('count', random() | 0), () => first('enabled', Boolean(random() & 1)),
      () => first('data', Uint8Array.from({ length: random() % 8 }, () => random() & 255)),
      () => first('shade', random() | 0),
      () => first('external', { name: String(random()), values: [random() | 0] }),
      () => second('offset', BigInt.asIntN(64, (BigInt(random()) << 32n) | BigInt(random()))),
      () => second('ratio', (random() - 0x80000000) / 7),
    ];
    if (depth < 2) options.push(() => first('child', choice(depth + 1)), () => second('branch', choice(depth + 1)));
    return { ...options[random() % options.length](), label: String(random()), values: [random() | 0] };
  };
  for (let index = 0; index < 3000; index++) {
    const value = choice();
    const bytes = encode(value);
    assert.deepEqual(Choice.encode(value), bytes, 'encode ' + index);
    assert.deepEqual(Choice.decode(bytes), decode(bytes), 'valid ' + index);
    const mutated = new Uint8Array(bytes);
    mutated[random() % mutated.length] ^= 1 << (random() % 8);
    const input = random() & 1 ? mutated : mutated.slice(0, random() % mutated.length);
    assert.deepEqual(outcome(Choice.decode, input), outcome(decode, input), 'mutated ' + index);
  }
  const descriptor = defaultRegistry.messages.get('choices.Choice');
  const shade = defaultRegistry.enums.get('choices.Shade');
  try {
    defaultRegistry.messages.set('choices.Choice', { ...descriptor });
    const bytes = encode(first('shade', 123));
    assert.deepEqual(Choice.decode(bytes), decodeMessage(defaultRegistry, 'choices.Choice', bytes));
    defaultRegistry.messages.set('choices.Choice', descriptor);
    defaultRegistry.enums.set('choices.Shade', { ...shade, open: false });
    assert.deepEqual(Choice.decode(bytes), decodeMessage(defaultRegistry, 'choices.Choice', bytes));
  } finally {
    defaultRegistry.messages.set('choices.Choice', descriptor);
    defaultRegistry.enums.set('choices.Shade', shade);
  }
});
