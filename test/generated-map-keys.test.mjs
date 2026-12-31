import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import {
  compileProtoFiles, decodeMessage, encodeMessage, generateTypeScript, parseMessageJson, parseMessageText,
  parseProto, stringifyMessageText, toJson, WireFormatError,
} from '../dist/index.js';

const keyTypes = ['string', 'bool', 'int32', 'uint32', 'sint32', 'fixed32', 'sfixed32',
  'int64', 'uint64', 'sint64', 'fixed64', 'sfixed64'];
const messageName = (type) => `Key${type[0].toUpperCase()}${type.slice(1)}`;
const outcome = (fn, value) => {
  try { return { value: fn(value) }; }
  catch (error) { return { error: [error.name, error.message] }; }
};

function keysFor(type) {
  if (type === 'string') { return ['', '__proto__', 'constructor', 'é', '東京', '🙂', '01', '1', '0', '-0', 'TRUE', 'false']; }
  if (type === 'bool') { return ['false', 'true']; }
  const unsigned = ['uint32', 'fixed32', 'uint64', 'fixed64'].includes(type);
  const wide = type.endsWith('64');
  const bounds = wide
    ? unsigned ? ['0', '1', '9223372036854775808', '18446744073709551615']
      : ['-9223372036854775808', '-1', '0', '1', '9223372036854775807']
    : unsigned ? ['0', '1', '2147483648', '4294967295']
      : ['-2147483648', '-1', '0', '1', '2147483647'];
  return wide ? [...bounds, '9007199254740992', '9007199254740993'] : bounds;
}

function invalidKeysFor(type) {
  if (type === 'string') { return []; }
  if (type === 'bool') { return ['', 'TRUE', 'no', '0', '1', ' false ']; }
  const signed = type.startsWith('s') || type.startsWith('int');
  const bits = type.endsWith('64') ? 64n : 32n;
  const limit = 1n << (signed ? bits - 1n : bits);
  return ['', '-0', '01', '-01', '+1', '0x10', ' 2 ', '1.0', '1e0', 'bad',
    String(signed ? -limit - 1n : -1n), String(limit)];
}

test('message writers reject keys that would overwrite a different entry', () => {
  const schema = compileProtoFiles([parseProto(`syntax = "proto3";
    message Maps { map<bool, string> flags = 1; map<int64, string> counts = 2; }
  `, 'collisions.proto')]);
  for (const value of [
    { flags: { false: 'keep', no: 'lost' } },
    { counts: { '1': 'keep', '01': 'lost' } },
    { counts: { '0': 'keep', '-0': 'lost' } },
    { counts: { '16': 'keep', '0x10': 'lost' } },
    { counts: { '1': 'keep', bad: 'invalid' } },
  ]) {
    assert.throws(() => encodeMessage(schema, 'Maps', value), WireFormatError);
    assert.throws(() => encodeMessage(schema, 'Maps', value, { deterministic: true }), WireFormatError);
    assert.throws(() => toJson(schema, 'Maps', value, { sortMapKeys: true }), WireFormatError);
    assert.throws(() => stringifyMessageText(schema, 'Maps', value), WireFormatError);
  }
  const parsed = parseMessageJson(schema, 'Maps', '{"counts":{"01":"first","1":"last","-0":"zero"}}');
  assert.deepEqual(toJson(schema, 'Maps', parsed), { counts: { 0: 'zero', 1: 'last' } });
});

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
    assert.deepEqual({ ...codec.decode(bytes).labels }, input.labels, type);
    assert.deepEqual(toJson(schema, fullName, input).labels, input.labels, type);
    const text = stringifyMessageText(schema, fullName, input);
    assert.deepEqual({ ...parseMessageText(schema, fullName, text).labels }, input.labels, type);
    assert.deepEqual(codec.decode(bytes), decodeMessage(schema, fullName, bytes), type);
    assert.deepEqual(codec.encode(codec.decode(bytes)), encodeMessage(schema, fullName, decodeMessage(schema, fullName, bytes)), type);
    const referenceDecode = (value) => decodeMessage(schema, fullName, value);
    for (let i = 0; i < 80; i++) {
      const mutated = new Uint8Array(bytes);
      mutated[random() % mutated.length] ^= 1 << (random() % 8);
      const sample = i % 3 ? mutated : mutated.slice(0, random() % mutated.length);
      assert.deepEqual(outcome(codec.decode, sample), outcome(referenceDecode, sample), `${type} mutation ${i}`);
    }
    for (const key of invalidKeysFor(type)) {
      const value = { labels: { [key]: 'x' } };
      const label = `${type} key ${JSON.stringify(key)}`;
      assert.throws(() => codec.encode(value), WireFormatError, label);
      assert.throws(() => encodeMessage(schema, fullName, value), WireFormatError, label);
      assert.throws(() => toJson(schema, fullName, value), WireFormatError, label);
      assert.throws(() => stringifyMessageText(schema, fullName, value), WireFormatError, label);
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
