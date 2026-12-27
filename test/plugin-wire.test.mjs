import assert from "node:assert/strict";
import test from "node:test";
import {
  encodeBytesField,
  encodeMessageField,
  encodeStringField,
  encodeVarintField,
  getBoolean,
  getBytes,
  getInt32,
  getRepeatedBytes,
  getRepeatedInt32,
  getRepeatedStrings,
  getString,
  getVarint,
  parseWireFields,
  PluginWireError,
} from "../dist/plugin/wire.js";

function concatenate(parts) {
  const output = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) { output.set(part, offset); offset += part.length; }
  return output;
}

function encodeVarint(value) {
  let remaining = BigInt.asUintN(64, BigInt(value));
  const bytes = [];
  while (remaining > 0x7fn) {
    bytes.push(Number(remaining & 0x7fn) | 0x80);
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return Uint8Array.from(bytes);
}

function tag(number, wireType) {
  return encodeVarint((BigInt(number) << 3n) | BigInt(wireType));
}

test("parses every wire encoding and skips nested groups", () => {
  const group = concatenate([
    tag(1, 3),
    encodeVarintField(2, 1),
    tag(3, 1), Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8),
    encodeBytesField(4, Uint8Array.of(9, 10)),
    tag(5, 3), tag(6, 5), Uint8Array.of(1, 2, 3, 4), tag(5, 4),
    tag(7, 5), Uint8Array.of(5, 6, 7, 8),
    tag(1, 4),
  ]);
  assert.deepEqual(parseWireFields(group), []);

  const fields = parseWireFields(concatenate([
    encodeVarintField(1, 150),
    tag(2, 1), Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8),
    encodeBytesField(3, Uint8Array.of(11, 12)),
    tag(4, 5), Uint8Array.of(13, 14, 15, 16),
  ]));
  assert.deepEqual(fields.map(({ number, wireType }) => [number, wireType]), [[1, 0], [2, 1], [3, 2], [4, 5]]);
  assert.equal(fields[0].value, 150n);
  assert.deepEqual(fields[1].value, Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8));
  assert.deepEqual(fields[2].value, Uint8Array.of(11, 12));
  assert.deepEqual(fields[3].value, Uint8Array.of(13, 14, 15, 16));
});

test("reads singular and repeated wire values with strict encodings", () => {
  const fields = parseWireFields(concatenate([
    encodeVarintField(1, 10),
    encodeVarintField(1, -1n),
    encodeStringField(2, "λ"),
    encodeBytesField(3, Uint8Array.of(1, 2)),
    encodeStringField(4, "first"),
    encodeStringField(4, "second"),
    encodeVarintField(5, 1),
    encodeVarintField(6, 7),
    encodeVarintField(6, 8),
    encodeBytesField(6, concatenate([encodeVarint(9), encodeVarint(10)])),
  ]));
  assert.equal(getVarint(fields, 1), (1n << 64n) - 1n);
  assert.equal(getInt32(fields, 1), -1);
  assert.equal(getBoolean(fields, 5), true);
  assert.equal(getBoolean(fields, 99), undefined);
  assert.equal(getString(fields, 2), "λ");
  assert.deepEqual(getBytes(fields, 3), Uint8Array.of(1, 2));
  assert.deepEqual(getRepeatedBytes(fields, 99), []);
  assert.deepEqual(getRepeatedStrings(fields, 99), []);
  assert.deepEqual(getRepeatedStrings(fields, 4), ["first", "second"]);
  assert.deepEqual(getRepeatedInt32(fields, 6), [7, 8, 9, 10]);
  assert.equal(getVarint(fields, 99), undefined);
  assert.equal(getBytes(fields, 99), undefined);
  assert.equal(getString(fields, 99), undefined);
  assert.deepEqual(getRepeatedInt32(fields, 99), []);

  const varintOnly = parseWireFields(encodeVarintField(1, 1));
  assert.throws(() => getBytes(varintOnly, 1), PluginWireError);
  assert.throws(() => getString(varintOnly, 1), PluginWireError);
  assert.throws(() => getRepeatedBytes(varintOnly, 1), PluginWireError);
  assert.throws(() => getRepeatedStrings(varintOnly, 1), PluginWireError);
  assert.throws(() => getVarint(parseWireFields(encodeStringField(1, "x")), 1), PluginWireError);
  assert.throws(() => getRepeatedInt32(parseWireFields(concatenate([tag(2, 5), Uint8Array.of(1, 2, 3, 4)])), 2), PluginWireError);
  assert.throws(() => getRepeatedInt32(parseWireFields(encodeBytesField(2, Uint8Array.of(0x80))), 2), PluginWireError);
  assert.throws(() => getString(parseWireFields(encodeBytesField(1, Uint8Array.of(0xff))), 1), /invalid UTF-8/i);
  assert.throws(() => getRepeatedStrings(parseWireFields(encodeBytesField(1, Uint8Array.of(0xff))), 1), /invalid UTF-8/i);
});

