import type {
  ExtensionDescriptor,
  FieldDescriptor,
  FieldType,
  MessageDescriptor,
  ScalarType,
  SchemaDescriptor,
} from "../schema.js";
import { normalizeTypeName, resolveExtensionDescriptor, resolveMessageDescriptor, SchemaRegistry } from "./registry.js";
import { ExtensionSet } from "./extensions.js";
import { WireFormatError } from '../error-definitions.js';


export const unknownFieldsSymbol: unique symbol = Symbol.for("buffers-protocol.unknown-fields") as never;
// An unknown field may be a future oneof alternative. Keep its position
// with the fragments so plain-object adapters can pass the array through.
const oneofPositions = Symbol.for("buffers-protocol.oneof-positions");
export type UnknownFields = readonly Uint8Array[] & { [oneofPositions]?: Map<string, number> };
export const DEFAULT_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
export const MAX_MESSAGE_RECURSION = 512;
/** The nesting limit of generated code, and the default of the general codec. */
export const MAX_GENERATED_RECURSION = 100;

export interface MessageWithUnknownFields {
  [unknownFieldsSymbol]?: readonly Uint8Array[];
}

export interface MessageWithExtensions {
  $extensions?: ExtensionSet<string>;
}

export type MessageValue = Record<string, unknown> & MessageWithUnknownFields & MessageWithExtensions;

export interface EncodeOptions {
  readonly deterministic?: boolean;
  readonly checkRequired?: boolean;
  readonly recursionLimit?: number;
}

const checkedEncodeTree = Symbol();
type WriteOptions = EncodeOptions & { readonly [checkedEncodeTree]?: true };

export interface DecodeOptions {
  readonly preserveUnknownFields?: boolean;
  readonly checkRequired?: boolean;
  readonly recursionLimit?: number;
  /** Total encoded size, including nested messages, field tags and lengths. Zero admits an empty input. */
  readonly maxBytes?: number;
  /** Omit empty extension storage on Proto3 messages without extension ranges. Defaults to true. */
  readonly omitEmptyExtensions?: boolean;
}

export { WireFormatError } from '../error-definitions.js';

const utf8Encoder = new TextEncoder();
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lenientUtf8Decoder = new TextDecoder("utf-8", { ignoreBOM: true });

class Writer {
  private static readonly available: Writer[] = [];

  static acquire(): Writer {
    return this.available.pop() ?? new Writer();
  }

  private buffer = new Uint8Array(128);
  private view = new DataView(this.buffer.buffer);
  private length = 0;

  get size(): number {
    return this.length;
  }

  finish(): Uint8Array {
    const result = this.buffer.slice(0, this.length);
    if (this.buffer.length <= 4096 && Writer.available.length < 8) {
      this.buffer.fill(0, 0, this.length);
      this.length = 0;
      Writer.available.push(this);
    }
    return result;
  }

  writeByte(value: number): void {
    this.ensure(1);
    this.buffer[this.length++] = value & 0xff;
  }

  writeBytes(value: Uint8Array): void {
    this.ensure(value.length);
    this.buffer.set(value, this.length);
    this.length += value.length;
  }

  beginDelimited(): number {
    this.ensure(1);
    const start = this.length;
    this.length++;
    return start;
  }

  endDelimited(start: number): void {
    const length = this.length - start - 1;
    if (!Number.isSafeInteger(start) || start < 0 || length < 0 || length > 0xffff_ffff) {
      throw new WireFormatError("Invalid length-delimited writer position.");
    }
    let width = 1;
    for (let remaining = length; remaining >= 0x80; remaining >>>= 7) width++;
    if (width > 1) {
      this.ensure(width - 1);
      this.buffer.copyWithin(start + width, start + 1, this.length);
      this.length += width - 1;
    }
    let remaining = length, offset = start;
    while (remaining >= 0x80) {
      this.buffer[offset++] = (remaining & 0x7f) | 0x80;
      remaining >>>= 7;
    }
    this.buffer[offset] = remaining;
  }

  writeString(value: string, verify: boolean): void {
    const length = value.length;
    if (length > 1024) {
      const bytes = encodeUtf8(value, verify);
      this.writeUint32(bytes.length);
      this.writeBytes(bytes);
      return;
    }
    this.ensure(length * 3 + 2);
    const buffer = this.buffer;
    const start = this.length;
    let offset = start + (length < 0x80 ? 1 : 2);
    if (length <= 64) {
      let index = 0;
      for (; index < length; index++) {
        const code = value.charCodeAt(index);
        if (code > 0x7f) break;
        buffer[offset++] = code;
      }
      if (index === length) {
        buffer[start] = length;
        this.length = offset;
        return;
      }
      offset = start + 1;
    }
    if (verify) assertWellFormed(value);
    const { written } = utf8Encoder.encodeInto(value, buffer.subarray(offset));
    if (written >= 0x80 && length < 0x80) buffer.copyWithin(++offset, start + 1, start + 1 + written);
    if (written >= 0x80 || length >= 0x80) {
      buffer[start] = (written & 0x7f) | 0x80;
      buffer[start + 1] = written >>> 7;
    } else {
      buffer[start] = written;
    }
    this.length = offset + written;
  }

  writeVarint(value: bigint): void {
    this.ensure(10);
    // The next bytes hold the two halves until the varint replaces them.
    this.view.setBigInt64(this.length, value, true);
    let low = this.view.getUint32(this.length, true);
    let high = this.view.getUint32(this.length + 4, true);
    while (high !== 0) {
      this.buffer[this.length++] = (low & 0x7f) | 0x80;
      low = ((low >>> 7) | (high << 25)) >>> 0;
      high >>>= 7;
    }
    while (low >= 0x80) {
      this.buffer[this.length++] = (low & 0x7f) | 0x80;
      low >>>= 7;
    }
    this.buffer[this.length++] = low;
  }

  writeUint32(value: number): void {
    this.ensure(5);
    let remaining = value >>> 0;
    while (remaining >= 0x80) {
      this.buffer[this.length++] = (remaining & 0x7f) | 0x80;
      remaining >>>= 7;
    }
    this.buffer[this.length++] = remaining;
  }

  writeTag(fieldNumber: number, wireType: number): void {
    const tag = fieldNumber * 8 + wireType;
    if (Number.isInteger(tag) && tag >= 0 && tag <= 0xffff_ffff) this.writeUint32(tag);
    else this.writeVarint((BigInt(fieldNumber) << 3n) | BigInt(wireType));
  }

  writeFixed32(value: number): void {
    this.ensure(4);
    this.view.setUint32(this.length, value >>> 0, true);
    this.length += 4;
  }

  writeSFixed32(value: number): void {
    this.ensure(4);
    this.view.setInt32(this.length, value, true);
    this.length += 4;
  }

  writeFloat32(value: number): void {
    this.ensure(4);
    this.view.setFloat32(this.length, value, true);
    this.length += 4;
  }

  writeFixed64(value: bigint): void {
    this.ensure(8);
    this.view.setBigUint64(this.length, BigInt.asUintN(64, value), true);
    this.length += 8;
  }

  writeSFixed64(value: bigint): void {
    this.ensure(8);
    this.view.setBigInt64(this.length, value, true);
    this.length += 8;
  }

  writeFloat64(value: number): void {
    this.ensure(8);
    this.view.setFloat64(this.length, value, true);
    this.length += 8;
  }

  private ensure(additional: number): void {
    const required = this.length + additional;
    if (required <= this.buffer.length) return;
    let capacity = this.buffer.length;
    while (capacity < required) capacity = Math.max(capacity * 2, 128);
    const next = new Uint8Array(capacity);
    next.set(this.buffer.subarray(0, this.length));
    this.buffer = next;
    this.view = new DataView(next.buffer);
  }
}

type FixedScalar = "fixed32" | "sfixed32" | "float" | "fixed64" | "sfixed64" | "double";

function isFixedScalar(type: FieldType): type is FixedScalar {
  if (typeof type !== "string") return false;
  const wire = scalarWireType(type);
  return wire === 1 || wire === 5;
}

class Reader {
  private offset = 0;
  private limit: number;
  private view: DataView | undefined;

