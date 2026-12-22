import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { compileProtoFiles, decodeMessage, encodeMessage, generateTypeScript, parseProto } from '../dist/index.js';

const outcome = (fn, value) => {
  try { return { value: fn(value) }; }
  catch (error) { return { error: [error.name, error.message] }; }
};

test('generated codecs preserve explicit presence and closed enum wire data', async (t) => {
  const definitions = [
    ['legacy', 'syntax = "proto2";', 'optional ', '[packed = true]'],
    ['edition', 'edition = "2023"; option features.enum_type = CLOSED;', '', '[features.repeated_field_encoding = PACKED]'],
    ['modern', 'syntax = "proto3";', 'optional ', '[packed = true]'],
  ];
  const files = definitions.map(([name, header, optional, packed]) => parseProto(`${header} package ${name};
    enum State { UNKNOWN = 0; READY = 1; }
    message Child { ${optional}string name = 1; ${optional}int32 count = 2; }
    message Root {
      ${optional}int32 count = 1; ${optional}bool enabled = 2; ${optional}string name = 3;
      ${optional}bytes data = 4; ${optional}State state = 5; repeated State states = 6 ${packed};
      repeated State other = 7 ${name === 'edition' ? '[features.repeated_field_encoding = EXPANDED]' : '[packed = false]'};
      map<string, State> values = 8;
      oneof choice { State selected = 9; string text = 10; Child child = 11; }
      ${optional}Child nested = 12;
    }
    ${name === 'legacy' ? `enum Code { RED = 5; BLUE = 6; }
      message Defaults { optional int32 count = 1 [default = 42]; optional string name = 2 [default = "x"];
        optional Code code = 3 [default = BLUE]; repeated Code codes = 4 [packed = true]; }
      message RequiredChild { required int32 id = 1; optional string name = 2; }
      message Extensible { extensions 100 to 199; optional string note = 1; }
      message Parent { optional RequiredChild child = 1; repeated RequiredChild children = 2;
        map<string, RequiredChild> named = 3; optional Extensible ext = 4; }` : ''}
  `, `${name}.proto`));
  const schema = compileProtoFiles(files);
  const generated = generateTypeScript(schema, {
    runtimeModule: fileURLToPath(new URL('../dist/runtime/index.js', import.meta.url)),
    schemaModule: fileURLToPath(new URL('../dist/index.js', import.meta.url)),
  });
  const dir = await mkdtemp(join(process.cwd(), '.generated-presence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const file of generated) {
    assert.match(file.content, /function \$\$read_Root\(/);
    assert.match(file.content, /new \$\$protobuf_runtime\.BinaryReader/);
    if (file.name === 'legacy_pb.ts') assert.match(file.content, /function \$\$read_Defaults\([^\n]+\n[^\n]+\n[^\n]+defaultRegistry/);
    await writeFile(join(dir, file.name), file.content);
    await writeFile(join(dir, file.name.replace(/\.ts$/, '.mjs')), ts.transpileModule(file.content, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText);
  }
  const program = ts.createProgram(generated.map((file) => join(dir, file.name)), { target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, strict: true,
    noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, skipLibCheck: true, noEmit: true });
  assert.deepEqual(ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')), []);
  let state = 0x5eedd00d;
  const random = () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return state >>> 0; };
  for (const [name] of definitions) {
    const file = generated.find((entry) => entry.name === `${name}_pb.ts`);
    const { Root, Defaults, Parent } = await import(pathToFileURL(join(dir, file.name.replace(/\.ts$/, '.mjs'))).href);
    const fullName = `${name}.Root`;
    const referenceEncode = (value) => encodeMessage(schema, fullName, value);
    const referenceDecode = (bytes) => decodeMessage(schema, fullName, bytes);
    for (const input of [{}, { count: 0, enabled: false, name: '', data: Uint8Array.of(), state: 0 },
      { count: -1, enabled: true, name: '東京', data: Uint8Array.of(0, 255), state: 1,
        states: [0, 1, 99], other: [99, 1], values: { a: 1, b: 99 }, choice: { case: 'selected', value: 99 },
        nested: { name: 'child', count: 0 } },
      { choice: { case: 'text', value: '' }, nested: {} }, { choice: { case: 'child', value: { name: 'x' } } }]) {
      assert.deepEqual(outcome(Root.encode, input), outcome(referenceEncode, input), name);
      const bytes = referenceEncode(input);
      assert.deepEqual(outcome(Root.decode, bytes), outcome(referenceDecode, bytes), name);
    }
    for (let i = 0; i < 3000; i++) {
      const choice = random() % 3;
      const input = { count: random() | 0, enabled: Boolean(random() & 1), name: ['','é','東京'][random() % 3],
        data: Uint8Array.of(random() & 255, random() & 255), state: random() % 4,
        states: [random() % 4, random() % 4], values: { a: random() % 4, b: random() % 4 },
        choice: choice === 0 ? { case: 'selected', value: random() % 4 }
          : choice === 1 ? { case: 'text', value: String(i) } : { case: 'child', value: { count: i } },
        nested: { name: String(i), count: i } };
      const bytes = referenceEncode(input);
      assert.deepEqual(Root.encode(input), bytes, name);
      assert.deepEqual(Root.decode(bytes), referenceDecode(bytes), name);
      const mutated = new Uint8Array(bytes);
      mutated[random() % mutated.length] ^= 1 << (random() % 8);
      const sample = i % 4 === 0 ? mutated.slice(0, random() % mutated.length) : mutated;
      assert.deepEqual(outcome(Root.decode, sample), outcome(referenceDecode, sample), name);
    }
    for (const input of [{ count: '1' }, { enabled: 1 }, { name: 1 }, { data: [] }, { state: 1n },
      { states: [null] }, { values: { a: 'bad' } }, { choice: { case: 'selected', value: 'bad' } }]) {
      assert.deepEqual(outcome(Root.encode, input), outcome(referenceEncode, input), name);
    }
    if (name === 'legacy') {
      const empty = Defaults.decode(new Uint8Array());
      assert.equal(Defaults.getCount(empty), 42);
      assert.equal(Defaults.getName(empty), 'x');
      assert.equal(Defaults.getCode(empty), 6);
      for (const value of [{}, { count: 0, name: '', code: 5 }, { code: 6, codes: [5, 6, 99] }]) {
        const bytes = encodeMessage(schema, 'legacy.Defaults', value);
        assert.deepEqual(Defaults.encode(value), bytes);
        assert.deepEqual(Defaults.decode(bytes), decodeMessage(schema, 'legacy.Defaults', bytes));
      }
      const parent = { child: { id: 1 }, children: [{ id: 2, name: 'x' }], named: { a: { id: 3 } }, ext: { note: 'y' } };
      const bytes = encodeMessage(schema, 'legacy.Parent', parent);
      assert.deepEqual(Parent.encode(parent), bytes);
      assert.deepEqual(Parent.decode(bytes), decodeMessage(schema, 'legacy.Parent', bytes));
      for (const merged of [Uint8Array.of(10, 3, 18, 1, 120, 10, 2, 8, 1), Uint8Array.of(10, 0)]) {
        assert.deepEqual(outcome(Parent.decode, merged), outcome((v) => decodeMessage(schema, 'legacy.Parent', v), merged));
      }
    }
  }
});
