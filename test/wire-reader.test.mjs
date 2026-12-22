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
  for (const field of [1, 15, 16, 2047, 2048, 262144, 536870911]) {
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
    [varint(1n << 32n), /Invalid field number 536870912/],
    [[128], /Truncated Protocol Buffers input/],
    [Array(10).fill(255), /Varint exceeds 64 bits/],
  ]) {
    assert.throws(() => new BinaryReader(Uint8Array.from(bytes)).readTag(),
      (error) => error instanceof WireFormatError && message.test(error.message));
  }
  const reader = new BinaryReader(Uint8Array.of(1, 128, 1));
  const frame = reader.enterDelimited();
  assert.throws(() => reader.readTag(), /Truncated Protocol Buffers input/);
  reader.leaveDelimited(frame);
  assert.throws(() => reader.readTag(), /Invalid field number 0/);
});

test('limits field tags to five bytes while allowing ten-byte scalar varints', () => {
  for (let length = 2; length <= 10; length++) {
    const bytes = Uint8Array.from([0x88, ...Array(length - 2).fill(0x80), 0]);
    if (length <= 5) assert.equal(new BinaryReader(bytes).readTag(), 8);
    else assert.throws(() => new BinaryReader(bytes).readTag(), /Field tag exceeds 32 bits/);
    assert.equal(new BinaryReader(bytes).readVarint(), 8n);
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
