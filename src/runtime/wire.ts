import type {
  ExtensionDescriptor,
  FieldDescriptor,
  FieldType,
  MessageDescriptor,
  ScalarType,
  SchemaDescriptor,
} from "../schema.js";
import { resolveExtensionDescriptor, resolveMessageDescriptor } from "./registry.js";
import { ExtensionSet } from "./extensions.js";

export const unknownFieldsSymbol: unique symbol = Symbol.for("buffers-protocol.unknown-fields") as never;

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

export interface DecodeOptions {
  readonly preserveUnknownFields?: boolean;
  readonly checkRequired?: boolean;
  readonly recursionLimit?: number;
  readonly maxBytes?: number;
}

export class WireFormatError extends Error {
  readonly name = "WireFormatError";
}

class Writer {
  private buffer = new Uint8Array(128);
  private length = 0;

  get size(): number {
    return this.length;
  }

  finish(): Uint8Array {
    return this.buffer.slice(0, this.length);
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

  writeVarint(value: bigint): void {
    let remaining = BigInt.asUintN(64, value);
    while (remaining > 0x7fn) {
      this.writeByte(Number(remaining & 0x7fn) | 0x80);
      remaining >>= 7n;
    }
    this.writeByte(Number(remaining));
  }

  writeTag(fieldNumber: number, wireType: number): void {
    this.writeVarint((BigInt(fieldNumber) << 3n) | BigInt(wireType));
  }

  writeFixed32(value: number): void {
    this.ensure(4);
    new DataView(this.buffer.buffer, this.buffer.byteOffset + this.length, 4).setUint32(0, value >>> 0, true);
    this.length += 4;
  }

  writeSFixed32(value: number): void {
    this.ensure(4);
    new DataView(this.buffer.buffer, this.buffer.byteOffset + this.length, 4).setInt32(0, value, true);
    this.length += 4;
  }

  writeFloat32(value: number): void {
    this.ensure(4);
    new DataView(this.buffer.buffer, this.buffer.byteOffset + this.length, 4).setFloat32(0, value, true);
    this.length += 4;
  }

  writeFixed64(value: bigint): void {
    this.ensure(8);
    new DataView(this.buffer.buffer, this.buffer.byteOffset + this.length, 8).setBigUint64(0, BigInt.asUintN(64, value), true);
    this.length += 8;
  }

  writeSFixed64(value: bigint): void {
    this.ensure(8);
    new DataView(this.buffer.buffer, this.buffer.byteOffset + this.length, 8).setBigInt64(0, value, true);
    this.length += 8;
  }

  writeFloat64(value: number): void {
    this.ensure(8);
    new DataView(this.buffer.buffer, this.buffer.byteOffset + this.length, 8).setFloat64(0, value, true);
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
  }
}

class Reader {
  private offset = 0;
  private readonly view: DataView;

  constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get position(): number {
    return this.offset;
  }

  get remaining(): number {
    return this.bytes.length - this.offset;
  }

  get done(): boolean {
    return this.offset === this.bytes.length;
  }

  readByte(): number {
    if (this.offset >= this.bytes.length) throw new WireFormatError("Truncated Protocol Buffers input.");
    return this.bytes[this.offset++]!;
  }

  readVarint(): bigint {
    let result = 0n;
    for (let index = 0; index < 9; index++) {
      const byte = this.readByte();
      result |= BigInt(byte & 0x7f) << BigInt(index * 7);
      if ((byte & 0x80) === 0) return result;
    }
    const finalByte = this.readByte();
    if (finalByte > 1) throw new WireFormatError("Varint exceeds 64 bits.");
    return result | (BigInt(finalByte) << 63n);
  }

  readTag(): { fieldNumber: number; wireType: number } | undefined {
    if (this.done) return undefined;
    const raw = this.readVarint();
    if (raw === 0n) throw new WireFormatError("A field tag cannot be zero.");
    const fieldNumber = Number(raw >> 3n);
    const wireType = Number(raw & 7n);
    if (fieldNumber < 1 || fieldNumber > 536_870_911) throw new WireFormatError(`Invalid field number ${fieldNumber}.`);
    if (wireType > 5) throw new WireFormatError(`Invalid wire type ${wireType}.`);
    return { fieldNumber, wireType };
  }

  readLength(): number {
    const length = this.readVarint();
    if (length > BigInt(Number.MAX_SAFE_INTEGER)) throw new WireFormatError("Length-delimited field is too large.");
    const value = Number(length);
    if (value > this.remaining) throw new WireFormatError("Length-delimited field extends past the end of the input.");
    return value;
  }

