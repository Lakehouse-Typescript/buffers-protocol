import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { compileProtoFiles, decodeMessage, encodeMessage, generateTypeScript, parseProto } from '../dist/index.js';

test('generated string maps match the runtime across scalar and message values', async (t) => {
  const types = ['string', 'bytes', 'bool', 'int32', 'uint32', 'sint32', 'fixed32', 'sfixed32',
    'int64', 'uint64', 'sint64', 'fixed64', 'sfixed64', 'float', 'double', 'Kind'];
  const source = `syntax = "proto3"; package maptest;
    enum Kind { NONE = 0; ONE = 1; }
    message Maps { ${types.map((type, i) => `map<string, ${type}> v${i} = ${i + 1};`).join('\n')} }
    message Envelope { string name = 1; Maps maps = 2; map<string, string> labels = 3;
      oneof choice { int32 number = 4; string text = 5; } }
    message Other { map<int64, string> values = 1; }
    message Child { string name = 1; Child next = 2; repeated int32 values = 3; }
    message MessageMap { map<string, Child> values = 1; map<string, Child> other = 2; }`;
  const schema = compileProtoFiles([parseProto(source, 'maps.proto')]);
  const generated = generateTypeScript(schema, { runtimeModule: fileURLToPath(new URL('../dist/runtime/index.js', import.meta.url)),
    schemaModule: fileURLToPath(new URL('../dist/index.js', import.meta.url)) })[0].content;
  assert.match(generated, /for \(const key of globalThis\.Object\.keys\(field\d+ as object\)\)/);
  assert.match(generated, /writeNested\(writer, \$\$write_Child, item as Child, depth \+ 1\)/);
  const dir = await mkdtemp(join(process.cwd(), '.generated-maps-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'maps.ts');
  await writeFile(file, generated);
  const program = ts.createProgram([file], { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext, strict: true, noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true, skipLibCheck: true, noEmit: true });
  assert.deepEqual(ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')), []);
  const js = ts.transpileModule(generated, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  const module = join(dir, 'maps.mjs'); await writeFile(module, js);
  const { Maps, Envelope, Other, MessageMap } = await import(pathToFileURL(module).href);
  let state = 0x5eedd00d;
  function random() { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return state >>> 0; }
  const wide = () => (BigInt(random()) << 32n) | BigInt(random());
  const keys = ['', '__proto__', 'constructor', '0', '12', 'é', '東京', '🙂', 'a'];
  const values = () => ['é🙂', Uint8Array.of(random() & 255, 0), Boolean(random() & 1), random() | 0,
    random(), random() | 0, random(), random() | 0, BigInt.asIntN(64, wide()), wide(),
    BigInt.asIntN(64, wide()), wide(), BigInt.asIntN(64, wide()), (random() - 0x80000000) / 17,
    (random() - 0x80000000) / 13, random() | 0];
  const outcome = (fn, value) => { try { return { value: fn(value) }; } catch (e) { return { error: [e.name, e.message] }; } };
  for (let i = 0; i < 500; i++) {
    const items = values(); const input = {};
    for (let j = 0; j < types.length; j++) input[`v${j}`] = Object.fromEntries([
      [keys[random() % keys.length], items[j]], [keys[random() % keys.length], items[j]],
    ]);
    const bytes = encodeMessage(schema, 'maptest.Maps', input);
    assert.deepEqual(Maps.encode(input), bytes);
    assert.deepEqual(Maps.decode(bytes), decodeMessage(schema, 'maptest.Maps', bytes));
    const nested = { name: 'test', maps: input, labels: { x: 'y' }, choice: { case: 'number', value: i } };
    const nestedBytes = encodeMessage(schema, 'maptest.Envelope', nested);
    assert.deepEqual(Envelope.encode(nested), nestedBytes);
    assert.deepEqual(Envelope.decode(nestedBytes), decodeMessage(schema, 'maptest.Envelope', nestedBytes));
    const mutated = new Uint8Array(bytes); mutated[random() % mutated.length] ^= 1 << (random() % 8);
    const cut = i % 3 ? mutated : mutated.slice(0, random() % mutated.length);
    assert.deepEqual(outcome(Maps.decode, cut), outcome((b) => decodeMessage(schema, 'maptest.Maps', b), cut));
  }
  const examples = [Uint8Array.of(10, 3, 10, 1, 97), Uint8Array.of(10, 3, 18, 1, 120),
    Uint8Array.of(10, 9, 10, 1, 97, 10, 1, 98, 18, 1, 120),
    Uint8Array.of(10, 5, 10, 1, 97, 24, 1), Uint8Array.of(10, 1, 8), Uint8Array.of(10, 4, 18, 2, 255, 255)];
  for (const bytes of examples) assert.deepEqual(outcome(Maps.decode, bytes),
    outcome((b) => decodeMessage(schema, 'maptest.Maps', b), bytes));
  const bad = [null, undefined, {}, [], 1, true, 'bad', Symbol('x'), 1n, NaN, Infinity, 1n << 64n, '\ud800'];
  for (const [index] of types.entries()) for (const value of bad) {
    const input = { [`v${index}`]: { key: value } };
    assert.deepEqual(outcome(Maps.encode, input), outcome((v) => encodeMessage(schema, 'maptest.Maps', v), input));
  }
  for (const input of [{}, { v0: null }, { v0: 'abc' }, { v0: [] },
    { v0: Object.fromEntries([['__proto__', 'x'], ['constructor', 'y'], ['', '']]) },
    { v0: { '\ud800': 'x' } }, { v0: { x: '\ud800' } }]) {
    assert.deepEqual(outcome(Maps.encode, input), outcome((v) => encodeMessage(schema, 'maptest.Maps', v), input));
  }
  for (let i = 0; i < 500; i++) {
    const child = { name: keys[random() % keys.length], values: [random() | 0, random() | 0],
      next: { name: String(i), values: [i] } };
    const input = { values: Object.fromEntries([[keys[random() % keys.length], child], ['x', child]]), other: { empty: {} } };
    const bytes = encodeMessage(schema, 'maptest.MessageMap', input);
    assert.deepEqual(MessageMap.encode(input), bytes);
    assert.deepEqual(MessageMap.decode(bytes), decodeMessage(schema, 'maptest.MessageMap', bytes));
    const mutated = new Uint8Array(bytes); mutated[random() % mutated.length] ^= 1 << (random() % 8);
    assert.deepEqual(outcome(MessageMap.decode, mutated), outcome((b) => decodeMessage(schema, 'maptest.MessageMap', b), mutated));
  }
  for (const bytes of [Uint8Array.of(10, 0), Uint8Array.of(10, 3, 10, 1, 97),
    Uint8Array.of(10, 5, 18, 3, 10, 1, 120),
    Uint8Array.of(10, 13, 10, 1, 97, 18, 3, 10, 1, 120, 18, 3, 10, 1, 121),
    Uint8Array.of(10, 7, 18, 3, 10, 1, 120, 24, 1)]) {
    assert.deepEqual(outcome(MessageMap.decode, bytes), outcome((b) => decodeMessage(schema, 'maptest.MessageMap', b), bytes));
  }
  const cycle = { name: 'cycle' }; cycle.next = cycle;
  for (const value of [null, undefined, 1, [], 'bad', cycle]) {
    const input = { values: { key: value } };
    assert.deepEqual(outcome(MessageMap.encode, input), outcome((v) => encodeMessage(schema, 'maptest.MessageMap', v), input));
  }
  for (const [api, name, value] of [[Other, 'maptest.Other', { values: { '123': 'x' } }],
    [MessageMap, 'maptest.MessageMap', { values: { x: { name: 'a' } } }]]) {
    const bytes = encodeMessage(schema, name, value);
    assert.deepEqual(api.encode(value), bytes);
    assert.deepEqual(api.decode(bytes), decodeMessage(schema, name, bytes));
  }
});

test('generated message maps use imported descriptors and preserve merged entries', async (t) => {
  const schema = compileProtoFiles([
    parseProto('syntax = "proto2"; package dep; message Child { required string name = 1; optional int32 count = 2; }', 'dep.proto'),
    parseProto('syntax = "proto3"; package root; import "dep.proto"; message Root { map<string, dep.Child> children = 1; }', 'root.proto'),
  ]);
  const runtimeModule = fileURLToPath(new URL('../dist/runtime/index.js', import.meta.url));
  const schemaModule = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  const generated = generateTypeScript(schema, { runtimeModule, schemaModule });
  const root = generated.find((file) => file.name === 'root_pb.ts');
  assert.match(root.content, /writeNestedMessage\(writer, "dep\.Child"/);
  assert.match(root.content, /readNestedMessage\(reader, "dep\.Child"/);
  const dir = await mkdtemp(join(process.cwd(), '.generated-map-import-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const file of generated) await writeFile(join(dir, file.name), file.content);
  const program = ts.createProgram(generated.map((file) => join(dir, file.name)), {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, skipLibCheck: true, noEmit: true,
  });
  assert.deepEqual(ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')), []);
  const output = join(dir, 'root.mjs');
  await writeFile(output, ts.transpileModule(root.content, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
  } }).outputText);
  const { Root } = await import(pathToFileURL(output).href);
  const value = { children: Object.fromEntries([['__proto__', { name: 'a', count: 1 }], ['', { name: 'b' }]]) };
  const bytes = encodeMessage(schema, 'root.Root', value);
  assert.deepEqual(Root.encode(value), bytes);
  assert.deepEqual(Root.decode(bytes), decodeMessage(schema, 'root.Root', bytes));
  const merged = Uint8Array.of(10, 12, 10, 1, 97, 18, 3, 10, 1, 120, 18, 2, 16, 7);
  assert.deepEqual(Root.decode(merged), decodeMessage(schema, 'root.Root', merged));
  assert.throws(() => Root.encode({ children: { x: { count: 1 } } }));
});
