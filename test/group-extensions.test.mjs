import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { compileProtoFiles, decodeMessage, encodeMessage, generateTypeScript, parseProto } from '../dist/index.js';
import { fileDescriptorToProto, PluginWireError } from '../dist/plugin/index.js';
import { encodeMessageField, encodeStringField, encodeVarintField } from '../dist/plugin/wire.js';

function joinBytes(parts) {
  return Uint8Array.from(parts.flatMap((part) => [...part]));
}

test('links and encodes top-level and nested group extensions', async (t) => {
  const source = `syntax = "proto2"; package groupwire;
    message Host { extensions 100 to 199; }
    extend Host {
      optional group HeaderData = 100 {
        optional string text = 1;
        optional int32 count = 2;
        extend Host { optional int32 detail = 101; }
      }
      repeated group Entries = 102 { optional string text = 1; }
    }
    message Container {
      extend Host { optional group NestedHeader = 103 { optional string text = 1; } }
    }`;
  const parsed = parseProto(source, 'groups.proto');
  const schema = compileProtoFiles([parsed]);
  assert.ok(schema.messages.has('groupwire.HeaderData'));
  assert.ok(schema.messages.has('groupwire.Container.NestedHeader'));
  assert.equal(schema.extensions.get('groupwire.headerdata').field.messageEncoding, 'delimited');
  assert.ok(schema.extensions.has('groupwire.HeaderData.detail'));
  assert.equal(schema.extensions.get('groupwire.Container.nestedheader').field.group, true);
  const host = decodeMessage(schema, 'groupwire.Host', Uint8Array.of(0xa3, 0x06, 0x0a, 1, 0x61, 0xa4, 0x06));
  const header = schema.extensions.get('groupwire.headerdata');
  assert.equal(host.$extensions.get(header).text, 'a');
  assert.deepEqual(encodeMessage(schema, 'groupwire.Host', host), Uint8Array.of(0xa3, 0x06, 0x0a, 1, 0x61, 0xa4, 0x06));
  const merged = Uint8Array.of(0xa3, 0x06, 0x0a, 1, 0x61, 0xa4, 0x06, 0xa3, 0x06, 0x10, 7, 0xa4, 0x06);
  assert.equal(decodeMessage(schema, 'groupwire.Host', merged).$extensions.get(header).count, 7);
  assert.equal(decodeMessage(schema, 'groupwire.Host', merged).$extensions.get(header).text, 'a');
  host.$extensions.set(schema.extensions.get('groupwire.entries'), [{ text: 'one' }, { text: 'two' }]);
  host.$extensions.set(schema.extensions.get('groupwire.Container.nestedheader'), { text: 'nested' });
  host.$extensions.set(schema.extensions.get('groupwire.HeaderData.detail'), 42);
  const bytes = encodeMessage(schema, 'groupwire.Host', host);
  const decoded = decodeMessage(schema, 'groupwire.Host', bytes);
  assert.equal(decoded.$extensions.get(schema.extensions.get('groupwire.entries'))[1].text, 'two');
  assert.equal(decoded.$extensions.get(schema.extensions.get('groupwire.Container.nestedheader')).text, 'nested');
  assert.equal(decoded.$extensions.get(schema.extensions.get('groupwire.HeaderData.detail')), 42);

  const generated = generateTypeScript(schema, { runtimeModule: fileURLToPath(new URL('../dist/runtime/index.js', import.meta.url)),
    schemaModule: fileURLToPath(new URL('../dist/index.js', import.meta.url)) })[0].content;
  const directory = await mkdtemp(join(process.cwd(), '.group-extensions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const module = join(directory, 'groups.mjs');
  await writeFile(module, ts.transpileModule(generated, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
  } }).outputText);
  const { Host } = await import(pathToFileURL(module).href);
  const generatedDecoded = Host.decode(bytes);
  assert.equal(generatedDecoded.$extensions.get(header).text, 'a');
  assert.deepEqual(Host.encode(generatedDecoded), bytes);
});

test('reads group extension descriptors in their declaring scope', () => {
  const field = (name, number, type, typeName, extendee) => encodeMessageField(7, [
    encodeStringField(1, name), encodeStringField(2, extendee), encodeVarintField(3, number),
    encodeVarintField(4, 1), encodeVarintField(5, type), encodeStringField(6, typeName),
  ]);
  const descriptor = joinBytes([
    encodeStringField(1, 'groups.proto'), encodeStringField(2, 'groupwire'), encodeStringField(12, 'proto2'),
    encodeMessageField(4, [encodeStringField(1, 'Host'), encodeMessageField(5, [encodeVarintField(1, 100), encodeVarintField(2, 200)])]),
    encodeMessageField(4, [encodeStringField(1, 'HeaderData')]),
    field('headerdata', 100, 10, '.groupwire.HeaderData', '.groupwire.Host'),
    encodeMessageField(4, [encodeStringField(1, 'Container'),
      encodeMessageField(3, [encodeStringField(1, 'NestedHeader')]),
      encodeMessageField(6, [encodeStringField(1, 'nestedheader'), encodeStringField(2, '.groupwire.Host'),
        encodeVarintField(3, 101), encodeVarintField(4, 1), encodeVarintField(5, 10),
        encodeStringField(6, '.groupwire.Container.NestedHeader')]),
    ]),
  ]);
  const schema = compileProtoFiles([fileDescriptorToProto({ name: 'groups.proto', bytes: descriptor })]);
  assert.equal(schema.extensions.get('groupwire.headerdata').field.messageEncoding, 'delimited');
  assert.equal(schema.extensions.get('groupwire.Container.nestedheader').field.messageEncoding, 'delimited');
  const missing = joinBytes([encodeStringField(1, 'bad.proto'), encodeStringField(12, 'proto2'),
    field('missing', 100, 10, '.Missing', '.Host')]);
  assert.throws(() => fileDescriptorToProto({ name: 'bad.proto', bytes: missing }), PluginWireError);
});
