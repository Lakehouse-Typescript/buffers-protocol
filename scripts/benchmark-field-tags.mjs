// Run after npm run build. Set BASELINE_DIST to compare a second build in the same process.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const builds = [];
if (process.env.BASELINE_DIST) {
  builds.push(['base', await import(pathToFileURL(resolve(process.env.BASELINE_DIST, 'index.js')).href)]);
}
builds.push(['current', await import(pathToFileURL(resolve('dist/index.js')).href)]);

const count = Number(process.env.COUNT ?? 50_000);
assert.ok(Number.isSafeInteger(count) && count > 0);
const usage = process.threadCpuUsage ?? process.cpuUsage;
for (const field of [1, 16, 2048, 262144, 536870911]) {
  const tag = field * 8;
  const cases = builds.map(([name, { BinaryReader, compileProtoFiles, parseProto, decodeMessage, encodeMessage }]) => {
    const schema = compileProtoFiles([parseProto(`syntax = "proto3"; message Batch {
      repeated uint32 id = ${field} [packed=false];
    }`, 'tags.proto')]);
    const id = Array.from({ length: count }, (_, i) => i % 128);
    const bytes = encodeMessage(schema, 'Batch', { id });
    assert.deepEqual(decodeMessage(schema, 'Batch', bytes).id, id);
    const tags = new Uint8Array(bytes.length - count);
    const width = tags.length / count;
    for (let pos = 0; pos < tags.length; pos += width) tags.set(bytes.subarray(0, width), pos);
    function read() {
      const reader = new BinaryReader(tags);
      let sum = 0;
      while (!reader.done) sum += reader.readTag();
      assert.equal(sum, tag * count);
    }
    function decode() {
      const decoded = decodeMessage(schema, 'Batch', bytes);
      assert.equal(decoded.id.length, count);
      assert.equal(decoded.id[count - 1], id[count - 1]);
    }
    return { name, read, decode, samples: { read: [], decode: [] } };
  });
  for (let i = -8; i < 21; i++) {
    for (const sample of cases.reverse()) {
      for (const name of ['read', 'decode']) {
        const start = usage();
        sample[name]();
        const duration = usage(start);
        const elapsed = (duration.user + duration.system) / 1000;
        if (i >= 0) sample.samples[name].push(elapsed);
      }
    }
  }
  const median = (samples) => samples.sort((a, b) => a - b)[10].toFixed(3);
  for (const { name, samples } of cases) {
    console.log({ name, field, count, readCpuMs: median(samples.read), decodeCpuMs: median(samples.decode) });
  }
}
