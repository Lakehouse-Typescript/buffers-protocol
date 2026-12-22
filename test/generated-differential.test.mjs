import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { compileProtoFiles, decodeMessage, encodeMessage, generateTypeScript, parseProto } from '../dist/index.js';

test('default generated codecs match the standard codec on varied and mutated inputs', async (t) => {
  const source = [
    'syntax = "proto3"; package differential;',
    'enum Kind { NONE = 0; ONE = 1; TWO = 2; }',
    'message Root { repeated Leaf leaves = 7; bytes bytes = 1; string name = 2; Leaf leaf = 3;',
    '  repeated sint32 nums = 4; Kind kind = 5; repeated Kind kinds = 6; }',
    'message Leaf { int64 id = 1; bool active = 2; float value = 3; double score = 4;',
    '  string text = 5; bytes data = 6; Leaf child = 7; }',
  ].join('\n');
  const schema = compileProtoFiles([parseProto(source, 'differential.proto')]);
  const runtimeModule = new URL('../dist/runtime/index.js', import.meta.url).href;
  const schemaModule = new URL('../dist/index.js', import.meta.url).href;
  const code = generateTypeScript(schema, { runtimeModule, schemaModule })[0].content;
  const javascript = ts.transpileModule(code, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const directory = await mkdtemp(join(process.cwd(), '.generated-differential-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'bindings.mjs');
  await writeFile(path, javascript);
  const { Root } = await import(pathToFileURL(path).href);

  let state = 0x91e10da5;
  function random() {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  }
  const wide = () => BigInt.asIntN(64, (BigInt(random()) << 32n) | BigInt(random()));
  const strings = ['', 'plain', 'é', '東京', '🙂', 'x'.repeat(128)];
  const bytes = () => Uint8Array.from({ length: random() % 10 }, () => random() & 255);
  const leaf = (depth = 0) => ({
    id: wide(), active: Boolean(random() & 1), value: (random() - 0x80000000) / 13,
    score: (random() - 0x80000000) / 17, text: strings[random() % strings.length], data: bytes(),
    ...(depth < 2 && random() % 3 === 0 ? { child: leaf(depth + 1) } : {}),
  });
  const decode = (input) => decodeMessage(schema, 'differential.Root', input);
  function outcome(fn, input) {
    try { return { value: fn(input) }; }
    catch (error) { return { error: [error.name, error.message] }; }
  }
  for (let i = 0; i < 3000; i++) {
    const value = {
      bytes: bytes(), name: strings[random() % strings.length], leaf: leaf(),
      leaves: Array.from({ length: random() % 4 }, () => leaf()),
      nums: Array.from({ length: random() % 5 }, () => random() | 0),
      kind: random() | 0, kinds: Array.from({ length: random() % 4 }, () => random() | 0),
    };
    const expected = encodeMessage(schema, 'differential.Root', value);
    assert.deepEqual(Root.encode(value), expected, 'encode ' + i);
    assert.deepEqual(Root.decode(expected), decode(expected), 'decode ' + i);
    const mutated = new Uint8Array(expected);
    for (let j = 0, count = 1 + random() % 3; j < count && mutated.length > 0; j++) {
      mutated[random() % mutated.length] ^= 1 << (random() % 8);
    }
    const input = random() % 2 === 0 ? mutated : mutated.slice(0, random() % mutated.length);
    assert.deepEqual(outcome(Root.decode, input), outcome(decode, input), 'mutated ' + i);
    if (i % 10 === 0) {
      const merged = Uint8Array.from([...expected, ...expected]);
      assert.deepEqual(Root.decode(merged), decode(merged), 'merged ' + i);
    }
  }
});
