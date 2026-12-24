import type { ExtensionDescriptor, FieldDescriptor, FieldType, MessageDescriptor, SchemaDescriptor } from "../schema.js";
import { shortestFloat } from "./float.js";
import { ExtensionSet } from "./extensions.js";
import { resolveMessageDescriptor } from "./registry.js";
import { isTextTypeUrl, joinTextBytes, TextLexer } from "./text-lexer.js";
import {
  assertInitialized, BinaryReader, createMessage, decodeMessage, DEFAULT_MAX_MESSAGE_BYTES,
  encodeMessage, isMessageSetDescriptor, MAX_MESSAGE_RECURSION, unknownFieldsSymbol, WireFormatError, type MessageValue,
} from "./wire.js";

export interface TextFormatParseOptions {
  readonly recursionLimit?: number;
  readonly maxBytes?: number;
}

export interface TextFormatPrintOptions {
  readonly recursionLimit?: number;
  readonly expandAny?: boolean;
  readonly printUnknownFields?: boolean;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function textRecursionLimit(limit: number | undefined): number {
  if (limit === undefined) return 100;
  if (!Number.isSafeInteger(limit) || limit < 0) throw new WireFormatError("Text format recursion limit must be a non-negative safe integer.");
  return Math.min(limit, MAX_MESSAGE_RECURSION);
}

/** Parse a TextFormat message using the supplied schema. */
export function parseMessageText(
  schema: SchemaDescriptor,
  message: MessageDescriptor | string,
  text: string,
  options: TextFormatParseOptions = {},
): MessageValue {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new WireFormatError("Text format size limit must be a non-negative safe integer.");
  if (text.length > maxBytes || utf8Encoder.encode(text).length > maxBytes) {
    throw new WireFormatError("Text format exceeds the configured size limit.");
  }
  const limit = textRecursionLimit(options.recursionLimit);
  const descriptor = resolveMessageDescriptor(schema, message);
  const parser = new TextParser(schema, new TextLexer(text), limit);
  const value = parser.message(descriptor, 0);
  assertInitialized(schema, descriptor, value, limit);
  return value;
}

class TextParser {
  constructor(private readonly schema: SchemaDescriptor, private readonly lexer: TextLexer, private readonly limit: number) {}

