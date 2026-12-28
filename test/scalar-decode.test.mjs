import assert from "node:assert/strict";
import test from "node:test";
import { BinaryReader, compileProtoFiles, decodeMessage, encodeMessage, parseProto } from "../dist/index.js";

const schema = compileProtoFiles([parseProto(`syntax = "proto3";
  message Scalars {
    int32 signed = 1; uint32 unsigned = 2; sint32 zigzag = 3;
    int64 signed64 = 4; uint64 unsigned64 = 5; sint64 zigzag64 = 6;
    fixed32 fixed = 7; sfixed32 sfixed = 8; float ratio = 9;
    fixed64 fixed64 = 10; sfixed64 sfixed64 = 11; double precise = 12;
    bool active = 13; string text = 14; bytes payload = 15;
    repeated int32 numbers = 16; repeated string labels = 17;
    repeated bytes chunks = 18; repeated double measurements = 19;
  }`, "scalars.proto")]);

const descriptor = schema.messages.get("Scalars");
// Keep the field descriptors and defaults while selecting the general decoder.
const general = { ...descriptor, syntax: 'proto2', extensionRanges: [{ start: 536870911, end: 536870911 }] };

function outcome(message, bytes, options) {
  try {
    return { value: decodeMessage(schema, message, bytes, { omitEmptyExtensions: false, ...options }) };
  } catch (error) {
    return { error: [error.name, error.message] };
  }
}

function compare(bytes, options = {}) {
  assert.deepEqual(outcome(descriptor, bytes, options), outcome(general, bytes, options));
}

test("scalar decoding matches the general decoder for values and wire variants", () => {
  const bytes = encodeMessage(schema, descriptor, {
    signed: -2147483648, unsigned: 4294967295, zigzag: -2147483648,
    signed64: -(1n << 63n), unsigned64: (1n << 64n) - 1n, zigzag64: -19n,
    fixed: 0xffffffff, sfixed: -123, ratio: -0, fixed64: 42n, sfixed64: -42n,
    precise: Infinity, active: true, text: "é😀", payload: Uint8Array.of(0, 255),
    numbers: [-1, 0, 128], labels: ["", "λ"], chunks: [Uint8Array.of(1)],
    measurements: [NaN, -0, Infinity],
  });
  compare(bytes);
  compare(new Uint8Array());
  // Duplicate scalar, unpacked repeated value, unknown field and unknown group.
  const extra = Uint8Array.of(8, 3, 128, 1, 7, 160, 1, 9, 163, 1, 8, 2, 164, 1);
  const combined = Uint8Array.from([...bytes, ...extra]);
  compare(combined);
  compare(combined, { preserveUnknownFields: false, checkRequired: false });
  compare(combined, { maxBytes: 1 });
  compare(combined, { recursionLimit: -1 });
});

test("packed scalar segments preserve order and end before the next field", () => {
  const packed = compileProtoFiles([parseProto(`syntax = "proto3";
    message Samples {
      repeated float f = 1; repeated double d = 2; repeated uint32 u = 3;
      repeated int32 i = 4; repeated sint64 s = 5; int32 id = 6;
    }
    message Batch { Samples samples = 1; int32 id = 2; }
  `, "packed.proto")]);
  const first = encodeMessage(packed, "Samples", {
    f: [-0, NaN], d: [Infinity], u: [0xffffffff], i: [-1], s: [-3n],
  });
  const last = encodeMessage(packed, "Samples", {
    f: [1.25], d: [-0], u: [128], i: [-2147483648], s: [42n], id: 9,
  });
  // Empty packed float, then unpacked uint32 and int32 between packed runs.
  const bytes = Uint8Array.of(...first, 10, 0, 24, 1, 32, 2, ...last);
  const samples = decodeMessage(packed, "Samples", bytes);
  assert.deepEqual(samples.f, [-0, NaN, 1.25]);
  assert.deepEqual(samples.d, [Infinity, -0]);
  assert.deepEqual(samples.u, [0xffffffff, 1, 128]);
  assert.deepEqual(samples.i, [-1, 2, -2147483648]);
  assert.deepEqual(samples.s, [-3n, 42n]);
  assert.equal(samples.id, 9);
  const nested = Uint8Array.of(0, 10, bytes.length, ...bytes, 16, 7).subarray(1);
  const batch = decodeMessage(packed, "Batch", nested);
  assert.deepEqual(batch.samples, samples);
  assert.equal(batch.id, 7);
  for (const segment of [[10, 3, 0, 0, 0], [18, 7, 0, 0, 0, 0, 0, 0, 0], [26, 1, 128], [42, 1, 128]]) {
    const invalid = Uint8Array.of(...segment, 48, 9);
    assert.throws(() => decodeMessage(packed, "Samples", invalid), /Truncated/);
    const wrapper = Uint8Array.of(10, invalid.length, ...invalid, 16, 7);
    assert.throws(() => decodeMessage(packed, "Batch", wrapper), /Truncated/);
  }
});

test("signed 64-bit reads match zigzag decoding for short and noncanonical varints", () => {
  const encodings = [
    [0], [1], [2], [127], [128, 1], [255, 127], [128, 128, 1], [255, 255, 127],
    [128, 0], [129, 0], [128, 128, 0], [...Array(9).fill(255), 1], [...Array(9).fill(128), 1],
  ];
  for (const encoding of encodings) {
    const raw = new BinaryReader(Uint8Array.from(encoding)).readVarint();
    const expected = (raw >> 1n) ^ -(raw & 1n);
    const bytes = Uint8Array.from([48, ...encoding]);
    assert.equal(decodeMessage(schema, descriptor, bytes).zigzag64, expected);
    assert.equal(decodeMessage(schema, general, bytes).zigzag64, expected);
  }
  for (const encoding of [[128], Array(10).fill(255)]) {
    assert.throws(() => decodeMessage(schema, descriptor, Uint8Array.from([48, ...encoding])));
  }
});

test("scalar decoding matches the general decoder on malformed wire data", () => {
  let state = 0x12345678;
  function random() {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  }
  for (let index = 0; index < 10000; index++) {
    const bytes = Uint8Array.from({ length: random() % 40 }, () => random() & 255);
    compare(bytes, { preserveUnknownFields: (index & 1) === 0 });
  }
  for (const bytes of [
    [8], [8, 128], [8, ...Array(10).fill(255)], [10, 0], [14], [12],
    [114, 2, 0xc0, 0xaf], [130, 1, 1, 128], [163, 1, 172, 1],
  ]) compare(Uint8Array.from(bytes));
});

test("scalar decoding falls back for separately registered extensions", () => {
  const extensions = compileProtoFiles([parseProto(`syntax = "proto2";
    message Container { extensions 100 to max; }
    message Child { required int32 id = 1; }
    extend Container { optional Child child = 100; }
  `, "extensions.proto")]);
  const original = extensions.messages.get("Container");
  const scalar = { ...original, syntax: "proto3", extensionRanges: [] };
  const valid = Uint8Array.of(162, 6, 2, 8, 7);
  const missingRequired = Uint8Array.of(162, 6, 0);
  assert.deepEqual(
    decodeMessage(extensions, scalar, valid), decodeMessage(extensions, original, valid),
  );
  assert.throws(() => decodeMessage(extensions, scalar, missingRequired), /required field/);
});