  constructor(private readonly bytes: Uint8Array) {
    this.limit = bytes.length;
    if (bytes.buffer.byteLength === 0) this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  private dataView(): DataView {
    return this.view ??= new DataView(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength);
  }

  get position(): number {
    return this.offset;
  }

  get remaining(): number {
    return this.limit - this.offset;
  }

  get done(): boolean {
    return this.offset === this.limit;
  }

  readByte(): number {
    if (this.offset >= this.limit) throw new WireFormatError("Truncated Protocol Buffers input.");
    return this.bytes[this.offset++]!;
  }

  readVarint(): bigint {
    const first = this.offset < this.limit ? this.bytes[this.offset] : undefined;
    if (first !== undefined && first < 0x80) {
      this.offset++;
      return BigInt(first);
    }
    if (first !== undefined) {
      const second = this.offset + 1 < this.limit ? this.bytes[this.offset + 1] : undefined;
      if (second !== undefined && second < 0x80) {
        this.offset += 2;
        return BigInt((first & 0x7f) | (second << 7));
      }
      const third = this.offset + 2 < this.limit ? this.bytes[this.offset + 2] : undefined;
      if (second !== undefined && third !== undefined && third < 0x80) {
        this.offset += 3;
        return BigInt((first & 0x7f) | ((second & 0x7f) << 7) | (third << 14));
      }
    }
    // Split at bit 32, in the middle of the fifth byte. Wide identifiers need
    // only one bigint join even when the wire value takes all ten bytes.
    let low = 0;
    for (let shift = 0; shift < 28; shift += 7) {
      const byte = this.readByte();
      low |= (byte & 0x7f) << shift;
      if (byte < 0x80) return BigInt(low);
    }
    const fifth = this.readByte();
    low = (low | (fifth << 28)) >>> 0;
    let high = (fifth & 0x70) >>> 4;
    if (fifth < 0x80) return BigInt(low + high * 0x1_0000_0000);
    for (let shift = 3; shift < 31; shift += 7) {
      const byte = this.readByte();
      high |= (byte & 0x7f) << shift;
      if (byte < 0x80) {
        if (high < 0x20_0000) return BigInt(low + high * 0x1_0000_0000);
        return BigInt(low) | (BigInt(high) << 32n);
      }
    }
    const finalByte = this.readByte();
    if (finalByte > 1) throw new WireFormatError("Varint exceeds 64 bits.");
    return BigInt(low) | (BigInt((high | (finalByte << 31)) >>> 0) << 32n);
  }

  readBoolean(): boolean {
    const first = this.offset < this.limit ? this.bytes[this.offset] : undefined;
    if (first !== undefined && first < 0x80) {
      this.offset++;
      return first !== 0;
    }
    return this.readVarint() !== 0n;
  }

  readSint32(): number {
    const value = this.readUint32();
    return (value >>> 1) ^ -(value & 1);
  }

  readSint64(): bigint {
    const first = this.offset < this.limit ? this.bytes[this.offset] : undefined;
    if (first !== undefined && first < 0x80) {
      this.offset++;
      return BigInt((first >>> 1) ^ -(first & 1));
    }
    if (first !== undefined) {
      const second = this.offset + 1 < this.limit ? this.bytes[this.offset + 1] : undefined;
      if (second !== undefined && second < 0x80) {
        this.offset += 2;
        const value = (first & 0x7f) | (second << 7);
        return BigInt((value >>> 1) ^ -(value & 1));
      }
      const third = this.offset + 2 < this.limit ? this.bytes[this.offset + 2] : undefined;
      if (second !== undefined && third !== undefined && third < 0x80) {
        this.offset += 3;
        const value = (first & 0x7f) | ((second & 0x7f) << 7) | (third << 14);
        return BigInt((value >>> 1) ^ -(value & 1));
      }
    }
    const value = this.readVarint();
    return (value >> 1n) ^ -(value & 1n);
  }

  readString(verify: boolean): string {
    const length = this.readLength();
    if (length <= 64) {
      const end = this.offset + length;
      let value = "";
      for (let index = this.offset; index < end; index++) {
        const byte = this.bytes[index]!;
        if (byte > 0x7f) return decodeUtf8(this.readBytes(length), verify);
        value += String.fromCharCode(byte);
      }
      this.offset = end;
      return value;
    }
    return decodeUtf8(this.readBytes(length), verify);
  }

  readUint32(): number {
    const first = this.offset < this.limit ? this.bytes[this.offset] : undefined;
    if (first !== undefined && first < 0x80) {
      this.offset++;
      return first;
    }
    if (first !== undefined) {
      const second = this.offset + 1 < this.limit ? this.bytes[this.offset + 1] : undefined;
      if (second !== undefined && second < 0x80) {
        this.offset += 2;
        return (first & 0x7f) | (second << 7);
      }
      const third = this.offset + 2 < this.limit ? this.bytes[this.offset + 2] : undefined;
      if (second !== undefined && third !== undefined && third < 0x80) {
        this.offset += 3;
        return (first & 0x7f) | ((second & 0x7f) << 7) | (third << 14);
      }
    }
    const position = this.offset;
    const limit = this.limit;
    const bytes = this.bytes;
    if (position + 3 < limit) {
      const fourth = bytes[position + 3]!;
      const low = (bytes[position]! & 0x7f) | ((bytes[position + 1]! & 0x7f) << 7) |
        ((bytes[position + 2]! & 0x7f) << 14) | ((fourth & 0x7f) << 21);
      if (fourth < 0x80) {
        this.offset = position + 4;
        return low;
      }
      if (position + 4 < limit) {
        const fifth = bytes[position + 4]!;
        const value = (low | (fifth << 28)) >>> 0;
        if (fifth < 0x80) {
          this.offset = position + 5;
          return value;
        }
        // Negative int32 values may be sign-extended to ten bytes.
        if (position + 9 < limit &&
          (bytes[position + 5]! & bytes[position + 6]! & bytes[position + 7]! & bytes[position + 8]! & 0x80) !== 0 &&
          bytes[position + 9]! <= 1) {
          this.offset = position + 10;
          return value;
        }
      }
    }
    return Number(BigInt.asUintN(32, this.readVarint()));
  }

  // Tags and common lengths fit in five bytes. Keep all 35 bits so that
  // invalid field numbers cannot wrap to a valid uint32. The full reader
  // handles truncated or longer encodings with its usual cursor and errors.
  private readHeaderVarint(): number {
    let value = 0;
    const end = Math.min(this.offset + 5, this.limit);
    for (let i = this.offset, scale = 1; i < end; i++, scale *= 128) {
      const byte = this.bytes[i]!;
      value += (byte & 0x7f) * scale;
      if (byte < 0x80) {
        this.offset = i + 1;
        return value;
      }
    }
    return Number(this.readVarint());
  }

  readTag(): number | undefined {
    if (this.done) return undefined;
    const first = this.bytes[this.offset]!;
    if (first >= 8 && first < 0x80 && (first & 7) <= 5) {
      this.offset++;
      return first;
    }
    const start = this.offset;
    const raw = this.readHeaderVarint();
    if (this.offset - start > 5) throw new WireFormatError("Field tag exceeds 32 bits.");
    if (raw === 0) throw new WireFormatError("A field tag cannot be zero.");
    const fieldNumber = Math.floor(raw / 8);
    const wireType = raw & 7;
    if (fieldNumber < 1 || fieldNumber > 536_870_911) throw new WireFormatError(`Invalid field number ${fieldNumber}.`);
    if (wireType > 5) throw new WireFormatError(`Invalid wire type ${wireType}.`);
    return raw;
  }

  readLength(): number {
    const first = this.offset < this.limit ? this.bytes[this.offset] : undefined;
    if (first !== undefined && first < 0x80) {
      this.offset++;
      if (first > this.remaining) throw new WireFormatError("Length-delimited field extends past the end of the input.");
      return first;
    }
    const value = this.readHeaderVarint();
    if (!Number.isSafeInteger(value)) throw new WireFormatError("Length-delimited field is too large.");
    if (value > this.remaining) throw new WireFormatError("Length-delimited field extends past the end of the input.");
    return value;
  }

  skipVarint(): void {
    for (let i = 0; i < 9; i++) if (this.readByte() < 0x80) return;
    if (this.readByte() > 1) throw new WireFormatError("Varint exceeds 64 bits.");
  }

  skipBytes(length: number): void {
    if (!Number.isSafeInteger(length)) throw new WireFormatError("Invalid byte length.");
    if (length < 0 || length > this.remaining) throw new WireFormatError("Truncated Protocol Buffers input.");
    this.offset += length;
  }

  readBytes(length: number): Uint8Array {
    const start = this.offset;
    this.skipBytes(length);
    return this.bytes.subarray(start, this.offset);
  }

  readSubReader(): Reader {
    return new Reader(this.readBytes(this.readLength()));
  }

  enterDelimited(): number {
    const length = this.readLength();
    const previous = this.limit;
    this.limit = this.offset + length;
    return previous;
  }

  leaveDelimited(previous: number): void {
    if (!Number.isSafeInteger(previous) || this.offset !== this.limit || previous < this.limit || previous > this.bytes.length) {
      throw new WireFormatError("Invalid length-delimited reader position.");
    }
    this.limit = previous;
  }

  copyRange(start: number, end = this.offset): Uint8Array {
    // Buffer.slice() aliases its input. Plain Uint8Arrays can copy directly.
    if (this.bytes.constructor === Uint8Array) return this.bytes.slice(start, end);
    return new Uint8Array(this.bytes.subarray(start, end));
  }

  /** Decode the remaining bytes of a packed segment, even at unaligned offsets. */
  readPackedFixed(type: FixedScalar, values: unknown[]): void {
    const width = scalarWireType(type) === 5 ? 4 : 8;
    if (this.remaining % width !== 0) throw new WireFormatError(`Truncated ${type} value.`);
    const view = this.dataView(), end = this.limit;
    let i = this.offset;
    switch (type) {
      case "float": while (i < end) { values.push(view.getFloat32(i, true)); i += 4; } break;
      case "double": while (i < end) { values.push(view.getFloat64(i, true)); i += 8; } break;
      case "fixed32": while (i < end) { values.push(view.getUint32(i, true)); i += 4; } break;
      case "sfixed32": while (i < end) { values.push(view.getInt32(i, true)); i += 4; } break;
      case "fixed64": while (i < end) { values.push(view.getBigUint64(i, true)); i += 8; } break;
      case "sfixed64": while (i < end) { values.push(view.getBigInt64(i, true)); i += 8; } break;
    }
    this.offset = i;
  }

  readFixed32(): number {
    if (this.remaining < 4) throw new WireFormatError("Truncated fixed32 value.");
    const value = this.dataView().getUint32(this.offset, true);
    this.offset += 4;
    return value;
  }

  readSFixed32(): number {
    if (this.remaining < 4) throw new WireFormatError("Truncated sfixed32 value.");
    const value = this.dataView().getInt32(this.offset, true);
    this.offset += 4;
    return value;
  }

  readFloat32(): number {
    if (this.remaining < 4) throw new WireFormatError("Truncated float value.");
    const value = this.dataView().getFloat32(this.offset, true);
    this.offset += 4;
    return value;
  }

  readFixed64(): bigint {
    if (this.remaining < 8) throw new WireFormatError("Truncated fixed64 value.");
    const value = this.dataView().getBigUint64(this.offset, true);
    this.offset += 8;
    return value;
  }

  readSFixed64(): bigint {
    if (this.remaining < 8) throw new WireFormatError("Truncated sfixed64 value.");
    const value = this.dataView().getBigInt64(this.offset, true);
    this.offset += 8;
    return value;
  }

  readFloat64(): number {
    if (this.remaining < 8) throw new WireFormatError("Truncated double value.");
    const value = this.dataView().getFloat64(this.offset, true);
    this.offset += 8;
    return value;
  }
}

export { Reader as BinaryReader, Writer as BinaryWriter };

export function encodeMessage(
  schema: SchemaDescriptor,
  message: MessageDescriptor | string,
  value: object,
  options: EncodeOptions = {},
): Uint8Array {
  return encodeMessageAtDepth(schema, message, value, 0, options);
}

/** Preserve the recursion depth when generated encoders delegate a nested message. */
export function encodeMessageAtDepth(
  schema: SchemaDescriptor,
  message: MessageDescriptor | string,
  value: object,
  depth: number,
  options: EncodeOptions = {},
): Uint8Array {
  if (!Number.isSafeInteger(depth) || depth < 0) throw new WireFormatError("Message depth must be a non-negative integer.");
  const writer = Writer.acquire();
  writeMessageAtDepth(writer, schema, resolveMessageDescriptor(schema, message), value, depth, options);
  return writer.finish();
}

export function writeMessageAtDepth(
  writer: Writer,
  schema: SchemaDescriptor,
  descriptor: MessageDescriptor,
  value: unknown,
  depth: number,
  options: EncodeOptions = {},
): void {
  const messageValue = requireMessage(value, descriptor.fullName);
  const recursionLimit = checkedRecursionLimit(options.recursionLimit);
  const checkRequired = options.checkRequired ?? true;
  if (checkRequired) assertInitializedAtDepth(schema, descriptor, messageValue, depth, recursionLimit);
  // The full message tree has already been checked.
  const writeOptions: WriteOptions = checkRequired
    ? { checkRequired: false, deterministic: options.deterministic ?? false, [checkedEncodeTree]: true }
    : options;
  encodeMessageInto(writer, schema, descriptor, messageValue, writeOptions, depth, recursionLimit);
}

export function decodeMessage<T extends object = Record<string, unknown>>(
  schema: SchemaDescriptor,
  message: MessageDescriptor | string,
  bytes: Uint8Array,
  options: DecodeOptions = {},
): T {
  const descriptor = resolveMessageDescriptor(schema, message);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new WireFormatError("Message size limit must be a non-negative safe integer.");
  }
  if (bytes.length > maxBytes) throw new WireFormatError(`Input exceeds the configured ${maxBytes}-byte limit.`);
  const recursionLimit = checkedRecursionLimit(options.recursionLimit);
  let reader = new Reader(bytes);
  const scalarFields = 0 > recursionLimit ? undefined : getScalarDecodeFields(descriptor);
  const plan = scalarFields === undefined && recursionLimit >= 0 ? getPlannedDecodeFields(descriptor) : undefined;
  let decoded = scalarFields === undefined
    ? plan !== undefined
      ? decodePlannedMessage(schema, descriptor, plan, reader, options, 0, recursionLimit)
      : decodeMessageBody(schema, descriptor, reader, options, 0, recursionLimit)
    : decodeScalarMessage(schema, descriptor, scalarFields, reader, options, recursionLimit);
  const needsRequiredCheck = scalarFields === undefined || decoded === undefined;
  if (decoded === undefined) {
    reader = new Reader(bytes);
    decoded = decodeMessageBody(schema, descriptor, reader, options, 0, recursionLimit);
  }
  if (!reader.done) throw new WireFormatError("Message ended before all input bytes were consumed.");
  if (needsRequiredCheck && (options.checkRequired ?? true) && !canSkipDecodedRequiredCheck(schema, descriptor)
    && !isInitializedAtDepth(schema, descriptor, decoded, 0, recursionLimit)) {
    throw new WireFormatError(`Message ${descriptor.fullName} is missing a required field.`);
  }
  return decoded as T;
}

interface DecodedRequiredCheckPlan {
  readonly canSkip: boolean;
  readonly dependencies: readonly (readonly [string, MessageDescriptor | undefined])[];
}

const decodedRequiredCheckPlans = new WeakMap<SchemaDescriptor, WeakMap<MessageDescriptor, DecodedRequiredCheckPlan>>();
const MAX_REQUIRED_CHECK_DEPENDENCIES = 64;

export function canSkipDecodedRequiredCheck(schema: SchemaDescriptor, descriptor: MessageDescriptor): boolean {
  // Registered extensions may contain required fields.
  if (schema instanceof SchemaRegistry ? schema.hasExtensions : schema.extensions.size !== 0) return false;
  let plans = decodedRequiredCheckPlans.get(schema);
  if (plans === undefined) {
    plans = new WeakMap();
    decodedRequiredCheckPlans.set(schema, plans);
  }
  const cached = plans.get(descriptor);
  // A negative plan always uses the regular check, even if the schema later changes.
  if (cached !== undefined && (!cached.canSkip
    || cached.dependencies.every(([name, child]) => schema.messages.get(name) === child))) {
    return cached.canSkip;
  }

  const dependencies = new Map<string, MessageDescriptor | undefined>();
  const visited = new Set<MessageDescriptor>();
  const pending = [descriptor];
  let canSkip = true;
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (visited.has(current)) continue;
    visited.add(current);
    if (current.extensionRanges.length !== 0 || isMessageSetDescriptor(current)) {
      canSkip = false;
      break;
    }
    for (const field of current.fields) {
      if (field.presence === "required") {
        canSkip = false;
        break;
      }
      if (!isMessageType(field.type)) continue;
      // An omitted map value can create a message without passing through the depth check.
      if (field.mapKeyType !== undefined || (field.label !== "repeated" && field.presence !== "explicit")) {
        canSkip = false;
        break;
      }
      const child = schema.messages.get(field.type.message);
      dependencies.set(field.type.message, child);
      // Large schema graphs can cost more to validate than the decoded message.
      if (child === undefined || dependencies.size > MAX_REQUIRED_CHECK_DEPENDENCIES) {
        canSkip = false;
        break;
      }
      pending.push(child);
    }
    if (!canSkip) break;
  }
  plans.set(descriptor, { canSkip, dependencies: [...dependencies] });
  return canSkip;
}