  message(descriptor: MessageDescriptor, depth: number, end?: string): MessageValue {
    if (depth > this.limit) this.lexer.error("Message recursion exceeds " + this.limit + ".");
    const result = createMessage(this.schema, descriptor);
    const seen = new Set<FieldDescriptor>();
    const oneofs = new Set<string>();
    let expandedAny = false;
    while (true) {
      const token = this.lexer.peek();
      if (end !== undefined && this.lexer.accept(end)) return result;
      if (token.kind === "end") {
        if (end !== undefined) this.lexer.error("Expected " + end + ".", token.offset);
        return result;
      }
      let field: FieldDescriptor | undefined;
      let extension: ExtensionDescriptor | undefined;
      if (this.lexer.accept("[")) {
        const name = this.lexer.bracketName();
        if (descriptor.fullName === "google.protobuf.Any" && name.includes("/")) {
          if (expandedAny || seen.size !== 0) this.lexer.error("An expanded Any cannot contain other fields.");
          const typeName = name.slice(name.lastIndexOf("/") + 1);
          const child = this.schema.messages.get(typeName);
          if (child === undefined) this.lexer.error("Unknown Any type " + typeName + ".");
          this.lexer.accept(":");
          const body = this.messageValue(child, depth + 1);
          result.typeUrl = name;
          result.value = encodeMessage(this.schema, child, body, { recursionLimit: this.limit - depth });
          expandedAny = true;
          this.separator();
          continue;
        }
        extension = textExtension(this.schema, descriptor, name);
        if (extension?.extendee !== descriptor.fullName) this.lexer.error("Unknown extension " + name + ".", token.offset);
        field = extension.field;
      } else {
        const name = this.lexer.take();
        if (name.kind !== "identifier") this.lexer.error("Expected a field name.", name.offset);
        field = descriptor.fieldsByName.get(name.text);
        if (field === undefined) {
          field = descriptor.fields.find((candidate) => candidate.messageEncoding === "delimited"
            && typeof candidate.type !== "string" && "message" in candidate.type
            && candidate.type.message.split(".").pop() === name.text && candidate.name === name.text.toLowerCase());
        }
        if (field === undefined && descriptor.reservedNames?.includes(name.text)) {
          this.skipReservedValue();
          this.separator();
          continue;
        }
        if (field === undefined) this.lexer.error("Unknown field " + name.text + " in " + descriptor.fullName + ".", name.offset);
      }
      if (expandedAny) this.lexer.error("An expanded Any cannot contain other fields.", token.offset);
      if (field.label !== "repeated" && field.mapKeyType === undefined) {
        if (seen.has(field)) this.lexer.error("Field " + field.name + " is specified more than once.", token.offset);
        seen.add(field);
        if (field.oneof !== undefined) {
          if (oneofs.has(field.oneof)) this.lexer.error("Multiple fields in oneof " + field.oneof + ".", token.offset);
          oneofs.add(field.oneof);
        }
      }
      const colon = this.lexer.accept(":");
      const isMessage = typeof field.type !== "string" && "message" in field.type;
      if (!colon && !isMessage && field.mapKeyType === undefined) this.lexer.error("Expected : after " + field.name + ".");
      const append = () => {
        if (field!.mapKeyType !== undefined) {
          const [key, value] = this.mapEntry(field!, depth + 1);
          (result[field!.propertyName] as Record<string, unknown>)[key] = value;
        } else {
          const value = this.fieldValue(field!, depth + 1);
          if (extension !== undefined) {
            const extensions = result.$extensions!;
            if (field!.label === "repeated") {
              const values = extensions.get(extension) as unknown[] | undefined;
              if (values === undefined) extensions.set(extension, [value]);
              else values.push(value);
            } else extensions.set(extension, value);
          } else if (field!.label === "repeated") {
            (result[field!.propertyName] as unknown[]).push(value);
          } else if (field!.oneof !== undefined) {
            result[textOneofProperty(field!)] = { case: field!.propertyName, value };
          } else result[field!.propertyName] = value;
        }
      };
      if (this.lexer.accept("[")) {
        if (field.label !== "repeated" && field.mapKeyType === undefined) this.lexer.error("Only repeated fields accept a list.");
        if (!this.lexer.accept("]")) {
          do { append(); } while (this.lexer.accept(","));
          this.lexer.expect("]");
        }
      } else append();
      this.separator();
    }
  }

  private separator(): void {
    if (!this.lexer.accept(",")) this.lexer.accept(";");
  }

  private messageValue(descriptor: MessageDescriptor, depth: number): MessageValue {
    if (this.lexer.accept("{")) return this.message(descriptor, depth, "}");
    if (this.lexer.accept("<")) return this.message(descriptor, depth, ">");
    return this.lexer.error("Expected a message value.", this.lexer.peek().offset);
  }

  private fieldValue(field: FieldDescriptor, depth: number): unknown {
    return this.value(field.type, depth);
  }

