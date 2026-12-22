import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { compileProtoFiles, encodeMessage, generateTypeScript, parseProto } from '../dist/index.js';

test('generated writers check a message tree once and validate changed required values', async (t) => {
  const schema = compileProtoFiles([
    parseProto('syntax = "proto2"; package checked; message Legacy { required string id = 1; }', 'legacy.proto'),
    parseProto(`syntax = "proto3"; package checked; import "legacy.proto";
      message Tree { Tree child = 1; repeated Tree children = 2; Legacy legacy = 3; }`, 'tree.proto'),
  ]);
  const root = await mkdtemp(join(process.cwd(), '.generated-validation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = new URL('../dist/runtime/index.js', import.meta.url).href;
  const wrapper = join(root, 'runtime.mjs');
  await writeFile(wrapper, `export * from ${JSON.stringify(runtime)};
    import * as runtime from ${JSON.stringify(runtime)};
    export const checks = [];
    export function assertInitialized(...args) {
      checks.push(args[1]);
      return runtime.assertInitialized(...args);
    }`);
  const [file] = generateTypeScript(schema, { files: ['tree.proto'], runtimeModule: pathToFileURL(wrapper).href });
  const javascript = ts.transpileModule(file.content, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
  } }).outputText;
  const output = join(root, 'tree.mjs');
  await writeFile(output, javascript);
  const { Tree } = await import(pathToFileURL(output).href);
  const { checks } = await import(pathToFileURL(wrapper).href);
  const tree = (depth) => depth === 0 ? { legacy: { id: 'leaf' } }
    : { child: tree(depth - 1), children: [tree(depth - 1)] };
  const value = tree(5);
  assert.deepEqual(Tree.encode(value), encodeMessage(schema, 'checked.Tree', value));
  assert.deepEqual(checks, ['checked.Tree']);
  assert.throws(() => Tree.encode({ child: { legacy: {} } }), /missing a required field/);

  let reads = 0;
  const changing = { get child() { return ++reads === 1 ? { legacy: { id: 'valid' } } : { legacy: {} }; } };
  assert.throws(() => Tree.encode(changing), /missing a required field/);
});