export function createMessage(
  schema: SchemaDescriptor,
  message: MessageDescriptor | string,
  initial: object = {},
): MessageValue {
  const descriptor = resolveMessageDescriptor(schema, message);
  const initialValue = requireMessage(initial, descriptor.fullName);
  const result = newMessage(schema, descriptor);
  const initialExtensions = initialValue.$extensions;
  if (initialExtensions !== undefined) {
    const sourceExtensions = getExtensionSet({ $extensions: initialExtensions });
    if (sourceExtensions === undefined || sourceExtensions.extendee !== descriptor.fullName) {
      throw new WireFormatError(`Initial extensions must belong to ${descriptor.fullName}.`);
    }
    const targetExtensions = getExtensionSet(result)!;
    for (const [extension, value] of sourceExtensions) targetExtensions.set(extension, value);
  }
  for (const [key, value] of Object.entries(initialValue)) {
    if (key !== "$extensions") setOwn(result, key, value);
  }
  copyUnknownFields(initialValue, result, false);
  return result;
}

type FieldInitializer =
  | { readonly kind: "value"; readonly name: string; readonly value: unknown }
  | { readonly kind: "array" | "map" | "bytes"; readonly name: string }
  | { readonly kind: "default"; readonly name: string; readonly field: FieldDescriptor };

interface OneofGroup {
  readonly name: string;
  // Reuse the selected field's array when the oneof is the only check.
  readonly variants: Map<string, readonly FieldDescriptor[]>;
}

const noChecks: readonly FieldDescriptor[] = [];

interface MessageFields {
  readonly initializers: readonly FieldInitializer[];
  readonly checked: readonly FieldDescriptor[];
  readonly required: readonly FieldDescriptor[];
  readonly groupedChecks?: readonly (FieldDescriptor | OneofGroup)[];
}

const messageFields = new WeakMap<MessageDescriptor, MessageFields>();

function getMessageFields(descriptor: MessageDescriptor): MessageFields {
  const cached = messageFields.get(descriptor);
  if (cached !== undefined) return cached;
  const initializers: FieldInitializer[] = [];
  const checked: FieldDescriptor[] = [];
  const required: FieldDescriptor[] = [];
  const grouped: (FieldDescriptor | OneofGroup)[] = [];
  for (const field of descriptor.fields) {
    if (field.presence === "required") required.push(field);
    if (field.presence === "required" || isMessageType(field.type)) checked.push(field);
    if (field.oneof !== undefined && field.presence !== "required" && field.label !== "repeated"
      && field.mapKeyType === undefined && isMessageType(field.type)) {
      groupOneofField(grouped, field);
    } else if (field.presence === "required" || isMessageType(field.type)) {
      grouped.push(field);
    }
    if (field.oneof !== undefined) continue;
    const name = field.propertyName;
    if (field.mapKeyType !== undefined) initializers.push({ kind: "map", name });
    else if (field.label === "repeated") initializers.push({ kind: "array", name });
    else if (field.presence === "implicit") {
      if (field.defaultValue !== undefined || typeof field.type !== "string") {
        initializers.push({ kind: "default", name, field });
      } else if (field.type === "bytes") initializers.push({ kind: "bytes", name });
      else initializers.push({ kind: "value", name, value: defaultScalarValue(field.type) });
    }
  }
  const fields: MessageFields = grouped.length === checked.length
    ? { initializers, checked, required } : { initializers, checked: noChecks, required, groupedChecks: grouped };
  messageFields.set(descriptor, fields);
  return fields;
}

function groupOneofField(fields: (FieldDescriptor | OneofGroup)[], field: FieldDescriptor): void {
  const name = field.oneofPropertyName ?? toPropertyName(field.oneof!);
  const previous = fields[fields.length - 1];
  const group = previous !== undefined && "variants" in previous && previous.name === name
    ? previous : { name, variants: new Map<string, readonly FieldDescriptor[]>() };
  if (group !== previous) fields.push(group);
  group.variants.set(field.propertyName, [field]);
}

function newMessage(schema: SchemaDescriptor, descriptor: MessageDescriptor, omitEmptyExtensions = false): MessageValue {
  // Unlike Object.create(null), the literal makes an object with fast properties.
  const result = { __proto__: null } as unknown as MessageValue;
  if (!omitEmptyExtensions) result.$extensions = new ExtensionSet(descriptor.fullName);
  for (const initial of getMessageFields(descriptor).initializers) {
    switch (initial.kind) {
      case "value": result[initial.name] = initial.value; break;
      case "array": result[initial.name] = []; break;
      case "map": result[initial.name] = Object.create(null) as Record<string, unknown>; break;
      case "bytes": result[initial.name] = new Uint8Array(); break;
      case "default": result[initial.name] = defaultValue(schema, initial.field); break;
    }
  }
  return result;
}

function canOmitEmptyExtensions(descriptor: MessageDescriptor, options: DecodeOptions): boolean {
  return options.omitEmptyExtensions !== false && descriptor.syntax === "proto3"
    && descriptor.extensionRanges.length === 0 && !isMessageSetDescriptor(descriptor);
}

export function getFieldValue(
  schema: SchemaDescriptor,
  message: MessageDescriptor | string,
  value: object,
  fieldName: string,
): unknown {
  const descriptor = resolveMessageDescriptor(schema, message);
  const field = descriptor.fieldsByName.get(fieldName) ?? descriptor.fieldsByPropertyName.get(fieldName);
  if (field === undefined) throw new WireFormatError(`Field ${JSON.stringify(fieldName)} is not defined on ${descriptor.fullName}.`);
  const current = fieldValue(requireMessage(value, descriptor.fullName), field);
  if (current !== undefined && current !== null) return current;
  if (field.mapKeyType !== undefined) return Object.create(null) as Record<string, unknown>;
  if (field.label === "repeated") return [];
  return defaultFieldValue(schema, field);
}

export function hasField(
  schema: SchemaDescriptor,
  message: MessageDescriptor | string,
  value: object,
  fieldName: string,
): boolean {
  const descriptor = resolveMessageDescriptor(schema, message);
  const field = descriptor.fieldsByName.get(fieldName) ?? descriptor.fieldsByPropertyName.get(fieldName);
  if (field === undefined) throw new WireFormatError(`Field ${JSON.stringify(fieldName)} is not defined on ${descriptor.fullName}.`);
  const current = fieldValue(requireMessage(value, descriptor.fullName), field);
  return current !== undefined && current !== null;
}

export function clearField(
  schema: SchemaDescriptor,
  message: MessageDescriptor | string,
  value: object,
  fieldName: string,
): void {
  const descriptor = resolveMessageDescriptor(schema, message);
  const messageValue = requireMessage(value, descriptor.fullName);
  const field = descriptor.fieldsByName.get(fieldName) ?? descriptor.fieldsByPropertyName.get(fieldName);
  if (field === undefined) throw new WireFormatError(`Field ${JSON.stringify(fieldName)} is not defined on ${descriptor.fullName}.`);
  if (field.mapKeyType !== undefined || field.label === "repeated") {
    throw new WireFormatError(`Field ${field.name} does not track presence and cannot be cleared.`);
  }
  if (field.oneof !== undefined) {
    const oneofName = field.oneofPropertyName ?? toPropertyName(field.oneof);
    const selected = messageValue[oneofName] as { case?: string } | undefined;
    if (selected?.case === field.propertyName) delete messageValue[oneofName];
    return;
  }
  delete messageValue[field.propertyName];
}

export function getExtensionValue<Extendee extends string, Value>(
  schema: SchemaDescriptor,
  value: { readonly $extensions?: ExtensionSet<Extendee> },
  extension: ExtensionDescriptor<Extendee, Value>,
): Value {
  const registered = resolveExtensionDescriptor(schema, extension.extendee, extension.field.number);
  if (registered?.fullName !== extension.fullName) {
    throw new WireFormatError(`Extension ${extension.fullName} is not registered for ${extension.extendee}.`);
  }
  const messageValue = requireMessage(value as Record<string, unknown>, extension.extendee);
  const extensionSet = getExtensionSet(messageValue);
  if (extensionSet?.has(extension)) return extensionSet.get(extension) as Value;
  if (extension.field.label === "repeated") return [] as Value;
  const defaultValue = defaultFieldValue(schema, extension.field);
  if (defaultValue === undefined) {
    throw new WireFormatError(`Default value for extension ${extension.fullName} could not be resolved.`);
  }
  return defaultValue as Value;
}

export function isInitialized(
  schema: SchemaDescriptor,
  message: MessageDescriptor | string,
  value: object,
  recursionLimit = 100,
): boolean {
  const descriptor = resolveMessageDescriptor(schema, message);
  return isInitializedAtDepth(schema, descriptor, value, 0, checkedRecursionLimit(recursionLimit));
}

export function isInitializedAtDepth(
  schema: SchemaDescriptor,
  descriptor: MessageDescriptor,
  value: object,
  depth: number,
  recursionLimit: number,
): boolean {
  if (depth > recursionLimit) throw new WireFormatError(`Message recursion exceeds ${recursionLimit}.`);
  const messageValue = requireMessage(value, descriptor.fullName);
  const fields = getMessageFields(descriptor);
  const checks = fields.groupedChecks === undefined ? fields.checked : selectedFields(fields.groupedChecks, messageValue);
  for (const field of checks) {
    const current = fieldValue(messageValue, field);
    if (field.presence === "required" && (current === undefined || current === null)) return false;
    if (current === undefined || current === null) continue;
    if (field.mapKeyType !== undefined) {
      if (typeof field.type !== "string" && "message" in field.type) {
        const child = schema.messages.get(field.type.message);
        if (child === undefined) throw new WireFormatError(`Message ${field.type.message} is not registered.`);
        for (const childValue of Object.values(current as Record<string, unknown>)) {
          if (!isInitializedAtDepth(schema, child, requireMessage(childValue, child.fullName), depth + 1, recursionLimit)) return false;
        }
      }
    } else if (field.label === "repeated") {
      if (typeof field.type !== "string" && "message" in field.type) {
        const child = schema.messages.get(field.type.message);
        if (child === undefined) throw new WireFormatError(`Message ${field.type.message} is not registered.`);
        for (const childValue of current as unknown[]) {
          if (!isInitializedAtDepth(schema, child, requireMessage(childValue, child.fullName), depth + 1, recursionLimit)) return false;
        }
      }
    } else if (typeof field.type !== "string" && "message" in field.type) {
      const child = schema.messages.get(field.type.message);
      if (child === undefined) throw new WireFormatError(`Message ${field.type.message} is not registered.`);
      if (!isInitializedAtDepth(schema, child, requireMessage(current, child.fullName), depth + 1, recursionLimit)) return false;
    }
  }
  const extensionSet = getExtensionSet(messageValue);
  if (extensionSet !== undefined && !(extensionSet instanceof ExtensionSet && extensionSet.size === 0)) {
    for (const [extension, current] of extensionSet) {
      if (extension.extendee !== descriptor.fullName) throw new WireFormatError(`Extension ${extension.fullName} does not extend ${descriptor.fullName}.`);
      if (!isInitializedExtensionValue(schema, extension.field, current, depth, recursionLimit)) return false;
    }
  }
  return true;
}

function selectedFields(groups: readonly (FieldDescriptor | OneofGroup)[], value: MessageValue): readonly FieldDescriptor[] {
  const only = groups.length === 1 ? groups[0] : undefined;
  if (only !== undefined && "variants" in only) {
    const oneof = value[only.name] as { case?: string } | undefined;
    return (oneof?.case === undefined ? undefined : only.variants.get(oneof.case)) ?? noChecks;
  }
  const selected: FieldDescriptor[] = [];
  for (const check of groups) {
    if (!("variants" in check)) {
      selected.push(check);
      continue;
    }
    const oneof = value[check.name] as { case?: string } | undefined;
    const field = oneof?.case === undefined ? undefined : check.variants.get(oneof.case)?.[0];
    if (field !== undefined) selected.push(field);
  }
  return selected;
}