test("plugin strings preserve independent UTF-8 boundaries after a decoding error", () => {
  const broken = parseWireFields(concatenate([encodeStringField(3, "prefix"), encodeBytesField(3, Uint8Array.of(0xe2))]));
  assert.throws(() => getRepeatedStrings(broken, 3), /Field 3 contains invalid UTF-8/);
  const labels = ["", "\uFEFFname", "résumé", "東京", "🎯", "\uFEFF"];
  const fields = parseWireFields(concatenate(labels.flatMap((label) => [
    encodeStringField(3, label), encodeVarintField(4, 7),
  ])));
  assert.deepEqual(getRepeatedStrings(fields, 3), labels);
  assert.equal(getString(fields, 3), labels.at(-1));
  assert.deepEqual(getRepeatedBytes(fields, 3), labels.map((label) => new TextEncoder().encode(label)));
});

test("encodes fields and validates tags, varints, groups, and lengths", () => {
  assert.deepEqual(encodeStringField(1, "a"), Uint8Array.of(0x0a, 0x01, 0x61));
  assert.deepEqual(encodeBytesField(2, Uint8Array.of(1, 2)), Uint8Array.of(0x12, 0x02, 0x01, 0x02));
  assert.deepEqual(encodeMessageField(1, [encodeVarintField(1, 1)]), Uint8Array.of(0x0a, 0x02, 0x08, 0x01));
  assert.equal(getVarint(parseWireFields(encodeVarintField(16_384, (1n << 64n) - 1n)), 16_384), (1n << 64n) - 1n);
  assert.equal(getString(parseWireFields(encodeStringField(500, "x".repeat(130))), 500), "x".repeat(130));

  assert.throws(() => parseWireFields(Uint8Array.of(0x80)), /truncated.*varint/i);
  assert.throws(() => parseWireFields(Uint8Array.of(0)), /field number 0/);
  assert.throws(() => parseWireFields(tag(536_870_912, 0)), /field number 536870912/);
  assert.throws(() => parseWireFields(tag(1, 6)), /wire type 6/);
  assert.throws(() => parseWireFields(tag(1, 4)), /Unexpected end-group/);
  assert.throws(() => parseWireFields(concatenate([tag(1, 0), new Uint8Array(9).fill(0x80), Uint8Array.of(0x02)])), /exceeds 64 bits/);
  assert.throws(() => parseWireFields(concatenate([tag(1, 0), new Uint8Array(9).fill(0x80)])), /truncated.*varint/i);
  assert.throws(() => parseWireFields(concatenate([tag(1, 1), new Uint8Array(7)])), /truncated Protocol Buffers field/i);
  assert.throws(() => parseWireFields(concatenate([tag(1, 2), encodeVarint(BigInt(Number.MAX_SAFE_INTEGER) + 1n)])), /field length is too large/i);
  assert.throws(() => parseWireFields(Uint8Array.of(0x0a, 0x02, 0x01)), /truncated Protocol Buffers field/i);
  assert.throws(() => parseWireFields(concatenate([tag(1, 3), tag(2, 4)])), /Mismatched end-group/);
  assert.throws(() => parseWireFields(Uint8Array.of(0x0b)), /Unterminated group/);
  assert.throws(() => parseWireFields(Uint8Array.of(0x0b, 0x0e)), /wire type 6/);
});
