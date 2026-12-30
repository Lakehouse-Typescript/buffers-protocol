import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BinaryReader, WireFormatError } from '../dist/index.js';

function varint(value) {
  const bytes = [];
  while (value >= 128n) {
    bytes.push(Number(value & 127n) | 128);
    value >>= 7n;
  }
  bytes.push(Number(value));
  return bytes;
}

test('tag reads agree for short, long and noncanonical encodings', () => {
  for (const field of [1, 15, 16, 2047, 2048, 262143, 262144, 33554431, 33554432, 536870911]) {
    for (let wire = 0; wire <= 5; wire++) {
      const tag = field * 8 + wire;
      const bytes = varint(BigInt(tag));
      const extended = [...bytes];
      extended[extended.length - 1] |= 128;
      extended.push(0);
      for (const encoding of [bytes, extended]) {
        const reader = new BinaryReader(Uint8Array.from(encoding));
        if (encoding.length > 5) {
          assert.throws(() => reader.readTag(), /Field tag exceeds 32 bits/);
          continue;
        }
        assert.equal(reader.readTag(), tag);
        assert.equal(reader.readTag(), undefined);
        assert.equal(reader.done, true);
      }
    }
  }
});

test('tag reads validate malformed values and respect frame boundaries', () => {
  for (const [bytes, message] of [
    [[0], /field tag cannot be zero/],
    [[1], /Invalid field number 0/],
    [[14], /Invalid wire type 6/],
    [[128, 0], /field tag cannot be zero/],
    [[129, 0], /Invalid field number 0/],
    [[142, 1], /Invalid wire type 6/],
    [varint(1n << 32n), /Invalid field number 536870912/],
    [varint((1n << 35n) - 1n), /Invalid field number 4294967295/],
    [[128], /Truncated Protocol Buffers input/],
    [Array(10).fill(255), /Varint exceeds 64 bits/],
  ]) {
    assert.throws(() => new BinaryReader(Uint8Array.from(bytes)).readTag(),
      (error) => error instanceof WireFormatError && message.test(error.message));
  }
  for (let size = 1; size <= 5; size++) {
    const reader = new BinaryReader(Uint8Array.of(size, ...Array(size).fill(128), 8));
    const frame = reader.enterDelimited();
    assert.throws(() => reader.readTag(), /Truncated Protocol Buffers input/);
    reader.leaveDelimited(frame);
    assert.equal(reader.readTag(), 8);
  }
});

test('limits field tags to five bytes while allowing ten-byte scalar varints', () => {
  for (let length = 2; length <= 10; length++) {
    const bytes = Uint8Array.from([0x88, ...Array(length - 2).fill(0x80), 0]);
    if (length <= 5) assert.equal(new BinaryReader(bytes).readTag(), 8);
    else assert.throws(() => new BinaryReader(bytes).readTag(), /Field tag exceeds 32 bits/);
    assert.equal(new BinaryReader(bytes).readVarint(), 8n);
  }
});

test('prefixes keep high bits and respect the current frame at every width', () => {
  for (const width of [2, 3, 4, 5]) {
    const bytes = varint(1n << BigInt(7 * (width - 1)));
    for (const method of ['readTag', 'readLength']) {
      const reader = new BinaryReader(Uint8Array.of(width - 1, ...bytes));
      const frame = reader.enterDelimited();
      assert.throws(() => reader[method](), /Truncated Protocol Buffers input/);
      reader.leaveDelimited(frame);
      assert.equal(reader.readByte(), 1);
    }
  }
  // Truncating the fifth byte to four bits would turn both into valid prefixes.
  const overflow = Uint8Array.from(varint((1n << 32n) + 8n));
  assert.throws(() => new BinaryReader(overflow).readTag(), /Invalid field number 536870913/);
  assert.throws(() => new BinaryReader(Uint8Array.from([...overflow, ...Array(8).fill(1)])).readLength(),
    /extends past the end/);
});

test('length reads distinguish overlong, oversized and truncated values', () => {
  for (const length of [0, 127, 128, 16383, 16384, 2097152]) {
    const prefix = varint(BigInt(length));
    const bytes = new Uint8Array(prefix.length + length);
    bytes.set(prefix);
    const reader = new BinaryReader(bytes);
    assert.equal(reader.readLength(), length);
    assert.equal(reader.remaining, length);
  }
  for (let width = 2; width <= 10; width++) {
    const reader = new BinaryReader(Uint8Array.of(0x81, ...Array(width - 2).fill(0x80), 0, 17));
    assert.equal(reader.readLength(), 1);
    assert.equal(reader.readByte(), 17);
  }
  for (const [bytes, error] of [
    [varint((1n << 53n) - 1n), /extends past the end/],
    [varint(1n << 53n), /field is too large/],
    [Array(9).fill(0x80), /Truncated Protocol Buffers input/],
    [Array(10).fill(0xff), /Varint exceeds 64 bits/],
  ]) {
    const reader = new BinaryReader(Uint8Array.from(bytes));
    assert.throws(() => reader.readLength(), error);
    assert.equal(reader.done, true);
  }
});

test('five-byte tags reject every overflow even when low bits form a valid tag', () => {
  for (let fifth = 0; fifth < 128; fifth++) {
    const reader = new BinaryReader(Uint8Array.of(5, 0x88, 0x80, 0x80, 0x80, fifth, 16));
    const frame = reader.enterDelimited();
    const tag = (BigInt(fifth) << 28n) | 8n;
    if (tag <= 0xffff_ffffn) {
      assert.equal(reader.readTag(), Number(tag));
    } else {
      assert.throws(() => reader.readTag(), {
        name: 'WireFormatError', message: `Invalid field number ${tag >> 3n}.`,
      });
    }
    reader.leaveDelimited(frame);
    assert.equal(reader.readTag(), 16);
  }
});