function isInitializedExtensionValue(
  schema: SchemaDescriptor,
  field: FieldDescriptor,
  value: unknown,
  depth: number,
  recursionLimit: number,
): boolean {
  if (value === undefined || value === null) return true;
  if (!isMessageType(field.type)) return true;
  const child = schema.messages.get(field.type.message);
  if (child === undefined) throw new WireFormatError(`Message ${field.type.message} is not registered.`);
  if (field.label === "repeated") {
    if (!Array.isArray(value)) throw new WireFormatError(`Extension field ${field.name} must be an array.`);
    for (const childValue of value) {
      if (!isInitializedAtDepth(schema, child, requireMessage(childValue, child.fullName), depth + 1, recursionLimit)) return false;
    }
    return true;
  }
  return isInitializedAtDepth(schema, child, requireMessage(value, child.fullName), depth + 1, recursionLimit);
}

export function cloneMessage<T extends object>(
  schema: SchemaDescriptor,
  message: MessageDescriptor | string,
  value: T,
): T {
  const descriptor = resolveMessageDescriptor(schema, message);
  const messageValue = requireMessage(value, descriptor.fullName);
  const sourceExtensions = getExtensionSet(messageValue);
  const cloned = newMessage(schema, descriptor, sourceExtensions === undefined && canOmitEmptyExtensions(descriptor, {}));
  for (const field of descriptor.fields) {
    if (field.oneof !== undefined) continue;
    const current = messageValue[field.propertyName];
    if (current === undefined) continue;
    if (field.mapKeyType !== undefined) {
      const map = Object.create(null) as Record<string, unknown>;
      for (const [key, mapValue] of Object.entries(current as Record<string, unknown>)) {
        setOwn(map, key, cloneFieldValue(schema, field, mapValue));
      }
      setOwn(cloned, field.propertyName, map);
    } else if (field.label === "repeated") {
      setOwn(cloned, field.propertyName, (current as unknown[]).map((item) => cloneFieldValue(schema, field, item)));
    } else {
      setOwn(cloned, field.propertyName, cloneFieldValue(schema, field, current));
    }
  }
  for (const [oneofName, fields] of descriptor.oneofs) {
    const propertyName = fields[0]?.oneofPropertyName ?? toPropertyName(oneofName);
    const current = messageValue[propertyName] as { case?: string; value?: unknown } | undefined;
    if (current === undefined || current.case === undefined) continue;
    const field = fields.find((candidate) => candidate.propertyName === current.case);
    if (field !== undefined) setOwn(cloned, propertyName, { case: current.case, value: cloneFieldValue(schema, field, current.value) });
  }
  if (sourceExtensions !== undefined) {
    const targetExtensions = getExtensionSet(cloned)!;
    for (const [extension, extensionValue] of sourceExtensions) {
      targetExtensions.set(extension, cloneExtensionValue(schema, extension, extensionValue));
    }
  }
  copyUnknownFields(messageValue, cloned, true);
  return cloned as T;
}

interface ScalarEncodeField {
  readonly field: FieldDescriptor;
  readonly tag: number;
}

const scalarEncodeTypes = new Set<ScalarType>([
  "int32", "uint32", "int64", "uint64", "sint32", "sint64", "bool", "string", "bytes",
]);
const scalarEncodeDescriptors = new WeakMap<MessageDescriptor, readonly ScalarEncodeField[] | null>();

function getScalarEncodeFields(descriptor: MessageDescriptor): readonly ScalarEncodeField[] | undefined {
  const cached = scalarEncodeDescriptors.get(descriptor);
  if (cached !== undefined) return cached ?? undefined;
  const fields: ScalarEncodeField[] = [];
  if (descriptor.extensionRanges.length !== 0) {
    scalarEncodeDescriptors.set(descriptor, null);
    return undefined;
  }
  for (const field of descriptor.fields) {
    if (typeof field.type !== "string" || field.presence !== "implicit" || field.label === "repeated"
      || field.oneof !== undefined || field.mapKeyType !== undefined || field.defaultValue !== undefined
      || !Number.isInteger(field.number) || field.number < 1 || field.number > 0x1fff_ffff
      || !scalarEncodeTypes.has(field.type)) {
      scalarEncodeDescriptors.set(descriptor, null);
      return undefined;
    }
    fields.push({ field, tag: field.number * 8 + scalarWireType(field.type) });
  }
  scalarEncodeDescriptors.set(descriptor, fields);
  return fields;
}

function encodeScalarMessageInto(writer: Writer, fields: readonly ScalarEncodeField[], value: MessageValue): void {
  for (const { field, tag } of fields) {
    const current = value[field.propertyName];
    if (current === undefined || current === null) continue;
    switch (field.type) {
      case "int32": {
        if (current === 0) break;
        writer.writeUint32(tag);
        writeInt32(writer, requireInt32(current, field.name));
        break;
      }
      case "uint32": {
        if (current === 0) break;
        writer.writeUint32(tag);
        writer.writeUint32(requireUnsigned32(current, field.name));
        break;
      }
      case "int64": {
        if (current === 0n) break;
        writer.writeUint32(tag);
        writer.writeVarint(requireInt64(current, field.name));
        break;
      }
      case "uint64": {
        if (current === 0n) break;
        writer.writeUint32(tag);
        writer.writeVarint(requireUint64(current, field.name));
        break;
      }
      case "sint32": {
        if (current === 0) break;
        writer.writeUint32(tag);
        const n = requireInt32(current, field.name);
        writer.writeUint32(((n << 1) ^ (n >> 31)) >>> 0);
        break;
      }
      case "sint64": {
        if (current === 0n) break;
        writer.writeUint32(tag);
        const n = requireInt64(current, field.name);
        writer.writeVarint((n << 1n) ^ (n >> 63n));
        break;
      }
      case "bool": {
        if (current === false) break;
        writer.writeUint32(tag);
        if (typeof current !== "boolean") throw new WireFormatError(`Field ${field.name} must be a boolean.`);
        writer.writeByte(1);
        break;
      }
      case "string": {
        if (current === "") break;
        writer.writeUint32(tag);
        if (typeof current !== "string") throw new WireFormatError(`Field ${field.name} must be a string.`);
        writer.writeString(current, field.utf8Validation !== "none");
        break;
      }
      case "bytes": {
        if (current instanceof Uint8Array && current.length === 0) break;
        writer.writeUint32(tag);
        if (!(current instanceof Uint8Array)) throw new WireFormatError(`Field ${field.name} must be a Uint8Array.`);
        writer.writeVarint(BigInt(current.length));
        writer.writeBytes(current);
        break;
      }
    }
  }
}

interface EncodeFieldGroups {
  readonly groups: readonly (FieldDescriptor | OneofGroup)[];
  readonly selection?: {
    readonly name: string;
    readonly variants: ReadonlyMap<string, readonly FieldDescriptor[]>;
    readonly unselected: readonly FieldDescriptor[];
  };
}

const encodeFieldGroups = new WeakMap<MessageDescriptor, EncodeFieldGroups | null>();

function singleEncodeSelection(groups: readonly (FieldDescriptor | OneofGroup)[]): EncodeFieldGroups["selection"] {
  const index = groups.findIndex((group) => "variants" in group);
  if (index < 0 || groups.length < 2 || groups.slice(index + 1).some((group) => "variants" in group)) return undefined;
  const group = groups[index] as OneofGroup;
  const before = groups.slice(0, index) as FieldDescriptor[];
  const after = groups.slice(index + 1) as FieldDescriptor[];
  const unselected = [...before, ...after];
  // Bound the number of field references retained for large messages.
  if (group.variants.size * unselected.length > 512) return undefined;
  const variants = new Map<string, readonly FieldDescriptor[]>();
  for (const [name, [field]] of group.variants) {
    if (field !== undefined) variants.set(name, [...before, field, ...after]);
  }
  return { name: group.name, variants, unselected };
}

function getEncodeFields(descriptor: MessageDescriptor, value: MessageValue): readonly FieldDescriptor[] {
  if (descriptor.oneofs.size === 0) return descriptor.fields;
  let plan = encodeFieldGroups.get(descriptor);
  if (plan === undefined) {
    const fields: (FieldDescriptor | OneofGroup)[] = [];
    for (const field of descriptor.fields) {
      if (field.oneof === undefined) fields.push(field);
      else groupOneofField(fields, field);
    }
    if (fields.length < descriptor.fields.length) {
      const selection = singleEncodeSelection(fields);
      plan = selection === undefined ? { groups: fields } : { groups: fields, selection };
    } else {
      plan = null;
    }
    encodeFieldGroups.set(descriptor, plan);
  }
  if (plan === null) return descriptor.fields;
  if (plan.selection !== undefined) {
    const selected = value[plan.selection.name] as { case?: string } | undefined;
    return (selected?.case === undefined ? undefined : plan.selection.variants.get(selected.case)) ?? plan.selection.unselected;
  }
  return selectedFields(plan.groups, value);
}

function encodeMessageInto(
  writer: Writer,
  schema: SchemaDescriptor,
  descriptor: MessageDescriptor,
  value: MessageValue,
  options: EncodeOptions,
  depth: number,
  recursionLimit: number,
): void {
  if (depth > recursionLimit) throw new WireFormatError(`Message recursion exceeds ${recursionLimit}.`);
  assertKnownFields(descriptor, value);
  assertOneofSelections(descriptor, value);
  if ((options as WriteOptions)[checkedEncodeTree]) {
    // A getter may have changed a message since the tree was checked.
    for (const field of getMessageFields(descriptor).required) {
      const current = fieldValue(value, field);
      if (current === undefined || current === null) {
        throw new WireFormatError(`Message ${descriptor.fullName} is missing a required field.`);
      }
    }
  }
  const scalarFields = options.deterministic ? undefined : getScalarEncodeFields(descriptor);
  if (scalarFields !== undefined) {
    encodeScalarMessageInto(writer, scalarFields, value);
    encodeExtensionsInto(writer, schema, descriptor, value, options, depth, recursionLimit);
    writeUnknownFields(writer, value);
    return;
  }
  const positions = descriptor.oneofs.size > 0 ? getOneofPositions(value) : undefined;
  let deferred: { after: number; field: FieldDescriptor; current: unknown }[] | undefined;
  const fields = options.deterministic
    ? [...descriptor.fields].sort((a, b) => a.number - b.number)
    : getEncodeFields(descriptor, value);
  for (const field of fields) {
    const current = fieldValue(value, field);
    if (current === undefined || current === null) continue;
    if (positions !== undefined && field.oneof !== undefined) {
      const after = positions.get(field.oneofPropertyName ?? toPropertyName(field.oneof));
      if (after !== undefined) {
        (deferred ??= []).push({ after, field, current });
        continue;
      }
    }
    if (field.mapKeyType !== undefined) {
      encodeMapField(writer, schema, field, current as Record<string, unknown>, options, depth, recursionLimit);
    } else if (field.label === "repeated") {
      if (!Array.isArray(current)) throw new WireFormatError(`Field ${descriptor.fullName}.${field.name} must be an array.`);
      if (field.packed && current.length > 0) {
        writePackedValues(writer, field, current);
      } else {
        for (const item of current) {
          writeFieldValue(writer, schema, field, item, options, depth, recursionLimit);
        }
      }
    } else {
      if (field.presence === "implicit" && isDefault(schema, field, current)) continue;
      writeFieldValue(writer, schema, field, current, options, depth, recursionLimit);
    }
  }
  encodeExtensionsInto(writer, schema, descriptor, value, options, depth, recursionLimit);
  if (deferred === undefined) return writeUnknownFields(writer, value);
  const unknown = value[unknownFieldsSymbol] ?? [];
  let index = 0;
  // Different oneofs can appear on opposite sides of the same unknown.
  for (const { after, field, current } of deferred.sort((a, b) => a.after - b.after)) {
    while (index < after && index < unknown.length) writer.writeBytes(unknown[index++]!);
    writeFieldValue(writer, schema, field, current, options, depth, recursionLimit);
  }
  while (index < unknown.length) writer.writeBytes(unknown[index++]!);
}

function encodeExtensionsInto(
  writer: Writer,
  schema: SchemaDescriptor,
  descriptor: MessageDescriptor,
  value: MessageValue,
  options: EncodeOptions,
  depth: number,
  recursionLimit: number,
): void {
  const extensionSet = getExtensionSet(value);
  if (extensionSet !== undefined && !(extensionSet instanceof ExtensionSet && extensionSet.size === 0)) {
    const extensions = [...extensionSet].sort((left, right) => options.deterministic
      ? left[0].field.number - right[0].field.number || compareText(left[0].fullName, right[0].fullName)
      : 0);
    for (const [extension, extensionValue] of extensions) {
      if (extension.extendee !== descriptor.fullName) throw new WireFormatError(`Extension ${extension.fullName} does not extend ${descriptor.fullName}.`);
      if (!descriptor.extensionRanges.some((range) => extension.field.number >= range.start && extension.field.number <= range.end)) {
        throw new WireFormatError(`Extension ${extension.fullName} uses a field number outside ${descriptor.fullName}'s extension ranges.`);
      }
      const registered = resolveExtensionDescriptor(schema, descriptor.fullName, extension.field.number);
      if (registered === undefined || registered.fullName !== extension.fullName) {
        throw new WireFormatError(`Extension ${extension.fullName} is not registered for ${descriptor.fullName}.`);
      }
      if (isMessageSetDescriptor(descriptor)) {
        encodeMessageSetExtension(writer, schema, extension, extensionValue, options, depth, recursionLimit);
      } else {
        encodePresentField(writer, schema, extension.field, extensionValue, options, depth, recursionLimit);
      }
    }
  }
}

