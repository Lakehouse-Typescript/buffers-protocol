import type { MessageDescriptor } from "../schema.js";
import { defaultRegistry, resolveExtensionDescriptor, resolveMessageDescriptor } from "./registry.js";
import {
  BinaryReader, BinaryWriter, canSkipDecodedRequiredCheck, type DecodeOptions, DEFAULT_MAX_MESSAGE_BYTES, decodeMessage, isInitializedAtDepth,
  type MessageValue, MAX_GENERATED_RECURSION, readDelimitedMessage, skipField, unknownFieldsSymbol, writeMessageAtDepth,
} from "./wire.js";

// The functions in this file are for generated code.

/** Appends the fields of a message. `checked` says that no required field is missing. */
export type WriteMessage<T> = (writer: BinaryWriter, value: T, depth: number, checked: boolean) => void;
/** Reads up to the end of the reader, or returns undefined if the general codec has to read the message. */
export type ReadMessage<T> = (reader: BinaryReader, depth: number, compact: boolean) => T | undefined;

interface Codec {
  readonly write: WriteMessage<never>;
  readonly read: ReadMessage<unknown>;
}

const codecs = new WeakMap<MessageDescriptor, Codec>();

/** Lets other generated files use the generated codec of a message. */
export function registerCodec<T>(descriptor: MessageDescriptor, write: WriteMessage<T>, read: ReadMessage<T>): void {
  codecs.set(descriptor, { write, read });
}

export function encodeWith<T>(write: WriteMessage<T>, value: T): Uint8Array {
  const writer = BinaryWriter.acquire();
  write(writer, value, 0, false);
  return writer.finish();
}

export function decodeWith<T>(read: ReadMessage<T>, name: string, bytes: Uint8Array, options: DecodeOptions | undefined): T {
  const isPlain = options === undefined || options.preserveUnknownFields === undefined && options.checkRequired === undefined
    && options.recursionLimit === undefined && options.maxBytes === undefined;
  const value = isPlain && bytes.length <= DEFAULT_MAX_MESSAGE_BYTES
    ? read(new BinaryReader(bytes), 0, options?.omitEmptyExtensions !== false)
    : undefined;
  return value ?? decodeMessage(defaultRegistry, name, bytes, options) as T;
}

/** Appends a message with the general codec. */
export function writeMessage(writer: BinaryWriter, name: string, value: unknown, depth: number): void {
  writeMessageAtDepth(writer, defaultRegistry, resolveMessageDescriptor(defaultRegistry, name), value, depth);
}

export function writeNested<T>(writer: BinaryWriter, write: WriteMessage<T>, value: T, depth: number): void {
  const frame = writer.beginDelimited();
  write(writer, value, depth, true);
  writer.endDelimited(frame);
}

/** Appends a message whose codec is in another file, or that has none. */
export function writeNestedMessage(writer: BinaryWriter, name: string, value: unknown, depth: number): void {
  const frame = writer.beginDelimited();
  const descriptor = resolveMessageDescriptor(defaultRegistry, name);
  const codec = codecs.get(descriptor);
  if (codec === undefined) writeMessageAtDepth(writer, defaultRegistry, descriptor, value, depth);
  else codec.write(writer, value as never, depth, true);
  writer.endDelimited(frame);
}

export function readNested<T>(reader: BinaryReader, read: ReadMessage<T>, depth: number, compact: boolean): T | undefined {
  const frame = reader.enterDelimited();
  const value = read(reader, depth, compact);
  if (value !== undefined) reader.leaveDelimited(frame);
  return value;
}

/** Reads a message whose codec is in another file, or that has none. */
export function readNestedMessage(reader: BinaryReader, name: string, depth: number, compact: boolean): unknown {
  const descriptor = defaultRegistry.messages.get(name);
  if (descriptor === undefined) return undefined;
  const codec = codecs.get(descriptor);
  if (codec !== undefined) return readNested(reader, codec.read, depth, compact);
  const value = readDelimitedMessage(defaultRegistry, descriptor, reader, compact ? {} : { omitEmptyExtensions: false }, depth, MAX_GENERATED_RECURSION);
  const isComplete = canSkipDecodedRequiredCheck(defaultRegistry, descriptor)
    || isInitializedAtDepth(defaultRegistry, descriptor, value, depth, MAX_GENERATED_RECURSION);
  return isComplete ? value : undefined;
}

/** Skips a field that the generated code does not know. Returns false if the general codec has to read the message. */
export function keepUnknownField(reader: BinaryReader, start: number, tag: number, name: string, value: object, depth: number): boolean {
  const number = tag >>> 3;
  if ((tag & 7) === 4 || resolveExtensionDescriptor(defaultRegistry, name, number) !== undefined) return false;
  skipField(reader, number, tag & 7, depth, MAX_GENERATED_RECURSION);
  const message = value as MessageValue;
  const unknown = message[unknownFieldsSymbol] as Uint8Array[] | undefined;
  if (unknown === undefined) {
    Object.defineProperty(message, unknownFieldsSymbol, { value: [reader.copyRange(start)], enumerable: false, configurable: true, writable: true });
  } else unknown.push(reader.copyRange(start));
  return true;
}