test('varints span the fifth-byte split, the exact number boundary and all 64 bits', () => {
  const values = new Set([0n, 1798559000123000n, 9007199254740993n, (1n << 64n) - 1n]);
  for (let bit = 1n; bit < 64n; bit++) {
    const pivot = 1n << bit;
    values.add(pivot - 1n);
    values.add(pivot);
    values.add(pivot + 1n);
  }
  for (const value of values) {
    const bytes = varint(value);
    for (let width = bytes.length; width <= 10; width++) {
      const reader = new BinaryReader(Uint8Array.of(0, width, ...bytes, 42).subarray(1));
      const limit = reader.enterDelimited();
      assert.equal(reader.readVarint(), value);
      reader.leaveDelimited(limit);
      assert.equal(reader.readByte(), 42);
      bytes[bytes.length - 1] |= 128;
      bytes.push(0);
    }
  }
});

test('varints consume only the current frame on truncation and overflow', () => {
  for (let length = 0; length < 10; length++) {
    const reader = new BinaryReader(Uint8Array.of(length, ...Array(length).fill(255), 1));
    const limit = reader.enterDelimited();
    assert.throws(() => reader.readVarint(), /Truncated Protocol Buffers input/);
    reader.leaveDelimited(limit);
    assert.equal(reader.readByte(), 1);
  }
  for (let last = 2; last < 256; last++) {
    const reader = new BinaryReader(Uint8Array.of(...Array(9).fill(128), last, 8));
    assert.throws(() => reader.readVarint(), /Varint exceeds 64 bits/);
    assert.equal(reader.readByte(), 8);
  }
});

test('uint32 reads match the 64-bit varint reader at boundaries and in frames', () => {
  function read(bytes, method, framed) {
    const reader = new BinaryReader(Uint8Array.from(framed ? [bytes.length, ...bytes, 1] : bytes));
    if (framed) reader.enterDelimited();
    try {
      const value = method === 'uint32' ? reader.readUint32() : Number(BigInt.asUintN(32, reader.readVarint()));
      return { value, position: reader.position };
    } catch (error) {
      return { error: error.constructor.name, message: error.message, position: reader.position };
    }
  }
  function compare(bytes) {
    for (const framed of [false, true]) {
      assert.deepEqual(read(bytes, 'uint32', framed), read(bytes, 'varint', framed), String(bytes));
    }
  }
  for (const value of [0n, 127n, 128n, 16383n, 16384n, (1n << 21n) - 1n, 1n << 21n,
    (1n << 28n) - 1n, 1n << 28n, (1n << 32n) - 1n, 1n << 32n, (1n << 64n) - 1n,
    BigInt.asUintN(64, -1n), BigInt.asUintN(64, -2147483648n)]) {
    const bytes = varint(value);
    compare(bytes);
    for (let length = 0; length < bytes.length; length++) compare(bytes.slice(0, length));
    if (bytes.length < 10) compare([...bytes.slice(0, -1), bytes.at(-1) | 128, 0]);
  }
  compare([...Array(9).fill(255), 2]);
  compare(Array(10).fill(128));
  let state = 0x721549af;
  function random() {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  }
  for (let i = 0; i < 20000; i++) {
    const value = (BigInt(random()) << 32n) | BigInt(random());
    compare(varint(i % 2 ? value : BigInt.asUintN(64, BigInt.asIntN(32, value))));
    compare(Array.from({ length: random() % 13 }, () => random() & 255));
  }
});

test('invalid byte counts leave the reader at the same position', () => {
  const reader = new BinaryReader(Uint8Array.of(8, 1));
  for (const count of [NaN, 0.5, Infinity, -1, 3]) {
    assert.throws(() => reader.readBytes(count), WireFormatError);
    assert.equal(reader.position, 0);
  }
  assert.equal(reader.readTag(), 8);
  assert.equal(reader.readUint32(), 1);
});

test('length headers retain their full width and stay within the current frame', () => {
  for (const length of [0, 127, 128, 16383, 16384]) {
    const prefix = varint(BigInt(length));
    const reader = new BinaryReader(Uint8Array.from([...prefix, ...Array(length).fill(42)]));
    assert.equal(reader.readLength(), length);
    assert.equal(reader.remaining, length);
  }
  for (let width = 2; width <= 10; width++) {
    const bytes = Uint8Array.from([0x81, ...Array(width - 2).fill(128), 0, 42]);
    const reader = new BinaryReader(bytes);
    assert.equal(reader.readLength(), 1);
    assert.equal(reader.readByte(), 42);
  }
  for (const length of [1n << 28n, 1n << 32n, (1n << 35n) - 1n, (1n << 53n) - 1n]) {
    assert.throws(() => new BinaryReader(Uint8Array.from(varint(length))).readLength(), /extends past/);
  }
  assert.throws(() => new BinaryReader(Uint8Array.from(varint(1n << 53n))).readLength(), /too large/);
  const reader = new BinaryReader(Uint8Array.of(2, 128, 128, 1));
  const frame = reader.enterDelimited();
  assert.throws(() => reader.readLength(), /Truncated/);
  reader.leaveDelimited(frame);
  assert.equal(reader.readByte(), 1);
});