/** Remember how many unknown fields preceded the last known case of a oneof. */
export function keepOneofPosition(unknown: UnknownFields | undefined, property: string): void {
  if (unknown === undefined || unknown.length === 0) return;
  let positions = unknown[oneofPositions];
  if (positions === undefined) {
    positions = new Map();
    Object.defineProperty(unknown, oneofPositions, { value: positions });
  }
  positions.set(property, unknown.length);
}

/** Generated writers delegate interleaved unknown fields to the general codec. */
export function hasOrderedOneofs(value: object): boolean {
  return getOneofPositions(value) !== undefined;
}

/** Write extensions and unknown fields after generated field encoding. */
export function writeBinaryMessageTail(writer: Writer, schema: SchemaDescriptor, descriptor: MessageDescriptor, value: object, depth = 0): void {
  const message = value as MessageValue;
  if (message.$extensions !== undefined) encodeExtensionsInto(writer, schema, descriptor, message, {}, depth, 100);
  writeUnknownFields(writer, message);
}

function encodePresentField(
  writer: Writer,
  schema: SchemaDescriptor,
  field: FieldDescriptor,
  current: unknown,
  options: EncodeOptions,
  depth: number,
  recursionLimit: number,
): void {
  if (current === undefined || current === null) return;
  if (field.label === "repeated") {
    if (!Array.isArray(current)) throw new WireFormatError(`Field ${field.name} must be an array.`);
    if (field.packed && current.length > 0) {
      writePackedValues(writer, field, current);
    } else {
      for (const item of current) writeFieldValue(writer, schema, field, item, options, depth, recursionLimit);
    }
  } else {
    if (field.presence === "implicit" && isDefault(schema, field, current)) return;
    writeFieldValue(writer, schema, field, current, options, depth, recursionLimit);
  }
}

function encodeMessageSetExtension(
  writer: Writer,
  schema: SchemaDescriptor,
  extension: ExtensionDescriptor,
  value: unknown,
  options: EncodeOptions,
  depth: number,
  recursionLimit: number,
): void {
  if (value === undefined || value === null) return;
  if (extension.field.label !== "optional" || extension.field.group === true || !isMessageType(extension.field.type)) {
    throw new WireFormatError(`Extension ${extension.fullName} is not a valid MessageSet extension.`);
  }
  const child = resolveMessageDescriptor(schema, extension.field.type.message);
  const messageValue = requireMessage(value, child.fullName);
  if (options.checkRequired ?? true) assertInitializedAtDepth(schema, child, messageValue, depth + 1, recursionLimit);
  const payload = Writer.acquire();
  encodeMessageInto(payload, schema, child, messageValue, options, depth + 1, recursionLimit);
  const bytes = payload.finish();
  writer.writeTag(1, 3);
  writer.writeTag(2, 0);
  writer.writeVarint(BigInt(extension.field.number));
  writer.writeTag(3, 2);
  writer.writeVarint(BigInt(bytes.length));
  writer.writeBytes(bytes);
  writer.writeTag(1, 4);
}

type PlannedDecodeField =
  | {
    readonly kind: "scalar";
    readonly name: string;
    readonly type: ScalarType;
    readonly wire: number;
    readonly repeated: boolean;
    readonly packable: boolean;
    readonly utf8: FieldDescriptor["utf8Validation"];
  }
  | {
    readonly kind: "message";
    readonly name: string;
    readonly child: string;
    readonly repeated: boolean;
  }
  | {
    readonly kind: "enum";
    readonly name: string;
    readonly descriptor: FieldDescriptor;
    readonly enumName: string;
    readonly repeated: boolean;
  };

interface PlannedDecodeFields {
  readonly fields: readonly (PlannedDecodeField | undefined)[];
}

const plannedDecodeFields = new WeakMap<MessageDescriptor, PlannedDecodeFields | null>();

function getPlannedDecodeFields(descriptor: MessageDescriptor): PlannedDecodeFields | undefined {
  const cached = plannedDecodeFields.get(descriptor);
  if (cached !== undefined) return cached ?? undefined;
  if (descriptor.extensionRanges.length !== 0 || isMessageSetDescriptor(descriptor)) {
    plannedDecodeFields.set(descriptor, null);
    return undefined;
  }
  const fields: (PlannedDecodeField | undefined)[] = [];
  for (const field of descriptor.fields) {
    const message = isMessageType(field.type);
    if (!Number.isInteger(field.number) || field.number < 1 || field.number > 64
      || field.oneof !== undefined || field.mapKeyType !== undefined
      || (field.label !== "repeated" && field.presence !== "explicit" && (message || field.presence !== "implicit"))) {
      plannedDecodeFields.set(descriptor, null);
      return undefined;
    }
    const repeated = field.label === "repeated";
    if (typeof field.type === "string") {
      fields[field.number] = {
        kind: "scalar", name: field.propertyName, type: field.type, wire: scalarWireType(field.type),
        repeated, packable: field.type !== "string" && field.type !== "bytes", utf8: field.utf8Validation,
      };
    } else if (isMessageType(field.type) && field.messageEncoding === "length-delimited") {
      fields[field.number] = {
        kind: "message", name: field.propertyName, child: normalizeTypeName(field.type.message), repeated,
      };
    } else if ("enum" in field.type) {
      fields[field.number] = {
        kind: "enum", name: field.propertyName, descriptor: field, enumName: field.type.enum, repeated,
      };
    } else {
      plannedDecodeFields.set(descriptor, null);
      return undefined;
    }
  }
  const plan = { fields };
  plannedDecodeFields.set(descriptor, plan);
  return plan;
}

function decodePlannedMessage(
  schema: SchemaDescriptor,
  descriptor: MessageDescriptor,
  plan: PlannedDecodeFields,
  reader: Reader,
  options: DecodeOptions,
  depth: number,
  recursionLimit: number,
  initial?: MessageValue,
): MessageValue | undefined {
  if (depth > recursionLimit) throw new WireFormatError(`Message recursion exceeds ${recursionLimit}.`);
  const result = initial ?? newMessage(schema, descriptor, canOmitEmptyExtensions(descriptor, options));
  let unknownFields = initial?.[unknownFieldsSymbol] as Uint8Array[] | undefined;
  while (!reader.done) {
    const start = reader.position;
    const tag = reader.readTag()!;
    const number = tag >>> 3;
    const wire = tag & 7;
    const field = plan.fields[number];
    if (field === undefined) {
      // Registered extensions and groups use the regular decoder.
      if (wire === 4 || resolveExtensionDescriptor(schema, descriptor.fullName, number) !== undefined) return undefined;
      skipField(reader, number, wire, depth, recursionLimit);
      if (options.preserveUnknownFields !== false) (unknownFields ??= []).push(reader.copyRange(start));
      continue;
    }
    if (field.kind === "message") {
      if (wire !== 2) return undefined;
      const child = schema.messages.get(field.child);
      if (child === undefined) return undefined;
      const childPlan = getPlannedDecodeFields(child);
      try {
        const frame = reader.enterDelimited();
        const previous = field.repeated ? undefined : result[field.name];
        const childInitial = previous === undefined ? undefined : requireMessage(previous, child.fullName);
        const value = childPlan === undefined
          ? decodeMessageBody(schema, child, reader, options, depth + 1, recursionLimit, undefined, childInitial)
          : decodePlannedMessage(schema, child, childPlan, reader, options, depth + 1, recursionLimit, childInitial);
        if (value === undefined) return undefined;
        reader.leaveDelimited(frame);
        if (field.repeated) (result[field.name] as unknown[]).push(value);
        else result[field.name] = value;
      } catch (error) {
        if (error instanceof WireFormatError) error.fieldPath.unshift(field.name);
        throw error;
      }
    } else if (field.kind === "enum") {
      if (field.repeated && wire === 2) {
        const packed = reader.readSubReader();
        if (packed.done) continue;
        const enumeration = schema.enums.get(field.enumName);
        if (enumeration?.open === true) {
          const values = result[field.name] as unknown[];
          while (!packed.done) values.push(packed.readUint32() | 0);
        } else {
          decodePackedField(schema, field.descriptor, packed, result, unknownFields ??= [], options);
        }
        continue;
      }
      if (wire !== 0) return undefined;
      const value = reader.readUint32() | 0;
      const enumeration = schema.enums.get(field.enumName);
      if (enumeration === undefined) throw new WireFormatError(`Enum ${field.enumName} is not registered.`);
      if (!enumeration.open && !enumeration.namesByNumber.has(value)) {
        if (options.preserveUnknownFields !== false) (unknownFields ??= []).push(reader.copyRange(start));
        continue;
      }
      if (field.repeated) (result[field.name] as unknown[]).push(value);
      else result[field.name] = value;
    } else {
      if (field.repeated && field.packable && wire === 2) {
        readPackedScalars(reader, field.type, result[field.name] as unknown[]);
        continue;
      }
      if (wire !== field.wire) return undefined;
      const value = readScalarValue(reader, field.type, field.utf8);
      if (field.repeated) (result[field.name] as unknown[]).push(value);
      else result[field.name] = value;
    }
  }
  if (unknownFields !== undefined && unknownFields.length > 0 && options.preserveUnknownFields !== false
    && initial?.[unknownFieldsSymbol] !== unknownFields) setUnknownFields(result, unknownFields);
  return result;
}

// Reuse the enclosing reader and its DataView across packed segments. Keep
// the segment limit active so a partial value cannot consume the next tag.
function readPackedScalars(reader: Reader, type: ScalarType, values: unknown[]): void {
  const frame = reader.enterDelimited();
  switch (type) {
    case "fixed32": case "sfixed32": case "float":
    case "fixed64": case "sfixed64": case "double":
      reader.readPackedFixed(type, values);
      break;
    case "uint32":
      while (!reader.done) values.push(reader.readUint32());
      break;
    case "int32":
      while (!reader.done) values.push(reader.readUint32() | 0);
      break;
    default:
      while (!reader.done) values.push(readScalarValue(reader, type));
  }
  reader.leaveDelimited(frame);
}

interface ScalarDecodeField {
  readonly field: FieldDescriptor;
  readonly type: ScalarType;
  readonly wire: number;
  readonly repeated: boolean;
  readonly packable: boolean;
}

type ScalarDecodeFields = readonly (ScalarDecodeField | undefined)[];

const scalarDecodeFields = new WeakMap<MessageDescriptor, ScalarDecodeFields | null>();

function getScalarDecodeFields(descriptor: MessageDescriptor): ScalarDecodeFields | undefined {
  const cached = scalarDecodeFields.get(descriptor);
  if (cached !== undefined) return cached ?? undefined;
  if (descriptor.extensionRanges.length !== 0 || isMessageSetDescriptor(descriptor)) {
    scalarDecodeFields.set(descriptor, null);
    return undefined;
  }
  const fields: (ScalarDecodeField | undefined)[] = [];
  for (const field of descriptor.fields) {
    if (typeof field.type !== "string" || field.number > 64 || field.oneof !== undefined || field.mapKeyType !== undefined ||
      (field.label !== "repeated" && field.presence === "required")) {
      scalarDecodeFields.set(descriptor, null);
      return undefined;
    }
    fields[field.number] = {
      field, type: field.type, wire: scalarWireType(field.type), repeated: field.label === "repeated",
      packable: field.type !== "string" && field.type !== "bytes",
    };
  }
  scalarDecodeFields.set(descriptor, fields);
  return fields;
}

