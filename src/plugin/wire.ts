import { PluginWireError } from '../error-definitions.js';
export interface WireField {
  readonly number: number;
  readonly wireType: number;
  readonly value: bigint | Uint8Array;
}

export { PluginWireError } from '../error-definitions.js';

export const DEFAULT_RECURSION_LIMIT = 100;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const utf8Encoder = new TextEncoder();

export function parseWireFields(bytes: Uint8Array): readonly WireField[] {
  const fields: WireField[] = [];
  const state = { offset: 0 };
  while (state.offset < bytes.length) {
    const { number, wireType } = readTag(bytes, state);
    if (wireType === 0) fields.push({ number, wireType, value: readVarint(bytes, state) });
    else if (wireType === 1) fields.push({ number, wireType, value: readSlice(bytes, state, 8) });
    else if (wireType === 2) {
      const length = readVarint(bytes, state);
      if (length > BigInt(Number.MAX_SAFE_INTEGER)) throw new PluginWireError("Protocol Buffers field length is too large.");
      fields.push({ number, wireType, value: readSlice(bytes, state, Number(length)) });
    } else if (wireType === 3) {
      skipGroup(bytes, state, number, 0);
    } else if (wireType === 4) {
      throw new PluginWireError("Unexpected end-group tag.");
    } else if (wireType === 5) {
      fields.push({ number, wireType, value: readSlice(bytes, state, 4) });
    }
  }
  return fields;
}

export function getVarint(fields: readonly WireField[], number: number): bigint | undefined {
  const field = lastField(fields, number);
  if (field === undefined) return undefined;
  if (field.wireType !== 0 || typeof field.value !== "bigint") throw new PluginWireError(`Field ${number} must use varint encoding.`);
  return field.value;
}

export function getInt32(fields: readonly WireField[], number: number): number | undefined {
  const value = getVarint(fields, number);
  return value === undefined ? undefined : Number(BigInt.asIntN(32, value));
}

export function getBoolean(fields: readonly WireField[], number: number): boolean | undefined {
  const value = getVarint(fields, number);
  return value === undefined ? undefined : value !== 0n;
}

export function getBytes(fields: readonly WireField[], number: number): Uint8Array | undefined {
  const field = lastField(fields, number);
  if (field === undefined) return undefined;
  if (field.wireType !== 2 || typeof field.value === "bigint") throw new PluginWireError(`Field ${number} must use length-delimited encoding.`);
  return field.value;
}