  private value(type: FieldType, depth: number): unknown {
    if (typeof type !== "string") {
      if ("message" in type) return this.messageValue(resolveMessageDescriptor(this.schema, type.message), depth);
      const enumeration = this.schema.enums.get(type.enum);
      if (enumeration === undefined) return this.lexer.error("Unknown enum " + type.enum + ".");
      const token = this.lexer.peek();
      if (token.kind === "identifier") {
        this.lexer.take();
        const value = enumeration.values.get(token.text);
        if (value === undefined) return this.lexer.error("Unknown enum value " + token.text + ".", token.offset);
        return value;
      }
      const value = this.integer(false, 32);
      if (!enumeration.open && !enumeration.namesByNumber.has(Number(value))) return this.lexer.error("Unknown closed enum value.", token.offset);
      return Number(value);
    }
    if (type === "string" || type === "bytes") {
      const first = this.lexer.peek();
      if (first.kind !== "string") return this.lexer.error("Expected a quoted string.", first.offset);
      const parts: Uint8Array[] = [];
      while (this.lexer.peek().kind === "string") parts.push(this.lexer.take().bytes!);
      const bytes = joinTextBytes(parts);
      if (type === "bytes") return bytes;
      try { return utf8Decoder.decode(bytes); }
      catch { return this.lexer.error("String is not valid UTF-8.", first.offset); }
    }
    if (type === "bool") {
      const token = this.lexer.peek();
      if (token.kind === "identifier") {
        this.lexer.take();
        if (["true", "True", "t"].includes(token.text)) return true;
        if (["false", "False", "f"].includes(token.text)) return false;
      } else if (token.kind === "number") {
        const value = this.integer(true, 32);
        if (value === 0n || value === 1n) return value === 1n;
      }
      return this.lexer.error("Expected a boolean.", token.offset);
    }
    if (type === "float" || type === "double") {
      const negative = this.lexer.accept("-");
      const token = this.lexer.take();
      let value: number;
      if (token.kind === "identifier" && /^(?:inf|infinity|nan)$/i.test(token.text)) {
        value = /^nan$/i.test(token.text) ? NaN : Infinity;
      } else if (token.kind === "number" && /^(?:(?:0|[1-9]\d*)(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[fF]?$/.test(token.text)) {
        value = Number(token.text.replace(/[fF]$/, ""));
      } else return this.lexer.error("Expected a floating-point number.", token.offset);
      if (negative) value = -value;
      return type === "float" ? Math.fround(value) : value;
    }
    const unsigned = type.startsWith("u") || type === "fixed32" || type === "fixed64";
    const bits = type.endsWith("64") ? 64 : 32;
    const value = this.integer(unsigned, bits);
    return bits === 64 ? value : Number(value);
  }

  private integer(unsigned: boolean, bits: number): bigint {
    const negative = this.lexer.accept("-");
    const token = this.lexer.take();
    if (unsigned && negative || token.kind !== "number" || !/^(?:0[xX][0-9a-fA-F]+|0[0-7]*|[1-9]\d*)$/.test(token.text)) {
      return this.lexer.error("Expected an integer.", token.offset);
    }
    if (token.text.length > 1024) return this.lexer.error("Integer is out of range.", token.offset);
    const raw = /^0[0-7]+$/.test(token.text) ? "0o" + token.text.slice(1) : token.text;
    let value = BigInt(raw);
    if (negative) value = -value;
    const width = BigInt(bits);
    const min = unsigned ? 0n : -(1n << (width - 1n));
    const max = unsigned ? (1n << width) - 1n : (1n << (width - 1n)) - 1n;
    if (value < min || value > max) return this.lexer.error("Integer is out of range.", token.offset);
    return value;
  }

  private mapEntry(field: FieldDescriptor, depth: number): readonly [string, unknown] {
    if (depth > this.limit) return this.lexer.error("Message recursion exceeds " + this.limit + ".");
    const end = this.lexer.accept("{") ? "}" : this.lexer.accept("<") ? ">" : undefined;
    if (end === undefined) return this.lexer.error("Expected a map entry.", this.lexer.peek().offset);
    const keyType = field.mapKeyType!;
    let key: unknown = defaultTextValue(this.schema, keyType);
    let value: unknown = defaultTextValue(this.schema, field.type);
    const seen = new Set<string>();
    while (!this.lexer.accept(end)) {
      const name = this.lexer.take();
      if (name.kind !== "identifier" || name.text !== "key" && name.text !== "value" || seen.has(name.text)) {
        return this.lexer.error("Invalid map entry field.", name.offset);
      }
      seen.add(name.text);
      const colon = this.lexer.accept(":");
      if (name.text === "key") {
        if (!colon) return this.lexer.error("Expected : after map key.");
        key = this.value(keyType, depth);
      } else {
        if (!colon && (typeof field.type === "string" || !("message" in field.type))) return this.lexer.error("Expected : after map value.");
        value = this.value(field.type, depth + 1);
      }
      this.separator();
    }
    return [String(key), value];
  }

  private skipReservedValue(): void {
    this.skipUnknownField(0);
  }

  private skipUnknownField(depth: number): void {
    const colon = this.lexer.accept(":");
    if (this.lexer.peek().text === "{" || this.lexer.peek().text === "<") {
      this.skipUnknownMessage(depth + 1);
    } else {
      if (!colon) this.lexer.error("Expected : or a message for a reserved field.");
      this.skipUnknownValue(depth);
    }
  }

  private skipUnknownMessage(depth: number): void {
    if (depth > this.limit) this.lexer.error("Message recursion exceeds " + this.limit + ".");
    const end = this.lexer.accept("{") ? "}" : this.lexer.accept("<") ? ">" : undefined;
    if (end === undefined) this.lexer.error("Expected a message in a reserved field.");
    while (!this.lexer.accept(end)) {
      if (this.lexer.accept("[")) this.lexer.bracketName();
      else {
        const name = this.lexer.take();
        if (name.kind !== "identifier") this.lexer.error("Invalid reserved field.", name.offset);
      }
      this.skipUnknownField(depth);
      this.separator();
    }
  }

  private skipUnknownValue(depth: number): void {
    if (this.lexer.accept("[")) {
      if (!this.lexer.accept("]")) {
        do {
          if (this.lexer.peek().text === "{" || this.lexer.peek().text === "<") this.skipUnknownMessage(depth + 1);
          else {
            if (depth + 1 > this.limit) this.lexer.error("Message recursion exceeds " + this.limit + ".");
            this.skipUnknownValue(depth + 1);
          }
        } while (this.lexer.accept(","));
        this.lexer.expect("]");
      }
      return;
    }
    const negative = this.lexer.accept("-");
    const token = this.lexer.take();
    if (token.kind !== "number" && token.kind !== "identifier" && (!negative && token.kind !== "string")) {
      this.lexer.error("Invalid reserved field.", token.offset);
    }
    if (negative && token.kind === "identifier" && !/^(?:inf|infinity|nan)$/i.test(token.text)) {
      this.lexer.error("Invalid reserved field.", token.offset);
    }
    if (token.kind === "string") while (this.lexer.peek().kind === "string") this.lexer.take();
  }
}

function textOneofProperty(field: FieldDescriptor): string {
  return field.oneofPropertyName ?? field.oneof!.replace(/_([a-zA-Z0-9])/g, (_, letter: string) => letter.toUpperCase());
}

function textExtension(schema: SchemaDescriptor, descriptor: MessageDescriptor, name: string): ExtensionDescriptor | undefined {
  const named = schema.extensions.get(name);
  if (named?.extendee === descriptor.fullName) return named;
  if (!isMessageSetDescriptor(descriptor)) return undefined;
  for (const extension of schema.extensions.values()) {
    const type = extension.field.type;
    if (extension.extendee === descriptor.fullName && extension.field.label === "optional"
      && typeof type !== "string" && "message" in type && type.message === name
      && extension.fullName.slice(0, extension.fullName.lastIndexOf(".")) === name) return extension;
  }
  return undefined;
}

function defaultTextValue(schema: SchemaDescriptor, type: FieldType): unknown {
  if (typeof type !== "string") {
    if ("message" in type) return createMessage(schema, type.message);
    return schema.enums.get(type.enum)?.values.values().next().value ?? 0;
  }
  if (type === "string") return "";
  if (type === "bytes") return new Uint8Array();
  if (type === "bool") return false;
  return type.endsWith("64") ? 0n : 0;
}

/** Print a message in TextFormat. Unknown wire fields can be included for debugging. */
export function stringifyMessageText(
  schema: SchemaDescriptor,
  message: MessageDescriptor | string,
  value: object,
  options: TextFormatPrintOptions = {},
): string {
  const descriptor = resolveMessageDescriptor(schema, message);
  const limit = textRecursionLimit(options.recursionLimit);
  // The binary encoder checks field types, presence, oneofs and extensions.
  encodeMessage(schema, descriptor, value, { recursionLimit: limit });
  const lines: string[] = [];
  printTextMessage(schema, descriptor, value as MessageValue, options, limit, 0, lines);
  return lines.length === 0 ? "" : lines.join("\n") + "\n";
}

function printTextMessage(
  schema: SchemaDescriptor,
  descriptor: MessageDescriptor,
  value: MessageValue,
  options: TextFormatPrintOptions,
  limit: number,
  depth: number,
  lines: string[],
): void {
  if (depth > limit) throw new WireFormatError("Text format recursion exceeds " + limit + ".");
  const indent = "  ".repeat(depth);
  if (options.expandAny && depth < limit && descriptor.fullName === "google.protobuf.Any"
    && typeof value.typeUrl === "string" && value.value instanceof Uint8Array) {
    const slash = value.typeUrl.lastIndexOf("/");
    const child = slash > 0 ? schema.messages.get(value.typeUrl.slice(slash + 1)) : undefined;
    if (child !== undefined && isTextTypeUrl(value.typeUrl)) {
      let decoded: object | undefined;
      try {
        decoded = decodeMessage(schema, child, value.value, { recursionLimit: limit - depth - 1 });
      } catch (error) {
        if (!(error instanceof WireFormatError)) throw error;
      }
      if (decoded !== undefined) {
        lines.push(indent + "[" + value.typeUrl + "] {");
        printTextMessage(schema, child, decoded as MessageValue, options, limit, depth + 1, lines);
        lines.push(indent + "}");
        return;
      }
    }
  }
  const fields = descriptor.fields.map((field) => ({ field, extension: undefined as ExtensionDescriptor | undefined }));
  if (value.$extensions instanceof ExtensionSet) {
    for (const [extension] of value.$extensions) fields.push({ field: extension.field, extension });
  }
  fields.sort((left, right) => left.field.number - right.field.number);
  for (const { field, extension } of fields) {
    const current = extension !== undefined ? value.$extensions?.get(extension)
      : field.oneof !== undefined
        ? (value[textOneofProperty(field)] as { case?: string; value?: unknown } | undefined)?.case === field.propertyName
          ? (value[textOneofProperty(field)] as { value?: unknown }).value : undefined
        : value[field.propertyName];
    if (current === undefined || current === null) continue;
    let name = extension === undefined ? field.name : "[" + extension.fullName + "]";
    if (extension !== undefined && isMessageSetDescriptor(descriptor) && field.label === "optional"
      && typeof field.type !== "string" && "message" in field.type
      && extension.fullName.slice(0, extension.fullName.lastIndexOf(".")) === field.type.message) {
      name = "[" + field.type.message + "]";
    }
    if (extension === undefined && field.messageEncoding === "delimited" && typeof field.type !== "string" && "message" in field.type) {
      const groupName = field.type.message.split(".").pop()!;
      if (field.name === groupName.toLowerCase()) name = groupName;
    }
    if (field.mapKeyType !== undefined) {
      const entries = Object.entries(current as Record<string, unknown>);
      entries.sort(([left], [right]) => compareTextKeys(field.mapKeyType!, left, right));
      for (const [key, item] of entries) {
        lines.push(indent + name + " {");
        const keyValue = field.mapKeyType === "string" ? key
          : field.mapKeyType === "bool" ? key === "true"
            : field.mapKeyType.endsWith("64") ? BigInt(key) : Number(key);
        lines.push(indent + "  key: " + formatTextScalar(schema, field.mapKeyType, keyValue));
        printTextField(schema, field.type, "value", item ?? defaultTextValue(schema, field.type), options, limit, depth + 1, lines);
        lines.push(indent + "}");
      }
    } else if (field.label === "repeated") {
      for (const item of current as unknown[]) printTextField(schema, field.type, name, item, options, limit, depth, lines);
    } else if (field.presence !== "implicit" || extension !== undefined || !isTextDefault(schema, field, current)) {
      printTextField(schema, field.type, name, current, options, limit, depth, lines);
    }
  }
  if (options.printUnknownFields) {
    for (const bytes of value[unknownFieldsSymbol] ?? []) {
      printUnknownText(new BinaryReader(bytes), depth, limit, lines);
    }
  }
}

function printTextField(
  schema: SchemaDescriptor,
  type: FieldType,
  name: string,
  value: unknown,
  options: TextFormatPrintOptions,
  limit: number,
  depth: number,
  lines: string[],
): void {
  const indent = "  ".repeat(depth);
  if (typeof type !== "string" && "message" in type) {
    lines.push(indent + name + " {");
    printTextMessage(schema, resolveMessageDescriptor(schema, type.message), value as MessageValue, options, limit, depth + 1, lines);
    lines.push(indent + "}");
  } else {
    lines.push(indent + name + ": " + formatTextScalar(schema, type, value));
  }
}

function isTextDefault(schema: SchemaDescriptor, field: FieldDescriptor, value: unknown): boolean {
  if (typeof field.type !== "string") {
    if ("message" in field.type) return false;
    return value === schema.enums.get(field.type.enum)?.values.values().next().value;
  }
  if (field.type === "bytes") return value instanceof Uint8Array && value.length === 0;
  if (field.type === "float" || field.type === "double") return Object.is(value, 0);
  return value === defaultTextValue(schema, field.type);
}

function formatTextScalar(schema: SchemaDescriptor, type: FieldType, value: unknown): string {
  if (typeof type !== "string") {
    if (!("enum" in type)) throw new WireFormatError("Expected a scalar text value.");
    return schema.enums.get(type.enum)?.namesByNumber.get(value as number)?.[0] ?? String(value);
  }
  if (type === "string") return quoteTextBytes(utf8Encoder.encode(value as string));
  if (type === "bytes") return quoteTextBytes(value as Uint8Array);
  if (type === "bool") return value ? "true" : "false";
  if (type === "float" || type === "double") {
    const number = value as number;
    if (Number.isNaN(number)) return "nan";
    if (number === Infinity) return "inf";
    if (number === -Infinity) return "-inf";
    if (Object.is(number, -0)) return "-0";
    return String(type === "float" ? shortestFloat(Math.fround(number)) : number);
  }
  return String(value);
}

const textByteEscapes = Array.from({ length: 256 }, (_, byte) => {
  if (byte === 34) return '\\"';
  if (byte === 92) return "\\\\";
  if (byte === 10) return "\\n";
  if (byte === 13) return "\\r";
  if (byte === 9) return "\\t";
  if (byte >= 32 && byte <= 126) return String.fromCharCode(byte);
  return "\\" + byte.toString(8).padStart(3, "0");
});

function quoteTextBytes(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 4096) {
    const count = Math.min(4096, bytes.length - offset);
    for (let index = 0; index < count; index++) parts[index] = textByteEscapes[bytes[offset + index]!]!;
    parts.length = count;
    chunks.push(parts.join(""));
  }
  return '"' + chunks.join("") + '"';
}

function compareTextKeys(type: NonNullable<FieldDescriptor["mapKeyType"]>, left: string, right: string): number {
  if (left === right) return 0;
  if (type === "string") return left < right ? -1 : 1;
  if (type === "bool") return left === "false" ? -1 : 1;
  return BigInt(left) < BigInt(right) ? -1 : 1;
}

function printUnknownText(reader: BinaryReader, depth: number, limit: number, lines: string[], end?: number, budget = 10): void {
  if (depth > limit) throw new WireFormatError("Text format recursion exceeds " + limit + ".");
  const indent = "  ".repeat(depth);
  while (!reader.done) {
    const tag = reader.readTag()!;
    const number = tag >>> 3;
    const wire = tag & 7;
    if (wire === 4) {
      if (number !== end) throw new WireFormatError("Unexpected end-group tag.");
      return;
    }
    if (wire === 0) lines.push(indent + number + ": " + reader.readVarint());
    else if (wire === 1) lines.push(indent + number + ": 0x" + reader.readFixed64().toString(16).padStart(16, "0"));
    else if (wire === 2) {
      const bytes = reader.readBytes(reader.readLength());
      const embedded: string[] = [];
      let isMessage = false;
      if (bytes.length > 0 && budget > 0 && depth < limit) {
        try {
          printUnknownText(new BinaryReader(bytes), depth + 1, limit, embedded, undefined, budget - 1);
          isMessage = true;
        } catch (error) {
          if (!(error instanceof WireFormatError)) throw error;
        }
      }
      if (isMessage) {
        lines.push(indent + number + " {");
        for (const line of embedded) lines.push(line);
        lines.push(indent + "}");
      } else lines.push(indent + number + ": " + quoteTextBytes(bytes));
    }
    else if (wire === 3) {
      lines.push(indent + number + " {");
      printUnknownText(reader, depth + 1, limit, lines, number, budget);
      lines.push(indent + "}");
    } else if (wire === 5) lines.push(indent + number + ": 0x" + reader.readFixed32().toString(16).padStart(8, "0"));
    else throw new WireFormatError("Invalid unknown field wire type.");
  }
  if (end !== undefined) throw new WireFormatError("Unterminated unknown group.");
}