  readBytes(length: number): Uint8Array {
    if (length < 0 || length > this.remaining) throw new WireFormatError("Truncated Protocol Buffers input.");
    const start = this.offset;
    this.offset += length;
    return this.bytes.subarray(start, this.offset);
  }

  readSubReader(): Reader {
    return new Reader(this.readBytes(this.readLength()));
  }

  copyRange(start: number, end = this.offset): Uint8Array {
    return this.bytes.slice(start, end);
  }

  readFixed32(): number {
    if (this.remaining < 4) throw new WireFormatError("Truncated fixed32 value.");
    const value = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return value;
  }

  readSFixed32(): number {
    if (this.remaining < 4) throw new WireFormatError("Truncated sfixed32 value.");
    const value = this.view.getInt32(this.offset, true);
    this.offset += 4;
    return value;
  }

  readFloat32(): number {
    if (this.remaining < 4) throw new WireFormatError("Truncated float value.");
    const value = this.view.getFloat32(this.offset, true);
    this.offset += 4;
    return value;
  }

  readFixed64(): bigint {
    if (this.remaining < 8) throw new WireFormatError("Truncated fixed64 value.");
    const value = this.view.getBigUint64(this.offset, true);
    this.offset += 8;
    return value;
  }

  readSFixed64(): bigint {
    if (this.remaining < 8) throw new WireFormatError("Truncated sfixed64 value.");
    const value = this.view.getBigInt64(this.offset, true);
    this.offset += 8;
    return value;
  }