function decodeScalarMessage(
  schema: SchemaDescriptor,
  descriptor: MessageDescriptor,
  fields: ScalarDecodeFields,
  reader: Reader,
  options: DecodeOptions,
  recursionLimit: number,
  depth = 0,
): MessageValue | undefined {
  if (depth > recursionLimit) throw new WireFormatError(`Message recursion exceeds ${recursionLimit}.`);
  const result = newMessage(schema, descriptor, canOmitEmptyExtensions(descriptor, options));
  const unknownFields: Uint8Array[] = [];
  while (!reader.done) {
    const start = reader.position;
    const tag = reader.readTag()!;
    const number = tag >>> 3;
    const wire = tag & 7;
    if (wire === 4) throw new WireFormatError(`Unexpected end-group tag for field ${number}.`);
    const entry = fields[number];
    if (entry === undefined) {
      // A separately registered extension can require the full decoder.
      if (resolveExtensionDescriptor(schema, descriptor.fullName, number) !== undefined) return undefined;
      skipField(reader, number, wire, depth, recursionLimit);
      if (options.preserveUnknownFields !== false) unknownFields.push(reader.copyRange(start));
      continue;
    }
    const { field, type, repeated } = entry;
    if (repeated && entry.packable && wire === 2) {
      readPackedScalars(reader, type, result[field.propertyName] as unknown[]);
      continue;
    }
    if (wire !== entry.wire) {
      skipField(reader, number, wire, depth, recursionLimit);
      if (options.preserveUnknownFields !== false) unknownFields.push(reader.copyRange(start));
      continue;
    }
    const value = readScalarValue(reader, type, field.utf8Validation);
    if (repeated) (result[field.propertyName] as unknown[]).push(value);
    else result[field.propertyName] = value;
  }
  if (unknownFields.length > 0 && options.preserveUnknownFields !== false) setUnknownFields(result, unknownFields);
  return result;
}

function decodeMessageBody(
  schema: SchemaDescriptor,
  descriptor: MessageDescriptor,
  reader: Reader,
  options: DecodeOptions,
  depth: number,
  recursionLimit: number,
  endGroupField?: number,
  initial?: MessageValue,
): MessageValue {
  if (depth > recursionLimit) throw new WireFormatError(`Message recursion exceeds ${recursionLimit}.`);
  const omitEmptyExtensions = canOmitEmptyExtensions(descriptor, options);
  const result = initial ?? newMessage(schema, descriptor, omitEmptyExtensions);
  const unknownFields = (initial?.[unknownFieldsSymbol] as Uint8Array[] | undefined) ?? [];
  while (!reader.done) {
    const start = reader.position;
    const tag = reader.readTag()!;
    const tagField = tag >>> 3;
    const tagWire = tag & 7;
    if (tagWire === 4) {
      if (endGroupField === tagField) {
        if (unknownFields.length > 0 && options.preserveUnknownFields !== false
          && initial?.[unknownFieldsSymbol] !== unknownFields) setUnknownFields(result, unknownFields);
        return result;
      }
      throw new WireFormatError(`Unexpected end-group tag for field ${tagField}.`);
    }
    if (tagField === 1 && tagWire === 3 && isMessageSetDescriptor(descriptor)) {
      decodeMessageSetItem(schema, descriptor, reader, result, unknownFields, options, depth, recursionLimit, start);
      continue;
    }
    const declaredField = descriptor.fieldsByNumber.get(tagField);
    const extension = declaredField === undefined
      ? resolveExtensionDescriptor(schema, descriptor.fullName, tagField)
      : undefined;
    if (extension !== undefined && result.$extensions === undefined && omitEmptyExtensions) {
      result.$extensions = new ExtensionSet(descriptor.fullName);
    }
    const field = declaredField ?? extension?.field;
    if (field === undefined) {
      skipField(reader, tagField, tagWire, depth, recursionLimit);
      if (options.preserveUnknownFields !== false) unknownFields.push(reader.copyRange(start));
      continue;
    }
    if (field.label === "repeated" && field.mapKeyType === undefined && isPackable(field.type) && tagWire === 2) {
      decodePackedField(schema, field, reader.readSubReader(), result, unknownFields, options, extension);
      continue;
    }
    // A value written for another field type stays as an unknown field.
    if (tagWire !== expectedWireType(field)) {
      skipField(reader, tagField, tagWire, depth, recursionLimit);
      if (options.preserveUnknownFields !== false) unknownFields.push(reader.copyRange(start));
      continue;
    }
    if (field.mapKeyType !== undefined) {
      const entry = decodeMapEntry(schema, field, reader.readSubReader(), options, depth, recursionLimit);
      if (entry === undefined) {
        if (options.preserveUnknownFields !== false) unknownFields.push(reader.copyRange(start));
        continue;
      }
      const [key, mapValue] = entry;
      const map = result[field.propertyName] as Record<string, unknown>;
      setOwn(map, String(key), mapValue);
      continue;
    }
    // Decode into the existing message to preserve wire order and explicit defaults.
    const previous = field.label !== "repeated" && isMessageType(field.type)
      ? extension === undefined ? fieldValue(result, field) : getExtensionSet(result)?.get(extension)
      : undefined;
    const decoded = readFieldValue(schema, field, reader, options, depth, recursionLimit, previous);
    if (typeof field.type !== "string" && "enum" in field.type) {
      const enumeration = schema.enums.get(field.type.enum);
      if (enumeration === undefined) throw new WireFormatError(`Enum ${field.type.enum} is not registered.`);
      if (!enumeration.open && !enumeration.namesByNumber.has(decoded as number)) {
        if (options.preserveUnknownFields !== false) unknownFields.push(reader.copyRange(start));
        continue;
      }
    }
    if (field.label === "repeated") {
      if (extension === undefined) (result[field.propertyName] as unknown[]).push(decoded);
      else getExtensionValues(result, extension).push(decoded);
    } else if (extension !== undefined) {
      assignExtensionSingular(result, extension, decoded);
    } else {
      assignSingular(result, field, decoded, unknownFields);
    }
  }
  if (endGroupField !== undefined) throw new WireFormatError(`Group field ${endGroupField} was not terminated.`);
  if (unknownFields.length > 0 && options.preserveUnknownFields !== false
    && initial?.[unknownFieldsSymbol] !== unknownFields) setUnknownFields(result, unknownFields);
  return result;
}

function decodeMessageSetItem(
  schema: SchemaDescriptor,
  descriptor: MessageDescriptor,
  reader: Reader,
  result: MessageValue,
  unknownFields: Uint8Array[],
  options: DecodeOptions,
  depth: number,
  recursionLimit: number,
  start: number,
): void {
  if (depth >= recursionLimit) throw new WireFormatError(`Group recursion exceeds ${recursionLimit}.`);
  let typeId = 0;
  let extension: ExtensionDescriptor | undefined;
  let pendingPayload: Uint8Array | undefined;
  let parsedKnownPayload = false;
  let hasContents = false;
  let ended = false;
  while (!reader.done) {
    const tag = reader.readTag()!;
    const tagField = tag >>> 3;
    const tagWire = tag & 7;
    if (tagWire === 4) {
      if (tagField !== 1) throw new WireFormatError(`Mismatched end-group tag ${tagField}; expected 1.`);
      ended = true;
      break;
    }
    hasContents = true;
    if (tagField === 2 && tagWire === 0) {
      typeId = Number(BigInt.asUintN(32, reader.readVarint()));
      extension = typeId === 0 ? undefined : resolveExtensionDescriptor(schema, descriptor.fullName, typeId);
      if (pendingPayload !== undefined && extension !== undefined) {
        decodeMessageSetPayload(schema, result, extension, pendingPayload, options, depth, recursionLimit);
        pendingPayload = undefined;
        parsedKnownPayload = true;
      }
    } else if (tagField === 3 && tagWire === 2) {
      const payload = new Uint8Array(reader.readBytes(reader.readLength()));
      if (typeId !== 0 && extension !== undefined) {
        decodeMessageSetPayload(schema, result, extension, payload, options, depth, recursionLimit);
        parsedKnownPayload = true;
      } else {
        pendingPayload = payload;
      }
    } else {
      skipField(reader, tagField, tagWire, depth + 1, recursionLimit);
    }
  }
  if (!ended) throw new WireFormatError("MessageSet item was not terminated.");
  if (!parsedKnownPayload && hasContents && options.preserveUnknownFields !== false) {
    unknownFields.push(reader.copyRange(start));
  }
}

function decodeMessageSetPayload(
  schema: SchemaDescriptor,
  target: MessageValue,
  extension: ExtensionDescriptor,
  bytes: Uint8Array,
  options: DecodeOptions,
  depth: number,
  recursionLimit: number,
): void {
  if (extension.field.label !== "optional" || extension.field.group === true || !isMessageType(extension.field.type)) {
    throw new WireFormatError(`Extension ${extension.fullName} is not a valid MessageSet extension.`);
  }
  const child = resolveMessageDescriptor(schema, extension.field.type.message);
  const payload = new Reader(bytes);
  const previous = getExtensionSet(target)?.get(extension);
  const initial = previous === undefined ? undefined : requireMessage(previous, child.fullName);
  const decoded = decodeMessageBody(schema, child, payload, options, depth + 1, recursionLimit, undefined, initial);
  if (!payload.done) throw new WireFormatError(`Message ${child.fullName} left unread bytes.`);
  assignExtensionSingular(target, extension, decoded);
}

function decodePackedField(
  schema: SchemaDescriptor,
  field: FieldDescriptor,
  reader: Reader,
  result: MessageValue,
  unknownFields: Uint8Array[],
  options: DecodeOptions,
  extension?: ExtensionDescriptor,
): void {
  const values = extension === undefined
    ? result[field.propertyName] as unknown[]
    : getExtensionValues(result, extension);
  if (isFixedScalar(field.type)) return reader.readPackedFixed(field.type, values);
  while (!reader.done) {
    const start = reader.position;
    const value = readScalarValue(reader, field.type);
    if (typeof field.type === "string" || !("enum" in field.type)) {
      values.push(value);
      continue;
    }
    const enumeration = schema.enums.get(field.type.enum);
    if (enumeration === undefined) throw new WireFormatError(`Enum ${field.type.enum} is not registered.`);
    if (enumeration.open || enumeration.namesByNumber.has(value as number)) {
      values.push(value);
    } else if (options.preserveUnknownFields !== false) {
      const unknown = Writer.acquire();
      unknown.writeTag(field.number, 0);
      unknown.writeBytes(reader.copyRange(start, reader.position));
      unknownFields.push(unknown.finish());
    }
  }
}

type MapEntryFields = Readonly<{
  key: FieldDescriptor;
  value: FieldDescriptor;
  keyWire: number;
  valueWire: number;
}>;

const mapEntryFields = new WeakMap<FieldDescriptor, MapEntryFields>();

function getMapEntryFields(field: FieldDescriptor): MapEntryFields {
  const cached = mapEntryFields.get(field);
  if (cached !== undefined) return cached;
  const { mapKeyType, oneof: _oneof, oneofPropertyName: _oneofPropertyName, ...base } = field;
  const key: FieldDescriptor = { ...base, name: "key", propertyName: "key", jsonName: "key", number: 1,
    type: mapKeyType!, label: "optional", presence: "implicit", packed: false };
  const value: FieldDescriptor = { ...base, name: "value", propertyName: "value", jsonName: "value", number: 2,
    label: "optional", presence: "implicit", packed: false };
  const result = { key, value, keyWire: expectedWireType(key), valueWire: expectedWireType(value) };
  mapEntryFields.set(field, result);
  return result;
}

function decodeMapEntry(
  schema: SchemaDescriptor,
  field: FieldDescriptor,
  reader: Reader,
  options: DecodeOptions,
  depth: number,
  recursionLimit: number,
): [string | number | bigint | boolean, unknown] | undefined {
  const { key: keyDescriptor, value: valueDescriptor, keyWire, valueWire } = getMapEntryFields(field);
  const keyType = field.mapKeyType!;
  const enumName = typeof field.type !== "string" && "enum" in field.type ? field.type.enum : undefined;
  const enumeration = enumName === undefined ? undefined : schema.enums.get(enumName);
  if (enumName !== undefined && enumeration === undefined) throw new WireFormatError(`Enum ${enumName} is not registered.`);
  let key = defaultScalarValue(keyType) as string | number | bigint | boolean;
  let value: unknown = isMessageType(valueDescriptor.type) ? undefined : defaultFieldValue(schema, valueDescriptor);
  let hasUnknownEnumValue = false;
  while (!reader.done) {
    const tag = reader.readTag()!;
    const tagField = tag >>> 3;
    const tagWire = tag & 7;
    if (tagWire === 4) throw new WireFormatError("Map entry contains an unexpected end-group tag.");
    if (tagField === 1 && tagWire === keyWire) {
      key = readScalarValue(reader, keyType, keyDescriptor.utf8Validation) as typeof key;
    } else if (tagField === 2 && tagWire === valueWire) {
      value = readFieldValue(schema, valueDescriptor, reader, options, depth, recursionLimit, value);
      if (enumeration?.open === false && !enumeration.namesByNumber.has(value as number)) hasUnknownEnumValue = true;
    } else {
      skipField(reader, tagField, tagWire, depth, recursionLimit);
    }
  }
  if (hasUnknownEnumValue) return undefined;
  if (value === undefined && isMessageType(valueDescriptor.type) && options.omitEmptyExtensions !== false) {
    const descriptor = resolveMessageDescriptor(schema, valueDescriptor.type.message);
    return [key, newMessage(schema, descriptor, canOmitEmptyExtensions(descriptor, options))];
  }
  return [key, value === undefined ? defaultFieldValue(schema, valueDescriptor) : value];
}

