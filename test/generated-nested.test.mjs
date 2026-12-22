import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { BinaryReader, BinaryWriter, compileProtoFiles, decodeMessage, encodeMessage, generateTypeScript, parseProto } from '../dist/index.js';

const runtime = fileURLToPath(new URL('../dist/runtime/index.js', import.meta.url));
const schemaModule = fileURLToPath(new URL('../dist/index.js', import.meta.url));

test('generated nested codecs match recursive, repeated and imported messages', async (t) => {
  const schema = compileProtoFiles([
    parseProto('syntax = "proto3"; package nested; message External { string value = 1; External child = 2; }', 'external.proto'),
    parseProto('syntax = "proto2"; package nested; message Required { required string a = 1; required string b = 2; }', 'legacy.proto'),
    parseProto(`syntax = "proto3"; package nested; import "external.proto"; import "legacy.proto";
      message Tree {
        int32 id = 1; string name = 2; Tree child = 3; repeated Tree children = 4;
        Leaf leaf = 5; repeated Leaf leaves = 6; External external = 7;
        Choice choice = 8; Empty empty = 9; Required required = 10;
        repeated External externals = 11; repeated Required required_list = 12;
      }
      message Leaf { string name = 1; repeated sint32 samples = 2; }
      message Choice { oneof selection { string text = 1; int32 number = 2; Tree tree = 3; } }
      message Empty {}
    `, 'tree.proto'),
  ]);
  const root = await mkdtemp(join(process.cwd(), '.generated-nested-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = generateTypeScript(schema, { runtimeModule: runtime, schemaModule, fastBinary: true });
  for (const file of files) await writeFile(join(root, file.name), file.content);
  const program = ts.createProgram(files.map((file) => join(root, file.name)), {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, skipLibCheck: true, noEmit: true,
  });
  assert.deepEqual(ts.getPreEmitDiagnostics(program).map((item) => ts.flattenDiagnosticMessageText(item.messageText, '\n')), []);
  const tree = files.find((file) => file.name === 'tree_pb.ts');
  assert.ok(tree);
  assert.match(tree.content, /decodeMessage\(\$\$protobuf_runtime\.defaultRegistry, "nested\.External", bytes/);
  const javascript = ts.transpileModule(tree.content, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
  } }).outputText;
  const output = join(root, 'tree_pb.js');
  await writeFile(output, javascript);
  const { Tree } = await import(pathToFileURL(output).href);
  const encode = (value) => encodeMessage(schema, 'nested.Tree', value);
  const decode = (bytes) => decodeMessage(schema, 'nested.Tree', bytes);
  const values = [
    {},
    { id: 1, child: { name: 'child', child: { id: -2 } }, children: [{ id: 3 }, { name: 'four' }],
      leaf: { name: 'é', samples: [-1, 0, 1000] }, leaves: [{}, { name: '東京' }],
      external: { value: 'imported' }, choice: { selection: { case: 'text', value: 'oneof' } }, empty: {} },
  ];
  for (const value of values) {
    const bytes = encode(value);
    assert.deepEqual(Tree.encode(value), bytes);
    assert.deepEqual(Tree.decode(bytes), decode(bytes));
  }
  const imported = {
    external: { value: 'first', child: { value: 'child' } },
    externals: [{ value: 'one' }, { value: 'two' }],
    required: { a: 'a', b: 'b' }, requiredList: [{ a: 'c', b: 'd' }],
  };
  const importedBytes = encode(imported);
  assert.deepEqual(Tree.decode(importedBytes), decode(importedBytes));
  for (const length of [0, 1, 127, 128, 16383, 16384]) {
    const value = { child: { child: { name: 'x'.repeat(length) } }, leaves: [{ name: 'y'.repeat(length) }] };
    const bytes = encode(value);
    assert.deepEqual(Tree.encode(value), bytes);
    assert.deepEqual(Tree.decode(bytes), decode(bytes));
  }
  const first = encode({ child: { id: 7, children: [{ id: 1 }] } });
  const second = encode({ child: { name: 'merged', children: [{ id: 2 }] } });
  const merged = Uint8Array.from([...first, ...second]);
  assert.deepEqual(Tree.decode(merged), decode(merged));
  const unknown = Uint8Array.from([...encode({ child: { id: 1 } }), 0xa0, 0x06, 1]);
  assert.deepEqual(Tree.decode(unknown), decode(unknown));

  const outcome = (fn, value) => {
    try { return { value: fn(value) }; }
    catch (error) { return { error: [error.name, error.message] }; }
  };
  const partial = (value) => {
    const child = encodeMessage(schema, 'nested.Required', value, { checkRequired: false });
    return Uint8Array.from([0x52, ...varint(child.length), ...child]);
  };
  const a = partial({ a: 'first' }), b = partial({ b: 'second' });
  const complete = Uint8Array.from([...a, ...b]);
  assert.deepEqual(outcome(Tree.decode, a), outcome(decode, a));
  assert.deepEqual(Tree.decode(complete), decode(complete));
  const partialRepeated = Uint8Array.from([0x62, ...a.slice(1)]);
  assert.deepEqual(outcome(Tree.decode, partialRepeated), outcome(decode, partialRepeated));
  for (const length of [98, 99, 100]) {
    let external = { value: 'end' };
    for (let index = 0; index < length; index++) external = { child: external };
    const bytes = encodeMessage(schema, 'nested.Tree', { child: { external } }, { recursionLimit: 512 });
    assert.deepEqual(outcome(Tree.decode, bytes), outcome(decode, bytes));
  }
  for (const bytes of [Uint8Array.of(0x3a, 1, 0), Uint8Array.of(0x5a, 2, 0x0a, 2)]) {
    assert.deepEqual(outcome(Tree.decode, bytes), outcome(decode, bytes));
  }
  for (const value of [{ child: 1 }, { children: [null] }, { leaf: 'bad' }, { children: {} },
    { external: [] }, { choice: { selection: { case: 'number', value: 'bad' } } }]) {
    assert.deepEqual(outcome(Tree.encode, value), outcome(encode, value));
  }
  for (const bytes of [Uint8Array.of(0x1a, 4, 8), Uint8Array.of(0x18, 1), Uint8Array.of(0x1a, 1, 0)]) {
    assert.deepEqual(outcome(Tree.decode, bytes), outcome(decode, bytes));
  }
  let randomState = 0x9e3779b9;
  const random = () => {
    randomState ^= randomState << 13;
    randomState ^= randomState >>> 17;
    randomState ^= randomState << 5;
    return randomState >>> 0;
  };
  for (let i = 0; i < 3000; i++) {
    const length = random() % 16;
    const nested = Array.from({ length }, () => random() & 255);
    const bytes = Uint8Array.from([i % 2 ? 0x1a : 0x2a, length, ...nested, 0x08, 0x01]);
    assert.deepEqual(outcome(Tree.decode, bytes), outcome(decode, bytes));
  }
  let deep = { id: 1 };
  for (let i = 0; i < 100; i++) deep = { child: deep };
  const bytes = encode(deep);
  assert.deepEqual(Tree.encode(deep), bytes);
  assert.deepEqual(Tree.decode(bytes), decode(bytes));
  const tooDeep = { child: deep };
  assert.deepEqual(outcome(Tree.encode, tooDeep), outcome(encode, tooDeep));
  const cycle = { id: 1 };
  cycle.child = cycle;
  assert.deepEqual(outcome(Tree.encode, cycle), outcome(encode, cycle));
  assert.match(outcome(Tree.encode, cycle).error[1], /Message recursion exceeds 100/);
  const wrapped = Uint8Array.from([0x1a, ...varint(bytes.length), ...bytes]);
  assert.deepEqual(outcome(Tree.decode, wrapped), outcome(decode, wrapped));

  let external = { value: 'end' };
  for (let i = 0; i < 100; i++) external = { child: external };
  let choice = { choice: { selection: { case: 'tree', value: { id: 1 } } } };
  for (let i = 0; i < 99; i++) choice = { child: choice };
  for (const value of [{ external }, choice]) {
    assert.deepEqual(outcome(Tree.encode, value), outcome(encode, value));
    assert.match(outcome(Tree.encode, value).error[1], /Message recursion exceeds 100/);
  }
});

test('length-delimited readers respect nested boundaries', () => {
  const reader = new BinaryReader(Uint8Array.of(4, 1, 42, 8, 1, 16, 2));
  const outer = reader.enterDelimited();
  const inner = reader.enterDelimited();
  assert.throws(() => reader.leaveDelimited(inner), /Invalid length-delimited reader position/);
  assert.equal(reader.readByte(), 42);
  assert.throws(() => reader.leaveDelimited(NaN), /Invalid length-delimited reader position/);
  reader.leaveDelimited(inner);
  assert.equal(reader.readTag(), 8);
  assert.equal(reader.readUint32(), 1);
  reader.leaveDelimited(outer);
  assert.equal(reader.readTag(), 16);
  assert.equal(reader.readUint32(), 2);
  assert.equal(reader.done, true);

  for (const method of ['readVarint', 'readUint32', 'readSint64', 'readBoolean', 'readLength']) {
    const truncated = new BinaryReader(Uint8Array.of(1, 0x80, 0x01));
    truncated.enterDelimited();
    assert.throws(() => truncated[method](), /Truncated Protocol Buffers input/);
  }
});

test('length-delimited writer frames preserve nested payloads and length boundaries', () => {
  for (const length of [0, 1, 127, 128, 16383, 16384, 2097151, 2097152]) {
    const writer = BinaryWriter.acquire();
    writer.writeTag(1, 2);
    const outer = writer.beginDelimited();
    writer.writeTag(2, 2);
    const inner = writer.beginDelimited();
    const payload = new Uint8Array(length).fill(42);
    writer.writeBytes(payload);
    writer.endDelimited(inner);
    writer.endDelimited(outer);
    const reader = new BinaryReader(writer.finish());
    assert.equal(reader.readTag(), 10);
    const nested = reader.readSubReader();
    assert.equal(nested.readTag(), 18);
    assert.deepEqual(nested.readBytes(nested.readLength()), payload);
    assert.equal(nested.done, true);
    assert.equal(reader.done, true);
  }
  const writer = BinaryWriter.acquire();
  assert.throws(() => writer.endDelimited(-1), /Invalid length-delimited writer position/);
  writer.finish();
});

function varint(value) {
  const bytes = [];
  while (value > 127) {bytes.push((value & 127) | 128); value >>>= 7;}
  bytes.push(value);
  return bytes;
}
