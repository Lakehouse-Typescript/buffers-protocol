import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import {
  compileProtoFiles, decodeMessage, defaultRegistry, encodeMessage, generateTypeScript,
  parseProto, registerSchemaDescriptor, unknownFieldsSymbol,
} from '../dist/index.js';

test('generated decoding applies options through local and imported messages', async (t) => {
  const schema = compileProtoFiles([
    parseProto('syntax = "proto3"; package compact; message External { string text = 1; }', 'external.proto'),
    parseProto('syntax = "proto2"; package compact; import "external.proto"; ' +
      'message Legacy { required int32 id = 1; optional External child = 2; extensions 100 to 199; } ' +
      'message OptionalLegacy { optional External child = 1; } ' +
      'extend Legacy { optional string note = 100; }', 'legacy.proto'),
    parseProto('syntax = "proto3"; package compact; import "external.proto"; import "legacy.proto"; ' +
      'message Leaf { int32 count = 1; } ' +
      'message Root { Leaf leaf = 1; repeated Leaf leaves = 2; map<string, Leaf> entries = 3; ' +
      'External external = 4; map<string, External> external_entries = 5; Legacy legacy = 6; ' +
      'oneof choice { Leaf selected = 7; string label = 8; } }', 'root.proto'),
  ]);
  const directory = await mkdtemp(join(process.cwd(), '.generated-decode-options-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const files = generateTypeScript(schema, {
    runtimeModule: fileURLToPath(new URL('../dist/runtime/index.js', import.meta.url)),
    schemaModule: fileURLToPath(new URL('../dist/index.js', import.meta.url)),
  });
  const paths = [];
  for (const file of files) {
    const path = join(directory, file.name);
    paths.push(path);
    await writeFile(path, file.content);
    const js = ts.transpileModule(file.content, { compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
    } }).outputText;
    await writeFile(path.replace(/\.ts$/, '.js'), js);
  }
  const program = ts.createProgram(paths, {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, skipLibCheck: true, noEmit: true,
  });
  assert.deepEqual(ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')), []);
  registerSchemaDescriptor(schema);
  const { Root } = await import(pathToFileURL(join(directory, 'root_pb.js')).href);
  const bytes = encodeMessage(defaultRegistry, 'compact.Root', {
    leaf: { count: 1 }, leaves: [{ count: 2 }], entries: { key: { count: 3 } },
    external: { text: 'outside' }, externalEntries: { key: { text: 'map' } },
    legacy: { id: 7, child: { text: 'legacy child' } },
    choice: { case: 'selected', value: { count: 4 } },
  });
  const compact = { omitEmptyExtensions: true };
  const value = Root.decode(bytes, compact);
  assert.deepEqual(value, decodeMessage(defaultRegistry, 'compact.Root', bytes, compact));
  for (const message of [value, value.leaf, value.leaves[0], value.entries.key, value.external,
    value.externalEntries.key, value.legacy.child, value.choice.value]) {
    assert.equal(Object.hasOwn(message, '$extensions'), false);
  }
  assert.equal(value.legacy.$extensions.size, 0);
  assert.deepEqual(Object.keys(Root.decode(bytes)), Object.keys(decodeMessage(defaultRegistry, 'compact.Root', bytes)));
  assert.deepEqual(Root.decode(bytes), value);
  assert.deepEqual(Root.decode(bytes, { omitEmptyExtensions: false }),
    decodeMessage(defaultRegistry, 'compact.Root', bytes, { omitEmptyExtensions: false }));
  assert.deepEqual(Root.encode(value), bytes);

  const withUnknown = Uint8Array.of(...bytes, 0xa0, 0x06, 1);
  for (const options of [compact, { ...compact, preserveUnknownFields: false }, { ...compact, recursionLimit: 10 }]) {
    assert.deepEqual(Root.decode(withUnknown, options), decodeMessage(defaultRegistry, 'compact.Root', withUnknown, options));
  }
  assert.equal(Root.decode(withUnknown, compact)[unknownFieldsSymbol].length, 1);
  assert.throws(() => Root.decode(bytes, { maxBytes: bytes.length - 1 }), /limit/);
  assert.throws(() => Root.decode(bytes, { recursionLimit: 0 }), /recursion/);
  const missingRequired = Uint8Array.of(0x32, 0);
  assert.throws(() => Root.decode(missingRequired, compact), /required/);
  assert.deepEqual(Root.decode(missingRequired, { ...compact, checkRequired: false }),
    decodeMessage(defaultRegistry, 'compact.Root', missingRequired, { ...compact, checkRequired: false }));

  let state = 0x12a43e91;
  const random = () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return state >>> 0; };
  const outcome = (decode) => {
    try { return { value: decode() }; }
    catch (error) { return { error: [error.name, error.message] }; }
  };
  for (let index = 0; index < 1000; index++) {
    const sample = Uint8Array.from({ length: random() % 32 }, () => random() & 255);
    assert.deepEqual(outcome(() => Root.decode(sample, compact)),
      outcome(() => decodeMessage(defaultRegistry, 'compact.Root', sample, compact)));
  }
  for (let index = 0; index < 2000; index++) {
    const sample = new Uint8Array(bytes);
    sample[random() % sample.length] ^= 1 << (random() % 8);
    assert.deepEqual(outcome(() => Root.decode(sample, compact)),
      outcome(() => decodeMessage(defaultRegistry, 'compact.Root', sample, compact)));
  }

  const { OptionalLegacy } = await import(pathToFileURL(join(directory, 'legacy_pb.js')).href);
  const legacyBytes = encodeMessage(defaultRegistry, 'compact.OptionalLegacy', { child: { text: 'nested' } });
  const legacy = OptionalLegacy.decode(legacyBytes, compact);
  assert.deepEqual(legacy, decodeMessage(defaultRegistry, 'compact.OptionalLegacy', legacyBytes, compact));
  assert.equal(legacy.$extensions.size, 0);
  assert.equal(Object.hasOwn(legacy.child, '$extensions'), false);
  assert.deepEqual(OptionalLegacy.decode(legacyBytes), legacy);
  const legacyShape = OptionalLegacy.decode(legacyBytes, { omitEmptyExtensions: false });
  assert.equal(legacyShape.child.$extensions.size, 0);
  assert.deepEqual(legacyShape, decodeMessage(defaultRegistry, 'compact.OptionalLegacy', legacyBytes,
    { omitEmptyExtensions: false }));
});
