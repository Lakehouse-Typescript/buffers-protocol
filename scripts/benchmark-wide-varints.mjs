import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  BinaryReader, BinaryWriter, compileProtoFiles, decodeMessage, encodeMessage, parseProto,
} from '../dist/index.js';

function measure(warmup, runs, operation, verify) {
  const times = [];
  for (let i = -warmup; i < runs; i++) {
    const start = performance.now();
    const output = operation();
    const elapsed = performance.now() - start;
    verify(output);
    if (i >= 0) times.push(elapsed);
  }
  return times.sort((a, b) => a - b)[Math.floor(times.length / 2)];
}

const samples = {
  small: [0n, 1n, 127n, 128n, 255n, 65536n],
  medium: [1n << 21n, (1n << 32n) - 1n, (1n << 42n) + 1n, (1n << 49n) - 1n],
  wide: [9007199254740993n, 1798559000123000n, (1n << 63n) - 1n, 1n << 63n, (1n << 64n) - 1n],
  allWidths: Array.from({ length: 10 }, (_, i) => 1n << BigInt(i * 7)),
};
const varints = 300000;
const medianMs = {};
for (const [name, values] of Object.entries(samples)) {
  const writer = new BinaryWriter();
  let expected = 0n;
  for (let i = 0; i < varints; i++) {
    const value = values[i % values.length];
    writer.writeVarint(value);
    expected += value;
  }
  const bytes = writer.finish();
  medianMs[name] = measure(3, 9, () => {
    const reader = new BinaryReader(bytes);
    let sum = 0n;
    while (!reader.done) sum += reader.readVarint();
    return sum;
  }, (sum) => assert.equal(sum, expected));
}

const schema = compileProtoFiles([parseProto(`syntax = "proto3";
message Shipments {
  repeated int64 event_id = 1;
  repeated int64 shipment_id = 2;
  repeated int64 captured_us = 3;
}`, 'shipments.proto')]);
const rows = 50000;
const index = Array.from({ length: rows }, (_, i) => BigInt(i));
const columns = {
  eventId: index.map((i) => 9007199254740993n + i),
  shipmentId: index.map((i) => (1n << 63n) - 1n - i),
  capturedUs: index.map((i) => 1798559000123000n + i),
};
const encoded = encodeMessage(schema, 'Shipments', columns);
medianMs.shipments = measure(3, 13,
  () => decodeMessage(schema, 'Shipments', encoded),
  (batch) => assert.deepEqual({ ...batch }, columns),
);
console.log({ varints, rows, medianMs });