function assignSingular(target: MessageValue, field: FieldDescriptor, value: unknown, unknown: UnknownFields): void {
  if (field.oneof !== undefined) {
    const oneofProperty = field.oneofPropertyName ?? toPropertyName(field.oneof);
    keepOneofPosition(unknown, oneofProperty);
    setOwn(target, oneofProperty, { case: field.propertyName, value });
    return;
  }
  setOwn(target, field.propertyName, value);
}

function assignExtensionSingular(
  target: MessageValue,
  extension: ExtensionDescriptor,
  value: unknown,
): void {
  const extensions = getExtensionSet(target);
  if (extensions === undefined) throw new WireFormatError(`Message ${extension.extendee} has no extension storage.`);
  extensions.set(extension, value);
}

function getExtensionValues(target: MessageValue, extension: ExtensionDescriptor): unknown[] {
  const extensions = getExtensionSet(target);
  if (extensions === undefined) throw new WireFormatError(`Message ${extension.extendee} has no extension storage.`);
  const current = extensions.get(extension) as unknown[] | undefined;
  if (current !== undefined) return current;
  const created: unknown[] = [];
  extensions.set(extension, created);
  return created;
}

function writeFieldValue(
  writer: Writer,
  schema: SchemaDescriptor,
  field: FieldDescriptor,
  value: unknown,
  options: EncodeOptions,
  depth: number,
  recursionLimit: number,
): void {
  const wireType = expectedWireType(field);
  writer.writeTag(field.number, wireType);
  if (isMessageType(field.type)) {
    const descriptor = resolveMessageDescriptor(schema, field.type.message);
    const messageValue = requireMessage(value, descriptor.fullName);
    if (options.checkRequired ?? true) assertInitializedAtDepth(schema, descriptor, messageValue, depth + 1, recursionLimit);
    const frame = field.messageEncoding === "delimited" ? undefined : writer.beginDelimited();
    encodeMessageInto(writer, schema, descriptor, messageValue, options, depth + 1, recursionLimit);
    if (field.messageEncoding === "delimited") {
      writer.writeTag(field.number, 4);
    } else {
      writer.endDelimited(frame!);
    }
  } else {
    writeScalarValue(writer, field, value);
  }
}

function writePackedValues(writer: Writer, field: FieldDescriptor, values: readonly unknown[]): void {
  writer.writeTag(field.number, 2);
  const frame = writer.beginDelimited();
  switch (field.type) {
    case "float": for (const value of values) writer.writeFloat32(requireNumber(value, field.name)); break;
    case "double": for (const value of values) writer.writeFloat64(requireNumber(value, field.name)); break;
    case "fixed32": for (const value of values) writer.writeFixed32(requireUnsigned32(value, field.name)); break;
    case "sfixed32": for (const value of values) writer.writeSFixed32(requireInt32(value, field.name)); break;
    case "fixed64": for (const value of values) writer.writeFixed64(requireUint64(value, field.name)); break;
    case "sfixed64": for (const value of values) writer.writeSFixed64(requireInt64(value, field.name)); break;
    default: for (const value of values) writeScalarValue(writer, field, value);
  }
  writer.endDelimited(frame);
}

function writeScalarValue(writer: Writer, field: FieldDescriptor, value: unknown): void {
  const type = field.type;
  if (typeof type !== "string") {
    if (!("enum" in type)) throw new WireFormatError(`Message field ${field.name} cannot be packed.`);
    writeInt32(writer, requireInt32(value, field.name));
    return;
  }
  switch (type) {
    case "int32":
      writeInt32(writer, requireInt32(value, field.name));
      break;
    case "uint32":
      writer.writeUint32(requireUnsigned32(value, field.name));
      break;
    case "sint32": {
      const number = requireInt32(value, field.name);
      writer.writeUint32(((number << 1) ^ (number >> 31)) >>> 0);
      break;
    }
    case "int64":
      writer.writeVarint(requireInt64(value, field.name));
      break;
    case "uint64":
      writer.writeVarint(requireUint64(value, field.name));
      break;
    case "sint64": {
      const integer = requireInt64(value, field.name);
      writer.writeVarint((integer << 1n) ^ (integer >> 63n));
      break;
    }
    case "fixed32":
      writer.writeFixed32(requireUnsigned32(value, field.name));
      break;
    case "sfixed32":
      writer.writeSFixed32(requireInt32(value, field.name));
      break;
    case "float":
      writer.writeFloat32(requireNumber(value, field.name));
      break;
    case "fixed64":
      writer.writeFixed64(requireUint64(value, field.name));
      break;
    case "sfixed64":
      writer.writeSFixed64(requireInt64(value, field.name));
      break;
    case "double":
      writer.writeFloat64(requireNumber(value, field.name));
      break;
    case "bool":
      if (typeof value !== "boolean") throw new WireFormatError(`Field ${field.name} must be a boolean.`);
      writer.writeByte(value ? 1 : 0);
      break;
    case "string": {
      if (typeof value !== "string") throw new WireFormatError(`Field ${field.name} must be a string.`);
      writer.writeString(value, field.utf8Validation !== "none");
      break;
    }
    case "bytes": {
      if (!(value instanceof Uint8Array)) throw new WireFormatError(`Field ${field.name} must be a Uint8Array.`);
      writer.writeVarint(BigInt(value.length));
      writer.writeBytes(value);
      break;
    }
  }
}

function readFieldValue(
  schema: SchemaDescriptor,
  field: FieldDescriptor,
  reader: Reader,
  options: DecodeOptions,
  depth: number,
  recursionLimit: number,
  previous?: unknown,
): unknown {
  if (isMessageType(field.type)) {
    const descriptor = resolveMessageDescriptor(schema, field.type.message);
    const initial = previous === undefined ? undefined : requireMessage(previous, descriptor.fullName);
    try {
      if (field.messageEncoding === "delimited") {
        return decodeMessageBody(schema, descriptor, reader, options, depth + 1, recursionLimit, field.number, initial);
      }
      return readDelimitedMessage(schema, descriptor, reader, options, depth + 1, recursionLimit, initial);
    } catch (error) {
      if (error instanceof WireFormatError) error.fieldPath.unshift(field.name);
      throw error;
    }
  }
  return readScalarValue(reader, field.type, field.utf8Validation);
}

export function readDelimitedMessage(
  schema: SchemaDescriptor,
  descriptor: MessageDescriptor,
  reader: Reader,
  options: DecodeOptions,
  childDepth: number,
  recursionLimit: number,
  initial?: MessageValue,
): MessageValue {
  const frame = reader.enterDelimited();
  const start = reader.position;
  if (childDepth > recursionLimit) throw new WireFormatError(`Message recursion exceeds ${recursionLimit}.`);
  const scalarFields = initial === undefined ? getScalarDecodeFields(descriptor) : undefined;
  let decoded = scalarFields === undefined ? undefined
    : decodeScalarMessage(schema, descriptor, scalarFields, reader, options, recursionLimit, childDepth);
  if (decoded === undefined) {
    if (scalarFields === undefined) {
      decoded = decodeMessageBody(schema, descriptor, reader, options, childDepth, recursionLimit, undefined, initial);
    } else {
      // Replay registered extensions through the general decoder.
      const bytes = reader.copyRange(start, reader.position + reader.remaining);
      reader.readBytes(reader.remaining);
      decoded = decodeMessageBody(schema, descriptor, new Reader(bytes), options, childDepth, recursionLimit);
    }
  }
  reader.leaveDelimited(frame);
  return decoded;
}

function readScalarValue(
  reader: Reader,
  type: FieldType,
  utf8Validation: FieldDescriptor["utf8Validation"] = "verify",
): unknown {
  if (typeof type !== "string") return reader.readUint32() | 0;
  switch (type) {
    case "int32": return reader.readUint32() | 0;
    case "uint32": return reader.readUint32();
    case "sint32": {
      const value = reader.readUint32();
      return (value >>> 1) ^ -(value & 1);
    }
    case "int64": return BigInt.asIntN(64, reader.readVarint());
    case "uint64": return BigInt.asUintN(64, reader.readVarint());
    case "sint64": return reader.readSint64();
    case "fixed32": return reader.readFixed32();
    case "sfixed32": return reader.readSFixed32();
    case "float": return reader.readFloat32();
    case "fixed64": return reader.readFixed64();
    case "sfixed64": return reader.readSFixed64();
    case "double": return reader.readFloat64();
    case "bool": return reader.readBoolean();
    case "string": return reader.readString(utf8Validation !== "none");
    case "bytes": return new Uint8Array(reader.readBytes(reader.readLength()));
  }
}

export function skipField(reader: Reader, fieldNumber: number, wireType: number, depth: number, recursionLimit: number): void {
  switch (wireType) {
    case 0:
      reader.skipVarint();
      return;
    case 1:
      reader.skipBytes(8);
      return;
    case 2:
      reader.skipBytes(reader.readLength());
      return;
    case 3: {
      if (depth >= recursionLimit) throw new WireFormatError(`Group recursion exceeds ${recursionLimit}.`);
      while (!reader.done) {
        const tag = reader.readTag()!;
        const tagField = tag >>> 3;
        const tagWire = tag & 7;
        if (tagWire === 4) {
          if (tagField !== fieldNumber) throw new WireFormatError(`Mismatched end-group tag ${tagField}; expected ${fieldNumber}.`);
          return;
        }
        skipField(reader, tagField, tagWire, depth + 1, recursionLimit);
      }
      throw new WireFormatError(`Group field ${fieldNumber} was not terminated.`);
    }
    case 5:
      reader.skipBytes(4);
      return;
  }
}

function expectedWireType(field: FieldDescriptor): number {
  if (field.mapKeyType !== undefined) return 2;
  if (isMessageType(field.type)) return field.messageEncoding === "delimited" ? 3 : 2;
  return scalarWireType(typeof field.type === "string" ? field.type : "enum");
}

function scalarWireType(type: ScalarType | "enum"): number {
  switch (type) {
    case "double":
    case "fixed64":
    case "sfixed64": return 1;
    case "string":
    case "bytes": return 2;
    case "float":
    case "fixed32":
    case "sfixed32": return 5;
    default: return 0;
  }
}

function isPackable(type: FieldType): boolean {
  if (typeof type !== "string") return "enum" in type;
  return !["string", "bytes"].includes(type);
}

function defaultValue(schema: SchemaDescriptor, field: FieldDescriptor): unknown {
  return defaultFieldValue(schema, field);
}

function defaultFieldValue(schema: SchemaDescriptor, field: FieldDescriptor): unknown {
  if (field.defaultValue !== undefined) return convertDefault(field.defaultValue, field.type, schema);
  if (typeof field.type !== "string") {
    if ("message" in field.type) {
      const descriptor = schema.messages.get(field.type.message);
      return descriptor === undefined ? undefined : createMessage(schema, descriptor);
    }
    const enumeration = schema.enums.get(field.type.enum);
    return enumeration?.values.values().next().value ?? 0;
  }
  return defaultScalarValue(field.type);
}

function defaultScalarValue(type: ScalarType): unknown {
  switch (type) {
    case "string": return "";
    case "bytes": return new Uint8Array();
    case "bool": return false;
    case "int64":
    case "uint64":
    case "sint64":
    case "fixed64":
    case "sfixed64": return 0n;
    default: return 0;
  }
}

function convertDefault(value: unknown, type: FieldType, schema: SchemaDescriptor): unknown {
  if (typeof type !== "string" && "enum" in type && typeof value === "object" && value !== null && "identifier" in value) {
    const identifier = value.identifier;
    if (typeof identifier !== "string") throw new WireFormatError(`Enum default for ${type.enum} must be a name.`);
    const defaultValue = schema.enums.get(type.enum)?.values.get(identifier);
    if (defaultValue === undefined) throw new WireFormatError(`Unknown enum default ${JSON.stringify(identifier)} for ${type.enum}.`);
    return defaultValue;
  }
  if (type === "bytes") {
    if (value instanceof Uint8Array) return new Uint8Array(value);
    if (typeof value === "string") return utf8Encoder.encode(value);
  }
  if (typeof type === "string"
    && ["int32", "uint32", "sint32", "fixed32", "sfixed32", "float", "double"].includes(type)
    && typeof value === "bigint") {
    return Number(value);
  }
  return value;
}

