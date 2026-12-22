import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { compileProtoFiles, decodeMessage, encodeMessage, generateTypeScript, parseProto } from '../dist/index.js';

test('rejects malformed map and oneof values in reflective and generated encoders', async (t) => {
  const schema = compileProtoFiles([parseProto(`syntax = "proto3";
    message Root {
      map<string, int32> counts = 1;
      map<string, Child> children = 2;
      oneof choice { string text = 3; int32 number = 4; }
      Root nested = 5;
    }
    message Child { string name = 1; }
  `, 'shape.proto')]);
  const dir = await mkdtemp(join(process.cwd(), '.field-shape-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const [file] = generateTypeScript(schema, {
    runtimeModule: fileURLToPath(new URL('../dist/runtime/index.js', import.meta.url)),
    schemaModule: fileURLToPath(new URL('../dist/index.js', import.meta.url)),
  });
  const output = join(dir, 'shape.mjs');
  await writeFile(output, ts.transpileModule(file.content, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
  } }).outputText);
  const { Root } = await import(pathToFileURL(output).href);
  const encode = (value) => encodeMessage(schema, 'Root', value);
  const valid = { counts: { x: 1 }, children: { x: { name: 'ok' } }, choice: { case: 'text', value: '' } };
  assert.deepEqual(Root.encode(valid), encode(valid));
  assert.equal(decodeMessage(schema, 'Root', encode(valid)).choice.value, '');
  for (const value of [
    { counts: 42 }, { counts: [] }, { counts: new Map() }, { children: new Date() },
    { choice: 'text' }, { choice: {} }, { choice: { case: 'missing', value: 1 } },
    { choice: { case: 'text' } }, { nested: { counts: false } },
    { nested: { choice: { case: 'missing', value: 'x' } } },
  ]) {
    assert.throws(() => encode(value), /must be an object|oneof|Oneof/);
    assert.throws(() => Root.encode(value), /must be an object|oneof|Oneof/);
  }
  for (const value of [{ coutns: {} }, { nested: { coutns: {} } }]) {
    assert.throws(() => encode(value), /Unknown field/);
    assert.throws(() => Root.encode(value), /Unknown field/);
  }
});
