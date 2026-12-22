import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { compileProtoFiles, decodeMessage, encodeMessage, generateTypeScript, parseProto } from '../dist/index.js';

const keyTypes = ['string', 'bool', 'int32', 'uint32', 'sint32', 'fixed32', 'sfixed32',
  'int64', 'uint64', 'sint64', 'fixed64', 'sfixed64'];
const messageName = (type) => `Key${type[0].toUpperCase()}${type.slice(1)}`;
const outcome = (fn, value) => {
  try { return { value: fn(value) }; }
  catch (error) { return { error: [error.name, error.message] }; }
};

function keysFor(type) {
  if (type === 'string') return ['', '__proto__', 'constructor', 'é', '東京', '🙂'];
  if (type === 'bool') return ['false', 'true', '', 'TRUE', '0', '1'];
  const unsigned = ['uint32', 'fixed32', 'uint64', 'fixed64'].includes(type);
  const wide = type.endsWith('64');
  const bounds = wide
    ? unsigned ? ['0', '1', '9223372036854775808', '18446744073709551615']
      : ['-9223372036854775808', '-1', '0', '1', '9223372036854775807']
    : unsigned ? ['0', '1', '2147483648', '4294967295']
      : ['-2147483648', '-1', '0', '1', '2147483647'];
  return [...bounds, '', '-0', '01', '0x10', ' 2 '];
}

test('generated maps support every legal key type and match the runtime', async (t) => {
  const source = `syntax = "proto3"; package mapkeys;
    enum Kind { NONE = 0; FIRST = 1; }
    message Child { string name = 1; int32 count = 2; }
    ${keyTypes.map((type) => `message ${messageName(type)} {
      map<${type}, string> labels = 1; map<${type}, int64> counts = 2;
      map<${type}, Kind> kinds = 3; map<${type}, Child> children = 4;
    }`).join('\n')}`;
  const schema = compileProtoFiles([parseProto(source, 'keys.proto')]);
  const generated = generateTypeScript(schema, {
    runtimeModule: fileURLToPath(new URL('../dist/runtime/index.js', import.meta.url)),
    schemaModule: fileURLToPath(new URL('../dist/index.js', import.meta.url)),
  })[0].content;
  for (const type of keyTypes) assert.ok(generated.includes(`function $$read_${messageName(type)}(`), type);
  const dir = await mkdtemp(join(process.cwd(), '.generated-map-keys-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'keys.ts');
  await writeFile(file, generated);
  const program = ts.createProgram([file], { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext, strict: true, noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true, skipLibCheck: true, noEmit: true });
  assert.deepEqual(ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')), []);
  const output = join(dir, 'keys.mjs');
  await writeFile(output, ts.transpileModule(generated, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
  } }).outputText);
  const api = await import(pathToFileURL(output).href);
  let state = 0x5eedd00d;
  const random = () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return state >>> 0; };
  for (const type of keyTypes) {
    const name = messageName(type);
    const fullName = `mapkeys.${name}`;
    const codec = api[name];
    const keys = keysFor(type);
    const entries = (value) => Object.fromEntries(keys.map((key, index) => [key, value(index)]));
    const input = { labels: entries((i) => `value-${i}`), counts: entries((i) => -(1n << 63n) + BigInt(i)),
      kinds: entries((i) => i % 3), children: entries((i) => ({ name: `child-${i}`, count: i })) };
    const bytes = encodeMessage(schema, fullName, input);
    assert.deepEqual(codec.encode(input), bytes, type);
    assert.deepEqual(codec.decode(bytes), decodeMessage(schema, fullName, bytes), type);
    assert.deepEqual(codec.encode(codec.decode(bytes)), encodeMessage(schema, fullName, decodeMessage(schema, fullName, bytes)), type);
    const referenceDecode = (value) => decodeMessage(schema, fullName, value);
    for (let i = 0; i < 80; i++) {
      const mutated = new Uint8Array(bytes);
      mutated[random() % mutated.length] ^= 1 << (random() % 8);
      const sample = i % 3 ? mutated : mutated.slice(0, random() % mutated.length);
      assert.deepEqual(outcome(codec.decode, sample), outcome(referenceDecode, sample), `${type} mutation ${i}`);
    }
    for (const key of ['bad', '1.5', '-1', '4294967296', '18446744073709551616', '\ud800']) {
      const value = { labels: Object.fromEntries([[key, 'x']]) };
      assert.deepEqual(outcome(codec.encode, value), outcome((v) => encodeMessage(schema, fullName, v), value), `${type} key ${key}`);
    }
    for (const sample of [Uint8Array.of(10, 0), Uint8Array.of(18, 0), Uint8Array.of(34, 0),
      Uint8Array.of(34, 9, 18, 3, 10, 1, 120, 18, 2, 16, 7), Uint8Array.of(10, 3, 24, 1, 0)]) {
      assert.deepEqual(outcome(codec.decode, sample), outcome(referenceDecode, sample), `${type} default or merged entry`);
    }
  }
});