function isDefault(schema: SchemaDescriptor, field: FieldDescriptor, value: unknown): boolean {
  if (field.defaultValue === undefined && typeof field.type === "string") {
    switch (field.type) {
      case "string": return value === "";
      case "bool": return value === false;
      case "bytes": return value instanceof Uint8Array && value.length === 0;
      case "float":
      case "double": return Object.is(value, 0);
      case "int64":
      case "uint64":
      case "sint64":
      case "fixed64":
      case "sfixed64": return value === 0n;
      default: return value === 0;
    }
  }
  const defaultValue = defaultFieldValue(schema, field);
  if (value instanceof Uint8Array && defaultValue instanceof Uint8Array) {
    return value.length === defaultValue.length && value.every((byte, index) => byte === defaultValue[index]);
  }
  if (typeof value === "number" && typeof defaultValue === "number") {
    if (field.type === "float" || field.type === "double") return Object.is(value, defaultValue);
    return value === defaultValue;
  }
  if (typeof value === "bigint") return value === defaultValue;
  return value === defaultValue;
}

function fieldValue(value: MessageValue, field: FieldDescriptor): unknown {
  if (field.oneof === undefined) return value[field.propertyName];
  const oneof = value[field.oneofPropertyName ?? toPropertyName(field.oneof)] as { case?: string; value?: unknown } | undefined;
  return oneof?.case === field.propertyName ? oneof.value : undefined;
}

function getExtensionSet(value: Record<string, unknown>): ExtensionSet<string> | undefined {
  const extensions = value.$extensions;
  if (extensions === undefined) return undefined;
  if (typeof extensions !== "object" || extensions === null
    || typeof (extensions as ExtensionSet).extendee !== "string"
    || typeof (extensions as ExtensionSet).get !== "function"
    || typeof (extensions as ExtensionSet).set !== "function"
    || typeof (extensions as ExtensionSet)[Symbol.iterator] !== "function") {
    throw new WireFormatError("Message $extensions must be an ExtensionSet.");
  }
  return extensions as ExtensionSet<string>;
}

function cloneExtensionValue(schema: SchemaDescriptor, extension: ExtensionDescriptor, value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (extension.field.label === "repeated") {
    if (!Array.isArray(value)) throw new WireFormatError(`Extension field ${extension.fullName} must be an array.`);
    return value.map((item) => cloneFieldValue(schema, extension.field, item));
  }
  return cloneFieldValue(schema, extension.field, value);
}

function encodeMapField(
  writer: Writer,
  schema: SchemaDescriptor,
  field: FieldDescriptor,
  entries: Record<string, unknown>,
  options: EncodeOptions,
  depth: number,
  recursionLimit: number,
): void {
  assertMapValue(entries, field.name);
  const keyType = field.mapKeyType!;
  const names = Object.keys(entries);
  const keys = options.deterministic ? sortedMapKeys(keyType, names) : names;
  const { key: keyField, value: valueField } = getMapEntryFields(field);
  for (const key of keys) {
    writer.writeTag(field.number, 2);
    const frame = writer.beginDelimited();
    const keyValue = typeof key === "string" && keyType !== "string" ? convertMapKey(keyType, key) : key;
    writeFieldValue(writer, schema, keyField, keyValue, options, depth, recursionLimit);
    const value = entries[String(key)];
    if (value !== undefined && value !== null) {
      writeFieldValue(writer, schema, valueField, value, options, depth, recursionLimit);
    }
    writer.endDelimited(frame);
  }
}

/** Check the object shapes used by generated and reflective encoders. */
export function assertMapValue(value: unknown, name: string): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)
    || Object.prototype.toString.call(value) !== "[object Object]") {
    throw new WireFormatError(`Field ${name} must be an object.`);
  }
}

const knownProperties = new WeakMap<MessageDescriptor, ReadonlySet<string>>();

export function assertKnownFields(descriptor: MessageDescriptor, value: MessageValue): void {
  let names = knownProperties.get(descriptor);
  if (names === undefined) {
    const properties = new Set(["$extensions"]);
    for (const field of descriptor.fields) {
      properties.add(field.oneof === undefined ? field.propertyName
        : field.oneofPropertyName ?? toPropertyName(field.oneof));
    }
    knownProperties.set(descriptor, properties);
    names = properties;
  }
  for (const name of Object.keys(value)) {
    if (!names.has(name)) throw new WireFormatError(`Unknown field ${descriptor.fullName}.${name}.`);
  }
}

export function assertOneofSelections(descriptor: MessageDescriptor, value: MessageValue): void {
  for (const [name, fields] of descriptor.oneofs) {
    const property = fields[0]?.oneofPropertyName ?? toPropertyName(name);
    const selection = value[property];
    if (selection === undefined || selection === null) continue;
    if (typeof selection !== "object" || Array.isArray(selection) || !("case" in selection)) {
      throw new WireFormatError(`Oneof ${descriptor.fullName}.${name} must be a selection.`);
    }
    const selected = selection as { case?: unknown; value?: unknown };
    if (selected.case === undefined && selected.value === undefined) continue;
    if (selected.value === undefined || selected.value === null
      || !fields.some((field) => field.propertyName === selected.case)) {
      throw new WireFormatError(`Oneof ${descriptor.fullName}.${name} has an invalid selection.`);
    }
  }
}

type MapKeyType = NonNullable<FieldDescriptor["mapKeyType"]>;
type MapKeyValue<T extends MapKeyType> = T extends "string" ? string
  : T extends "bool" ? boolean : T extends `${string}64` ? bigint : number;

/** Message keys must round-trip exactly. Only ProtoJSON input can normalize decimal aliases. */
export function convertMapKey<T extends MapKeyType>(type: T, key: string, source?: "message" | "json"): MapKeyValue<T>;
export function convertMapKey(type: MapKeyType, key: string, source = "message"): MapKeyValue<MapKeyType> {
  if (type === "string") {
    assertWellFormed(key);
    return key;
  }
  if (type === "bool") {
    if (key !== "true" && key !== "false") {
      throw new WireFormatError(`Invalid bool map key ${JSON.stringify(key)}.`);
    }
    return key === "true";
  }
  const decimal = source === "json" ? /^-?\d+$/ : /^(?:0|-?[1-9]\d*)$/;
  if (!decimal.test(key)) {
    throw new WireFormatError(`Invalid integer map key ${JSON.stringify(key)} for ${type}.`);
  }
  if (type === "uint32" || type === "fixed32") {
    return requireUnsigned32(Number(key), "key");
  }
  if (type === "uint64" || type === "fixed64") {
    return requireUint64(BigInt(key), "key");
  }
  if (type.endsWith("64")) {
    return requireInt64(BigInt(key), "key");
  }
  return requireInt32(Number(key), "key");
}

/** Convert numeric keys once before sorting. The validated keys retain their original property names. */
function sortedMapKeys(type: MapKeyType, names: string[]): MapKeyValue<MapKeyType>[] {
  if (type === "string") { return names.sort(compareUtf8); }
  return names.map((name) => convertMapKey(type, name)).sort(compareMapKeys);
}

export function compareMapKeys(left: MapKeyValue<MapKeyType>, right: MapKeyValue<MapKeyType>): number {
  if (left === right) { return 0; }
  return left < right ? -1 : 1;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** The order of the UTF-8 bytes, where characters above U+FFFF come last. */
function compareUtf8(left: string, right: string): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index++) {
    const a = left.charCodeAt(index);
    const b = right.charCodeAt(index);
    if (a === b) continue;
    const isSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdfff;
    if (isSurrogate(a) !== isSurrogate(b)) return isSurrogate(a) ? 1 : -1;
    return a - b;
  }
  return left.length - right.length;
}

export function assertInitialized(
  schema: SchemaDescriptor,
  message: MessageDescriptor | string,
  value: object,
  recursionLimit = 100,
): void {
  const descriptor = resolveMessageDescriptor(schema, message);
  assertInitializedAtDepth(schema, descriptor, value, 0, checkedRecursionLimit(recursionLimit));
}

function assertInitializedAtDepth(
  schema: SchemaDescriptor,
  descriptor: MessageDescriptor,
  value: object,
  depth: number,
  recursionLimit: number,
): void {
  const messageValue = requireMessage(value, descriptor.fullName);
  if (!isInitializedAtDepth(schema, descriptor, messageValue, depth, recursionLimit)) {
    throw new WireFormatError(`Message ${descriptor.fullName} is missing a required field.`);
  }
}

function checkedRecursionLimit(limit: number | undefined): number {
  if (limit === undefined) return 100;
  if (!Number.isSafeInteger(limit)) throw new WireFormatError("Message recursion limit must be a safe integer.");
  return Math.min(limit, MAX_MESSAGE_RECURSION);
}

function requireMessage(value: unknown, name: string): MessageValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new WireFormatError(`Message ${name} must be an object.`);
  return value as MessageValue;
}

function writeUnknownFields(writer: Writer, value: MessageValue): void {
  const unknown = value[unknownFieldsSymbol];
  if (unknown !== undefined) for (const bytes of unknown) writer.writeBytes(bytes);
}

function getOneofPositions(value: MessageWithUnknownFields): Map<string, number> | undefined {
  return (value[unknownFieldsSymbol] as UnknownFields | undefined)?.[oneofPositions];
}

function copyUnknownFields(source: MessageValue, target: MessageValue, deep: boolean): void {
  const unknown: UnknownFields | undefined = source[unknownFieldsSymbol];
  if (unknown === undefined || unknown.length === 0) return;
  const copy = deep ? unknown.map((bytes) => new Uint8Array(bytes)) : [...unknown];
  const positions = unknown[oneofPositions];
  if (positions !== undefined) Object.defineProperty(copy, oneofPositions, { value: new Map(positions) });
  setUnknownFields(target, copy);
}

function setUnknownFields(value: MessageValue, unknown: Uint8Array[]): void {
  Object.defineProperty(value, unknownFieldsSymbol, { value: unknown, enumerable: false, configurable: true, writable: true });
}

function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  // Messages and maps created by the runtime have null prototypes.
  target[key] = value;
}

function cloneFieldValue(schema: SchemaDescriptor, field: FieldDescriptor, value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (isMessageType(field.type)) return cloneMessage(schema, field.type.message, value as Record<string, unknown>);
  return value;
}

function isMessageType(type: FieldType): type is { readonly message: string } {
  return typeof type !== "string" && "message" in type;
}

export function isMessageSetDescriptor(descriptor: MessageDescriptor): boolean {
  for (let index = descriptor.options.length - 1; index >= 0; index--) {
    const option = descriptor.options[index]!;
    if (option.name === "message_set_wire_format") return option.value === true;
  }
  return false;
}

function toPropertyName(name: string): string {
  return name.replace(/_([a-zA-Z0-9])/g, (_, letter: string) => letter.toUpperCase());
}

function requireInt32(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < -2_147_483_648 || value > 2_147_483_647) {
    throw new WireFormatError(`Field ${name} must be a signed 32-bit integer.`);
  }
  return value;
}

function requireUnsigned32(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 4_294_967_295) {
    throw new WireFormatError(`Field ${name} must be an unsigned 32-bit integer.`);
  }
  return value;
}

function requireInt64(value: unknown, name: string): bigint {
  if (typeof value !== "bigint" || value < -(1n << 63n) || value > (1n << 63n) - 1n) {
    throw new WireFormatError(`Field ${name} must be a signed 64-bit bigint.`);
  }
  return value;
}

function requireUint64(value: unknown, name: string): bigint {
  if (typeof value !== "bigint" || value < 0n || value > (1n << 64n) - 1n) {
    throw new WireFormatError(`Field ${name} must be an unsigned 64-bit bigint.`);
  }
  return value;
}

function requireNumber(value: unknown, name: string): number {
  if (typeof value !== "number") throw new WireFormatError(`Field ${name} must be a number.`);
  return value;
}

function writeInt32(writer: Writer, value: number): void {
  if (value >= 0) writer.writeUint32(value);
  else writer.writeVarint(BigInt.asUintN(64, BigInt(value)));
}

function encodeUtf8(value: string, verify = true): Uint8Array {
  if (verify) assertWellFormed(value);
  return utf8Encoder.encode(value);
}

// In Unicode mode, a surrogate class matches only the unpaired ones.
const unpairedSurrogate = /[\ud800-\udfff]/u;

/** Reject text that UTF-8 cannot represent. */
export function assertWellFormed(value: string): void {
  if (unpairedSurrogate.test(value)) throw new WireFormatError("String contains an unpaired UTF-16 surrogate.");
}

function decodeUtf8(bytes: Uint8Array, verify = true): string {
  try {
    return (verify ? strictUtf8Decoder : lenientUtf8Decoder).decode(bytes);
  } catch {
    throw new WireFormatError("String field contains invalid UTF-8.");
  }
}