function decodeString(bytes: Uint8Array, number: number): string {
  try {
    return utf8Decoder.decode(bytes);
  } catch (error) {
    throw new PluginWireError(`Field ${number} contains invalid UTF-8: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function getString(fields: readonly WireField[], number: number): string | undefined {
  const bytes = getBytes(fields, number);
  return bytes === undefined ? undefined : decodeString(bytes, number);
}

function readRepeated<T>(fields: readonly WireField[], number: number, read: (bytes: Uint8Array, number: number) => T): T[] {
  const values: T[] = [];
  for (const field of fields) {
    if (field.number !== number) continue;
    if (field.wireType !== 2 || typeof field.value === "bigint") throw new PluginWireError(`Repeated field ${number} must use length-delimited encoding.`);
    values.push(read(field.value, number));
  }
  return values;
}

export function getRepeatedBytes(fields: readonly WireField[], number: number): readonly Uint8Array[] {
  return readRepeated(fields, number, (bytes) => bytes);
}

export function getRepeatedStrings(fields: readonly WireField[], number: number): readonly string[] {
  return readRepeated(fields, number, decodeString);
}

export function getRepeatedInt32(fields: readonly WireField[], number: number): readonly number[] {
  const result: number[] = [];
  for (const field of fields) {
    if (field.number !== number) continue;
    if (field.wireType === 0 && typeof field.value === "bigint") result.push(Number(BigInt.asIntN(32, field.value)));
    else if (field.wireType === 2 && field.value instanceof Uint8Array) {
      const state = { offset: 0 };
      while (state.offset < field.value.length) result.push(Number(BigInt.asIntN(32, readVarint(field.value, state))));
    } else throw new PluginWireError(`Repeated integer field ${number} has an invalid wire type.`);
  }
  return result;
}

export function encodeStringField(number: number, value: string): Uint8Array {
  return encodeLengthDelimitedField(number, utf8Encoder.encode(value));
}

export function encodeBytesField(number: number, value: Uint8Array): Uint8Array {
  return encodeLengthDelimitedField(number, value);
}

export function encodeVarintField(number: number, value: bigint | number): Uint8Array {
  return concatenate([encodeVarint((BigInt(number) << 3n)), encodeVarint(BigInt(value))]);
}

export function encodeMessageField(number: number, fields: readonly Uint8Array[]): Uint8Array {
  return encodeLengthDelimitedField(number, concatenate(fields));
}

function lastField(fields: readonly WireField[], number: number): WireField | undefined {
  for (let index = fields.length - 1; index >= 0; index--) if (fields[index]!.number === number) return fields[index];
  return undefined;
}

function readVarint(bytes: Uint8Array, state: { offset: number }): bigint {
  let value = 0n;
  for (let index = 0; index < 9; index++) {
    if (state.offset >= bytes.length) throw new PluginWireError("Truncated Protocol Buffers varint.");
    const current = bytes[state.offset++]!;
    value |= BigInt(current & 0x7f) << BigInt(index * 7);
    if ((current & 0x80) === 0) return value;
  }
  if (state.offset >= bytes.length) throw new PluginWireError("Truncated Protocol Buffers varint.");
  const finalByte = bytes[state.offset++]!;
  if (finalByte > 1) throw new PluginWireError("Protocol Buffers varint exceeds 64 bits.");
  return value | (BigInt(finalByte) << 63n);
}

function readSlice(bytes: Uint8Array, state: { offset: number }, length: number): Uint8Array {
  if (!Number.isSafeInteger(length) || length < 0 || length > bytes.length - state.offset) {
    throw new PluginWireError("Truncated Protocol Buffers field.");
  }
  const start = state.offset;
  state.offset += length;
  return bytes.subarray(start, state.offset);
}

function readTag(bytes: Uint8Array, state: { offset: number }): { number: number; wireType: number } {
  const tag = readVarint(bytes, state);
  const fieldNumber = tag >> 3n;
  const wireType = Number(tag & 7n);
  if (fieldNumber < 1n || fieldNumber > 536_870_911n) {
    throw new PluginWireError(`Invalid Protocol Buffers field number ${fieldNumber}.`);
  }
  if (wireType > 5) throw new PluginWireError(`Invalid Protocol Buffers wire type ${wireType}.`);
  return { number: Number(fieldNumber), wireType };
}

function skipGroup(bytes: Uint8Array, state: { offset: number }, startNumber: number, depth: number): void {
  if (depth >= DEFAULT_RECURSION_LIMIT) {
    throw new PluginWireError(`Protocol Buffers group recursion exceeds ${DEFAULT_RECURSION_LIMIT}.`);
  }
  while (state.offset < bytes.length) {
    const { number, wireType } = readTag(bytes, state);
    if (wireType === 4) {
      if (number !== startNumber) throw new PluginWireError("Mismatched end-group tag.");
      return;
    }
    if (wireType === 0) readVarint(bytes, state);
    else if (wireType === 1) readSlice(bytes, state, 8);
    else if (wireType === 2) {
      const length = readVarint(bytes, state);
      if (length > BigInt(Number.MAX_SAFE_INTEGER)) throw new PluginWireError("Protocol Buffers field length is too large.");
      readSlice(bytes, state, Number(length));
    } else if (wireType === 3) skipGroup(bytes, state, number, depth + 1);
    else readSlice(bytes, state, 4);
  }
  throw new PluginWireError("Unterminated group field.");
}

function encodeLengthDelimitedField(number: number, bytes: Uint8Array): Uint8Array {
  return concatenate([encodeVarint(BigInt(number) << 3n | 2n), encodeVarint(BigInt(bytes.length)), bytes]);
}

function encodeVarint(value: bigint): Uint8Array {
  const bytes: number[] = [];
  let remaining = BigInt.asUintN(64, value);
  while (remaining > 0x7fn) {
    bytes.push(Number(remaining & 0x7fn) | 0x80);
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return Uint8Array.from(bytes);
}

function concatenate(parts: readonly Uint8Array[]): Uint8Array {
  const length = parts.reduce((total, part) => total + part.length, 0);
  const output = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}
