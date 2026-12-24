import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { compileProtoFiles, generateTypeScript, parseProto } from '../dist/index.js';

// Reuse the arrays only after the synchronous encoder has consumed them.
function copyColumns(source, target) {
  for (let i = 0; i < source.id.length; i++) {
    target.id[i] = source.id[i];
    target.cents[i] = source.cents[i];
    target.bucket[i] = source.bucket[i];
  }
}

const schema = compileProtoFiles([parseProto(`syntax = "proto3";
message Batch {
  repeated fixed32 id = 1;
  repeated sint32 cents = 2;
  repeated uint32 bucket = 3;
}`, 'batch.proto')]);
const source = generateTypeScript(schema, {
  runtimeModule: new URL('../dist/runtime/index.js', import.meta.url).href,
  schemaModule: new URL('../dist/index.js', import.meta.url).href,
})[0].content;
const directory = await mkdtemp(join(tmpdir(), 'protobuf-batch-'));
try {
  const file = join(directory, 'batch.mjs');
  await writeFile(file, ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
  } }).outputText);
  const { Batch } = await import(pathToFileURL(file).href);
  const rows = 25000;
  const columns = {
    id: Uint32Array.from({ length: rows }, (_, i) => 0xffffffff - i),
    cents: Int32Array.from({ length: rows }, (_, i) => i % 20001 - 10000),
    bucket: Uint32Array.from({ length: rows }, (_, i) => i % 128),
  };
  const reusable = { id: new Array(rows), cents: new Array(rows), bucket: new Array(rows) };
  const timings = { reuseArrays: [], toArrays: [], encode: [], decode: [], toTypedArrays: [] };
  for (let i = -5; i < 30; i++) {
    columns.id[0] = 100000 + i;
    const start = performance.now();
    const batch = { id: Array.from(columns.id), cents: Array.from(columns.cents), bucket: Array.from(columns.bucket) };
    const allocated = performance.now();
    copyColumns(columns, reusable);
    const ready = performance.now();
    const bytes = Batch.encode(reusable);
    const encoded = performance.now();
    const decoded = Batch.decode(bytes);
    const read = performance.now();
    const result = {
      id: new Uint32Array(decoded.id), cents: new Int32Array(decoded.cents), bucket: new Uint32Array(decoded.bucket),
    };
    const end = performance.now();
    assert.deepEqual(decoded.id, batch.id);
    assert.deepEqual(decoded.cents, batch.cents);
    assert.deepEqual(decoded.bucket, batch.bucket);
    assert.deepEqual(result, columns);
    if (i < 0) continue;
    timings.toArrays.push(allocated - start);
    timings.reuseArrays.push(ready - allocated);
    timings.encode.push(encoded - ready);
    timings.decode.push(read - encoded);
    timings.toTypedArrays.push(end - read);
  }
  const medianMs = {};
  for (const [name, values] of Object.entries(timings)) {
    values.sort((a, b) => a - b);
    medianMs[name] = (values[14] + values[15]) / 2;
  }
  console.log({ rows, batches: 30, medianMs });
} finally {
  await rm(directory, { recursive: true, force: true });
}
