import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { compileProtoFiles, decodeMessage, defaultRegistry, encodeMessage, generateTypeScript, parseProto } from '../dist/index.js';

test('generated decoders preserve extensions and unknown fields', async (t) => {
  const schema = compileProtoFiles([parseProto(`
    syntax = "proto2";
    package generatedext;
    message Detail { optional string text = 1; }
    message Host {
      optional int32 id = 1;
      optional Detail child = 2;
      extensions 100 to 199;
    }
    message Envelope { optional Host host = 1; repeated Host items = 2; }
    extend Host {
      optional string note = 100;
      repeated int32 counts = 101 [packed = true];
      optional Detail detail = 102;
    }
  `, 'extensions.proto')]);
  const source = generateTypeScript(schema, {
    runtimeModule: fileURLToPath(new URL('../dist/runtime/index.js', import.meta.url)),
    schemaModule: fileURLToPath(new URL('../dist/index.js', import.meta.url)),
  })[0].content;
  assert.match(source, /function \$\$read_Host\([^]*?switch \(reader\.readTag\(\)\)/);
  const directory = await mkdtemp(join(process.cwd(), '.generated-extension-decode-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'extensions.ts');
  await writeFile(file, source);
  const program = ts.createProgram([file], {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, skipLibCheck: true, noEmit: true,
  });
  assert.deepEqual(ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')), []);
  const module = join(directory, 'extensions.mjs');
  await writeFile(module, ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
  } }).outputText);
  const { Host, Envelope } = await import(pathToFileURL(module).href);
  const note = defaultRegistry.extensions.get('generatedext.note');
  const counts = defaultRegistry.extensions.get('generatedext.counts');
  const detail = defaultRegistry.extensions.get('generatedext.detail');
  const host = Host.create({ id: 7, child: { text: 'child' } });
  host.$extensions.set(note, 'ready').set(counts, [1, 2, 3]).set(detail, { text: 'extension' });
  const bytes = encodeMessage(defaultRegistry, 'generatedext.Host', host);
  const decoded = Host.decode(bytes);
  assert.deepEqual(decoded, decodeMessage(defaultRegistry, 'generatedext.Host', bytes));
  assert.equal(decoded.$extensions.get(note), 'ready');
  assert.deepEqual(decoded.$extensions.get(counts), [1, 2, 3]);
  assert.equal(decoded.$extensions.get(detail).text, 'extension');
  assert.deepEqual(Host.encode(decoded), bytes);

  const unknown = Uint8Array.of(...bytes, 0xb0, 0x09, 7);
  assert.deepEqual(Host.decode(unknown), decodeMessage(defaultRegistry, 'generatedext.Host', unknown));
  const envelope = encodeMessage(defaultRegistry, 'generatedext.Envelope', { host, items: [host] });
  assert.deepEqual(Envelope.decode(envelope), decodeMessage(defaultRegistry, 'generatedext.Envelope', envelope));

  const outcome = (decode, input) => {
    try { return { value: decode(input) }; }
    catch (error) { return { error: [error.name, error.message] }; }
  };
  let state = 0x5eedd00d;
  const random = () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return state >>> 0; };
  for (let i = 0; i < 2000; i++) {
    const input = new Uint8Array(unknown);
    input[random() % input.length] ^= 1 << (random() % 8);
    const sample = i % 4 === 0 ? input.slice(0, random() % input.length) : input;
    assert.deepEqual(outcome(Host.decode, sample),
      outcome((value) => decodeMessage(defaultRegistry, 'generatedext.Host', value), sample));
  }
});