  readFloat64(): number {
    if (this.remaining < 8) throw new WireFormatError("Truncated double value.");
    const value = this.view.getFloat64(this.offset, true);
    this.offset += 8;
    return value;
  }
}

export function encodeMessage(
  schema: SchemaDescriptor,
  message: MessageDescriptor | string,
  value: object,
  options: EncodeOptions = {},
): Uint8Array {
  const descriptor = resolveMessageDescriptor(schema, message);
  const messageValue = requireMessage(value, descriptor.fullName);
  const recursionLimit = options.recursionLimit ?? 100;
  if (options.checkRequired ?? true) assertInitialized(schema, descriptor, messageValue);
  const writer = new Writer();
  encodeMessageInto(writer, schema, descriptor, messageValue, options, 0, recursionLimit);
  for (const unknown of readUnknownFields(messageValue)) writer.writeBytes(unknown);
  return writer.finish();
}

export function decodeMessage<T extends object = Record<string, unknown>>(
  schema: SchemaDescriptor,
  message: MessageDescriptor | string,
  bytes: Uint8Array,
  options: DecodeOptions = {},
): T {
  const descriptor = resolveMessageDescriptor(schema, message);
  const maxBytes = options.maxBytes ?? 64 * 1024 * 1024;
  if (bytes.length > maxBytes) throw new WireFormatError(`Input exceeds the configured ${maxBytes}-byte limit.`);
  const recursionLimit = options.recursionLimit ?? 100;
  const reader = new Reader(bytes);
  const decoded = decodeMessageBody(schema, descriptor, reader, options, 0, recursionLimit);
  if (!reader.done) throw new WireFormatError("Message ended before all input bytes were consumed.");
  if ((options.checkRequired ?? true) && !isInitialized(schema, descriptor, decoded)) {
    throw new WireFormatError(`Message ${descriptor.fullName} is missing a required field.`);
  }
  return decoded as T;
}

export function createMessage(
  schema: SchemaDescriptor,
  message: MessageDescriptor | string,
  initial: object = {},
): MessageValue {
  const descriptor = resolveMessageDescriptor(schema, message);
  const initialValue = requireMessage(initial, descriptor.fullName);
  const result = Object.create(null) as MessageValue;
  setOwn(result, "$extensions", new ExtensionSet(descriptor.fullName));
  for (const field of descriptor.fields) {
    if (field.oneof !== undefined) continue;
    if (field.mapKeyType !== undefined) setOwn(result, field.propertyName, Object.create(null) as Record<string, unknown>);
    else if (field.label === "repeated") setOwn(result, field.propertyName, []);
    else if (field.presence === "implicit") setOwn(result, field.propertyName, defaultValue(schema, field));
  }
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
  const unknown = readUnknownFields(initialValue);
  if (unknown.length > 0) setUnknownFields(result, unknown);
  return result;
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
): boolean {
  const descriptor = resolveMessageDescriptor(schema, message);
  const messageValue = requireMessage(value, descriptor.fullName);
  for (const field of descriptor.fields) {
    const current = fieldValue(messageValue, field);
    if (field.presence === "required" && (current === undefined || current === null)) return false;
    if (current === undefined || current === null) continue;
    if (field.mapKeyType !== undefined) {
      if (typeof field.type !== "string" && "message" in field.type) {
        const child = schema.messages.get(field.type.message);
        if (child === undefined) throw new WireFormatError(`Message ${field.type.message} is not registered.`);
        for (const childValue of Object.values(current as Record<string, unknown>)) {
          if (!isInitialized(schema, child, requireMessage(childValue, child.fullName))) return false;
        }
      }
    } else if (field.label === "repeated") {
      if (typeof field.type !== "string" && "message" in field.type) {
        const child = schema.messages.get(field.type.message);
        if (child === undefined) throw new WireFormatError(`Message ${field.type.message} is not registered.`);
        for (const childValue of current as unknown[]) {
          if (!isInitialized(schema, child, requireMessage(childValue, child.fullName))) return false;
        }
      }
    } else if (typeof field.type !== "string" && "message" in field.type) {
      const child = schema.messages.get(field.type.message);
      if (child === undefined) throw new WireFormatError(`Message ${field.type.message} is not registered.`);
      if (!isInitialized(schema, child, requireMessage(current, child.fullName))) return false;
    }
  }
  const extensionSet = getExtensionSet(messageValue);
  if (extensionSet !== undefined) {
    for (const [extension, current] of extensionSet) {
      if (extension.extendee !== descriptor.fullName) throw new WireFormatError(`Extension ${extension.fullName} does not extend ${descriptor.fullName}.`);
      if (!isInitializedExtensionValue(schema, extension.field, current)) return false;
    }
  }
  return true;
}

function isInitializedExtensionValue(schema: SchemaDescriptor, field: FieldDescriptor, value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (!isMessageType(field.type)) return true;
  const child = schema.messages.get(field.type.message);
  if (child === undefined) throw new WireFormatError(`Message ${field.type.message} is not registered.`);
  if (field.label === "repeated") {
    if (!Array.isArray(value)) throw new WireFormatError(`Extension field ${field.name} must be an array.`);
    for (const childValue of value) if (!isInitialized(schema, child, requireMessage(childValue, child.fullName))) return false;
    return true;
  }
  return isInitialized(schema, child, requireMessage(value, child.fullName));
}

export function cloneMessage<T extends object>(
  schema: SchemaDescriptor,
  message: MessageDescriptor | string,
  value: T,
): T {
  const descriptor = resolveMessageDescriptor(schema, message);
  const messageValue = requireMessage(value, descriptor.fullName);
  const cloned = createMessage(schema, descriptor, {});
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
  const sourceExtensions = getExtensionSet(messageValue);
  if (sourceExtensions !== undefined) {
    const targetExtensions = getExtensionSet(cloned)!;
    for (const [extension, extensionValue] of sourceExtensions) {
      targetExtensions.set(extension, cloneExtensionValue(schema, extension, extensionValue));
    }
  }
  const unknown = readUnknownFields(messageValue);
  if (unknown.length > 0) setUnknownFields(cloned, unknown.map((bytes) => bytes.slice()));
  return cloned as T;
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
  const fields = options.deterministic ? [...descriptor.fields].sort((a, b) => a.number - b.number) : descriptor.fields;
  for (const field of fields) {
    const current = fieldValue(value, field);
    if (current === undefined || current === null) continue;
    if (field.mapKeyType !== undefined) {
      encodeMapField(writer, schema, field, current as Record<string, unknown>, options, depth, recursionLimit);
    } else if (field.label === "repeated") {
      if (!Array.isArray(current)) throw new WireFormatError(`Field ${descriptor.fullName}.${field.name} must be an array.`);
      if (field.packed && current.length > 0) {
        const packed = new Writer();
        for (const item of current) writeScalarValue(packed, schema, field, item, options, depth, recursionLimit, false);
        writer.writeTag(field.number, 2);
        writer.writeVarint(BigInt(packed.size));
        writer.writeBytes(packed.finish());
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
  const extensionSet = getExtensionSet(value);
  if (extensionSet !== undefined) {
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
      const packed = new Writer();
      for (const item of current) writeScalarValue(packed, schema, field, item, options, depth, recursionLimit, false);
      writer.writeTag(field.number, 2);
      writer.writeVarint(BigInt(packed.size));
      writer.writeBytes(packed.finish());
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
  if (options.checkRequired ?? true) assertInitialized(schema, child, messageValue);
  const payload = new Writer();
  encodeMessageInto(payload, schema, child, messageValue, options, depth + 1, recursionLimit);
  for (const unknown of readUnknownFields(messageValue)) payload.writeBytes(unknown);
  const bytes = payload.finish();
  writer.writeTag(1, 3);
  writer.writeTag(2, 0);
  writer.writeVarint(BigInt(extension.field.number));
  writer.writeTag(3, 2);
  writer.writeVarint(BigInt(bytes.length));
  writer.writeBytes(bytes);
  writer.writeTag(1, 4);
}

function decodeMessageBody(
  schema: SchemaDescriptor,
  descriptor: MessageDescriptor,
  reader: Reader,
  options: DecodeOptions,
  depth: number,
  recursionLimit: number,
  endGroupField?: number,
): MessageValue {
  if (depth > recursionLimit) throw new WireFormatError(`Message recursion exceeds ${recursionLimit}.`);
  const result = createMessage(schema, descriptor);
  const unknownFields: Uint8Array[] = [];
  while (!reader.done) {
    const start = reader.position;
    const tag = reader.readTag()!;
    if (tag.wireType === 4) {
      if (endGroupField === tag.fieldNumber) {
        if (unknownFields.length > 0 && options.preserveUnknownFields !== false) setUnknownFields(result, unknownFields);
        return result;
      }
      throw new WireFormatError(`Unexpected end-group tag for field ${tag.fieldNumber}.`);
    }
    if (tag.fieldNumber === 1 && tag.wireType === 3 && isMessageSetDescriptor(descriptor)) {
      decodeMessageSetItem(schema, descriptor, reader, result, unknownFields, options, depth, recursionLimit, start);
      continue;
    }
    const declaredField = descriptor.fieldsByNumber.get(tag.fieldNumber);
    const extension = declaredField === undefined
      ? resolveExtensionDescriptor(schema, descriptor.fullName, tag.fieldNumber)
      : undefined;
    const field = declaredField ?? extension?.field;
    if (field === undefined) {
      skipField(reader, tag.fieldNumber, tag.wireType, depth, recursionLimit);
      if (options.preserveUnknownFields !== false) unknownFields.push(reader.copyRange(start));
      continue;
    }
    if (field.label === "repeated" && field.mapKeyType === undefined && isPackable(field.type) && tag.wireType === 2) {
      decodePackedField(schema, field, reader.readSubReader(), result, unknownFields, options, extension);
      continue;
    }
    const expected = expectedWireType(field);
    if (tag.wireType !== expected) {
      throw new WireFormatError(`Field ${descriptor.fullName}.${field.name} uses wire type ${tag.wireType}; expected ${expected}.`);
    }
    if (field.mapKeyType !== undefined) {
      const [key, mapValue] = decodeMapEntry(schema, field, reader.readSubReader(), options, depth, recursionLimit);
      const map = result[field.propertyName] as Record<string, unknown>;
      setOwn(map, String(key), mapValue);
      continue;
    }
    const decoded = readFieldValue(schema, field, reader, options, depth, recursionLimit);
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
      assignExtensionSingular(schema, result, extension, decoded);
    } else {
      assignSingular(schema, result, field, decoded);
    }
  }
  if (endGroupField !== undefined) throw new WireFormatError(`Group field ${endGroupField} was not terminated.`);
  if (unknownFields.length > 0 && options.preserveUnknownFields !== false) setUnknownFields(result, unknownFields);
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
    if (tag.wireType === 4) {
      if (tag.fieldNumber !== 1) throw new WireFormatError(`Mismatched end-group tag ${tag.fieldNumber}; expected 1.`);
      ended = true;
      break;
    }
    hasContents = true;
    if (tag.fieldNumber === 2 && tag.wireType === 0) {
      typeId = Number(BigInt.asUintN(32, reader.readVarint()));
      extension = typeId === 0 ? undefined : resolveExtensionDescriptor(schema, descriptor.fullName, typeId);
      if (pendingPayload !== undefined && extension !== undefined) {
        decodeMessageSetPayload(schema, result, extension, pendingPayload, options, depth, recursionLimit);
        pendingPayload = undefined;
        parsedKnownPayload = true;
      }
    } else if (tag.fieldNumber === 3 && tag.wireType === 2) {
      const payload = reader.readBytes(reader.readLength()).slice();
      if (typeId !== 0 && extension !== undefined) {
        decodeMessageSetPayload(schema, result, extension, payload, options, depth, recursionLimit);
        parsedKnownPayload = true;
      } else {
        pendingPayload = payload;
      }
    } else {
      skipField(reader, tag.fieldNumber, tag.wireType, depth + 1, recursionLimit);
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
  const decoded = decodeMessageBody(schema, child, payload, options, depth + 1, recursionLimit);
  if (!payload.done) throw new WireFormatError(`Message ${child.fullName} left unread bytes.`);
  assignExtensionSingular(schema, target, extension, decoded);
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
      const unknown = new Writer();
      unknown.writeTag(field.number, 0);
      unknown.writeBytes(reader.copyRange(start, reader.position));
      unknownFields.push(unknown.finish());
    }
  }
}

function decodeMapEntry(
  schema: SchemaDescriptor,
  field: FieldDescriptor,
  reader: Reader,
  options: DecodeOptions,
  depth: number,
  recursionLimit: number,
): [string | number | bigint | boolean, unknown] {
  const keyType = field.mapKeyType!;
  const { mapKeyType: _mapKeyType, oneof: _oneof, oneofPropertyName: _oneofPropertyName, ...valueBase } = field;
  const keyDescriptor: FieldDescriptor = { ...valueBase, name: "key", propertyName: "key", jsonName: "key", number: 1, type: keyType, label: "optional", presence: "implicit", packed: false };
  const valueDescriptor: FieldDescriptor = { ...valueBase, name: "value", propertyName: "value", jsonName: "value", number: 2, label: "optional", presence: "implicit", packed: false };
  let key = defaultScalarValue(keyType) as string | number | bigint | boolean;
  let value: unknown = defaultFieldValue(schema, valueDescriptor);
  while (!reader.done) {
    const tag = reader.readTag()!;
    if (tag.wireType === 4) throw new WireFormatError("Map entry contains an unexpected end-group tag.");
    if (tag.fieldNumber === 1) {
      if (tag.wireType !== expectedWireType(keyDescriptor)) throw new WireFormatError("Map key uses an invalid wire type.");
      key = readFieldValue(schema, keyDescriptor, reader, options, depth, recursionLimit) as typeof key;
    } else if (tag.fieldNumber === 2) {
      if (tag.wireType !== expectedWireType(valueDescriptor)) throw new WireFormatError("Map value uses an invalid wire type.");
      value = readFieldValue(schema, valueDescriptor, reader, options, depth, recursionLimit);
    } else {
      skipField(reader, tag.fieldNumber, tag.wireType, depth, recursionLimit);
    }
  }
  return [key, value];
}

function assignSingular(schema: SchemaDescriptor, target: MessageValue, field: FieldDescriptor, value: unknown): void {
  if (field.oneof !== undefined) {
    const oneofProperty = field.oneofPropertyName ?? toPropertyName(field.oneof);
    const current = target[oneofProperty] as { case?: string; value?: unknown } | undefined;
    let assigned = value;
    if (current?.case === field.propertyName && isMessageType(field.type)) {
      assigned = mergeMessage(schema, field.type.message, current.value, value);
    }
    setOwn(target, oneofProperty, { case: field.propertyName, value: assigned });
    return;
  }
  const current = target[field.propertyName];
  if (current !== undefined && isMessageType(field.type)) {
    setOwn(target, field.propertyName, mergeMessage(schema, field.type.message, current, value));
  } else {
    setOwn(target, field.propertyName, value);
  }
}

function assignExtensionSingular(
  schema: SchemaDescriptor,
  target: MessageValue,
  extension: ExtensionDescriptor,
  value: unknown,
): void {
  const extensions = getExtensionSet(target);
  if (extensions === undefined) throw new WireFormatError(`Message ${extension.extendee} has no extension storage.`);
  const current = extensions.get(extension);
  if (current !== undefined && isMessageType(extension.field.type)) {
    extensions.set(extension, mergeMessage(schema, extension.field.type.message, current, value));
  } else {
    extensions.set(extension, value);
  }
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

function mergeMessage(
  schema: SchemaDescriptor,
  messageType: string,
  first: unknown,
  second: unknown,
): MessageValue {
  if (first === undefined || first === null) return second as MessageValue;
  if (second === undefined || second === null) return first as MessageValue;
  const descriptor = resolveMessageDescriptor(schema, messageType);
  const left = requireMessage(first, messageType);
  const right = requireMessage(second, messageType);
  const merged = cloneMessage(schema, descriptor, left);
  for (const field of descriptor.fields) {
    if (field.oneof !== undefined) continue;
    const leftValue = left[field.propertyName];
    const rightValue = right[field.propertyName];
    if (rightValue === undefined) continue;
    if (field.presence === "implicit" && isDefault(schema, field, rightValue)) continue;
    if (field.mapKeyType !== undefined && Object.keys(rightValue as Record<string, unknown>).length === 0) continue;
    if (field.label === "repeated" && Array.isArray(rightValue) && rightValue.length === 0) continue;
    if (field.label === "repeated" && field.mapKeyType === undefined) {
      setOwn(merged, field.propertyName, [...(leftValue as unknown[] ?? []), ...(rightValue as unknown[])]);
    } else if (field.mapKeyType !== undefined) {
      const map = Object.create(null) as Record<string, unknown>;
      for (const [key, value] of Object.entries(leftValue as Record<string, unknown> ?? {})) setOwn(map, key, value);
      for (const [key, value] of Object.entries(rightValue as Record<string, unknown>)) setOwn(map, key, value);
      setOwn(merged, field.propertyName, map);
    } else if (isMessageType(field.type) && leftValue !== undefined) {
      setOwn(merged, field.propertyName, mergeMessage(schema, field.type.message, leftValue, rightValue));
    } else {
      setOwn(merged, field.propertyName, rightValue);
    }
  }
  for (const [oneofName, fields] of descriptor.oneofs) {
    const property = fields[0]?.oneofPropertyName ?? toPropertyName(oneofName);
    const rightValue = right[property];
    if (rightValue !== undefined) setOwn(merged, property, rightValue);
  }
  const leftExtensions = getExtensionSet(merged)!;
  const rightExtensions = getExtensionSet(right);
  if (rightExtensions !== undefined) {
    for (const [extension, rightValue] of rightExtensions) {
      const leftValue = leftExtensions.get(extension);
      if (extension.field.label === "repeated") {
        const leftItems = leftValue as unknown[] | undefined;
        const rightItems = rightValue as unknown[];
        leftExtensions.set(extension, [...leftItems ?? [], ...rightItems]);
      } else if (leftValue !== undefined && isMessageType(extension.field.type)) {
        leftExtensions.set(extension, mergeMessage(schema, extension.field.type.message, leftValue, rightValue));
      } else {
        leftExtensions.set(extension, rightValue);
      }
    }
  }
  const unknown = [...readUnknownFields(left), ...readUnknownFields(right)];
  if (unknown.length > 0) setUnknownFields(merged, unknown);
  return merged;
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
    const payload = new Writer();
    const messageValue = requireMessage(value, descriptor.fullName);
    if (options.checkRequired ?? true) assertInitialized(schema, descriptor, messageValue);
    encodeMessageInto(payload, schema, descriptor, messageValue, options, depth + 1, recursionLimit);
    for (const unknown of readUnknownFields(messageValue)) payload.writeBytes(unknown);
    const bytes = payload.finish();
    if (field.messageEncoding === "delimited") {
      writer.writeBytes(bytes);
      writer.writeTag(field.number, 4);
    } else {
      writer.writeVarint(BigInt(bytes.length));
      writer.writeBytes(bytes);
    }
  } else if (typeof field.type !== "string" && "enum" in field.type) {
    writeInt32(writer, requireInt32(value, field.name));
  } else {
    writeScalarValue(writer, schema, field, value, options, depth, recursionLimit, false);
  }
}

function writeScalarValue(
  writer: Writer,
  schema: SchemaDescriptor,
  field: FieldDescriptor,
  value: unknown,
  options: EncodeOptions,
  depth: number,
  recursionLimit: number,
  withTag = true,
): void {
  const type = field.type;
  if (typeof type !== "string") {
    if (!("enum" in type)) throw new WireFormatError(`Message field ${field.name} cannot be packed.`);
    if (withTag) writer.writeTag(field.number, 0);
    writeInt32(writer, requireInt32(value, field.name));
    return;
  }
  if (withTag) writer.writeTag(field.number, scalarWireType(type));
  switch (type) {
    case "int32":
      writeInt32(writer, requireInt32(value, field.name));
      break;
    case "uint32":
      writer.writeVarint(BigInt(requireUnsigned32(value, field.name)));
      break;
    case "sint32": {
      const number = requireInt32(value, field.name);
      writer.writeVarint(BigInt(((number << 1) ^ (number >> 31)) >>> 0));
      break;
    }
    case "int64":
      writer.writeVarint(BigInt.asUintN(64, requireInt64(value, field.name)));
      break;
    case "uint64":
      writer.writeVarint(requireUint64(value, field.name));
      break;
    case "sint64": {
      const integer = requireInt64(value, field.name);
      writer.writeVarint(BigInt.asUintN(64, (integer << 1n) ^ (integer >> 63n)));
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
      writer.writeVarint(value ? 1n : 0n);
      break;
    case "string": {
      if (typeof value !== "string") throw new WireFormatError(`Field ${field.name} must be a string.`);
      const bytes = encodeUtf8(value, field.utf8Validation !== "none");
      writer.writeVarint(BigInt(bytes.length));
      writer.writeBytes(bytes);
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
): unknown {
  if (isMessageType(field.type)) {
    const descriptor = resolveMessageDescriptor(schema, field.type.message);
    if (field.messageEncoding === "delimited") return decodeMessageBody(schema, descriptor, reader, options, depth + 1, recursionLimit, field.number);
    const nested = reader.readSubReader();
    const decoded = decodeMessageBody(schema, descriptor, nested, options, depth + 1, recursionLimit);
    if (!nested.done) throw new WireFormatError(`Message ${descriptor.fullName} left unread bytes.`);
    return decoded;
  }
  return readScalarValue(reader, field.type, field.utf8Validation);
}

function readScalarValue(
  reader: Reader,
  type: FieldType,
  utf8Validation: FieldDescriptor["utf8Validation"] = "verify",
): unknown {
  if (typeof type !== "string") return Number(BigInt.asIntN(32, reader.readVarint()));
  switch (type) {
    case "int32": return Number(BigInt.asIntN(32, reader.readVarint()));
    case "uint32": return Number(BigInt.asUintN(32, reader.readVarint()));
    case "sint32": {
      const value = Number(BigInt.asUintN(32, reader.readVarint()));
      return (value >>> 1) ^ -(value & 1);
    }
    case "int64": return BigInt.asIntN(64, reader.readVarint());
    case "uint64": return BigInt.asUintN(64, reader.readVarint());
    case "sint64": {
      const value = BigInt.asUintN(64, reader.readVarint());
      return (value >> 1n) ^ -(value & 1n);
    }
    case "fixed32": return reader.readFixed32();
    case "sfixed32": return reader.readSFixed32();
    case "float": return reader.readFloat32();
    case "fixed64": return reader.readFixed64();
    case "sfixed64": return reader.readSFixed64();
    case "double": return reader.readFloat64();
    case "bool": return reader.readVarint() !== 0n;
    case "string": return decodeUtf8(reader.readBytes(reader.readLength()), utf8Validation !== "none");
    case "bytes": return reader.readBytes(reader.readLength()).slice();
  }
}

function skipField(reader: Reader, fieldNumber: number, wireType: number, depth: number, recursionLimit: number): void {
  switch (wireType) {
    case 0:
      reader.readVarint();
      return;
    case 1:
      reader.readBytes(8);
      return;
    case 2:
      reader.readBytes(reader.readLength());
      return;
    case 3: {
      if (depth >= recursionLimit) throw new WireFormatError(`Group recursion exceeds ${recursionLimit}.`);
      while (!reader.done) {
        const tag = reader.readTag()!;
        if (tag.wireType === 4) {
          if (tag.fieldNumber !== fieldNumber) throw new WireFormatError(`Mismatched end-group tag ${tag.fieldNumber}; expected ${fieldNumber}.`);
          return;
        }
        skipField(reader, tag.fieldNumber, tag.wireType, depth + 1, recursionLimit);
      }
      throw new WireFormatError(`Group field ${fieldNumber} was not terminated.`);
    }
    case 5:
      reader.readBytes(4);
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
    if (typeof value === "string") return new TextEncoder().encode(value);
  }
  if (typeof type === "string"
    && ["int32", "uint32", "sint32", "fixed32", "sfixed32", "float", "double"].includes(type)
    && typeof value === "bigint") {
    return Number(value);
  }
  return value;
}

function isDefault(schema: SchemaDescriptor, field: FieldDescriptor, value: unknown): boolean {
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
  let keys = Object.keys(entries);
  if (options.deterministic) keys = keys.sort(compareMapKey);
  const keyType = field.mapKeyType!;
  const { mapKeyType: _mapKeyType, oneof: _oneof, oneofPropertyName: _oneofPropertyName, ...valueBase } = field;
  const keyField: FieldDescriptor = { ...valueBase, name: "key", propertyName: "key", jsonName: "key", number: 1, type: keyType, label: "optional", presence: "implicit", packed: false };
  const valueField: FieldDescriptor = { ...valueBase, name: "value", propertyName: "value", jsonName: "value", number: 2, label: "optional", presence: "implicit", packed: false };
  for (const key of keys) {
    const entryWriter = new Writer();
    const keyValue = convertMapKey(keyType, key);
    if (!isDefault(schema, keyField, keyValue)) writeFieldValue(entryWriter, schema, keyField, keyValue, options, depth, recursionLimit);
    const value = entries[key];
    if (value !== undefined && value !== null && !isDefault(schema, valueField, value)) {
      writeFieldValue(entryWriter, schema, valueField, value, options, depth, recursionLimit);
    }
    const bytes = entryWriter.finish();
    writer.writeTag(field.number, 2);
    writer.writeVarint(BigInt(bytes.length));
    writer.writeBytes(bytes);
  }
}

function convertMapKey(type: ScalarType, key: string): unknown {
  if (type === "string") return key;
  if (type === "bool") return key === "true";
  if (["int64", "uint64", "sint64", "fixed64", "sfixed64"].includes(type)) return BigInt(key);
  return Number(key);
}

function compareMapKey(left: string, right: string): number {
  if (left === right) return 0;
  if (left === "true" || left === "false") return left === "false" ? -1 : 1;
  const a = BigIntOrNumber(left);
  const b = BigIntOrNumber(right);
  if (a !== undefined && b !== undefined) return a < b ? -1 : a > b ? 1 : 0;
  return left < right ? -1 : 1;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function BigIntOrNumber(value: string): bigint | number | undefined {
  if (/^-?\d+$/.test(value)) return BigInt(value);
  return undefined;
}

export function assertInitialized(
  schema: SchemaDescriptor,
  message: MessageDescriptor | string,
  value: object,
): void {
  const descriptor = resolveMessageDescriptor(schema, message);
  const messageValue = requireMessage(value, descriptor.fullName);
  if (!isInitialized(schema, descriptor, messageValue)) throw new WireFormatError(`Message ${descriptor.fullName} is missing a required field.`);
}

function requireMessage(value: unknown, name: string): MessageValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new WireFormatError(`Message ${name} must be an object.`);
  return value as MessageValue;
}

function readUnknownFields(value: MessageValue): readonly Uint8Array[] {
  return value[unknownFieldsSymbol] ?? [];
}

function setUnknownFields(value: MessageValue, unknown: readonly Uint8Array[]): void {
  Object.defineProperty(value, unknownFieldsSymbol, { value: [...unknown], enumerable: false, configurable: true, writable: true });
}

function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
}

function cloneFieldValue(schema: SchemaDescriptor, field: FieldDescriptor, value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof Uint8Array) return value.slice();
  if (isMessageType(field.type)) return cloneMessage(schema, field.type.message, value as Record<string, unknown>);
  return value;
}

function isMessageType(type: FieldType): type is { readonly message: string } {
  return typeof type !== "string" && "message" in type;
}

function isMessageSetDescriptor(descriptor: MessageDescriptor): boolean {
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
  writer.writeVarint(BigInt.asUintN(64, BigInt(value)));
}

function encodeUtf8(value: string, verify = true): Uint8Array {
  if (verify) {
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = value.charCodeAt(index + 1);
        if (index + 1 >= value.length || next < 0xdc00 || next > 0xdfff) throw new WireFormatError("String contains an unpaired UTF-16 surrogate.");
        index++;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        throw new WireFormatError("String contains an unpaired UTF-16 surrogate.");
      }
    }
  }
  return new TextEncoder().encode(value);
}

function decodeUtf8(bytes: Uint8Array, verify = true): string {
  try {
    return new TextDecoder("utf-8", { fatal: verify }).decode(bytes);
  } catch {
    throw new WireFormatError("String field contains invalid UTF-8.");
  }
}
