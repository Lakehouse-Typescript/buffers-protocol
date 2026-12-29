import type {
  EnumDescriptor,
  FieldDescriptor,
  FieldType,
  MessageDescriptor,
  ScalarType,
  SchemaDescriptor,
} from "../schema.js";
import { resolveMessageDescriptor } from "./registry.js";
import { ExtensionSet } from "./extensions.js";
import { shortestFloat } from "./float.js";
import {
  assertInitialized, assertWellFormed, createMessage, decodeMessage, encodeMessage, getFieldValue,
  MAX_MESSAGE_RECURSION, type MessageValue, WireFormatError,
} from "./wire.js";

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

class JsonNumberToken {
  constructor(readonly raw: string) {}
}

const jsonObjectEntriesSymbol = Symbol("protobuf JSON object entries");
const ignoredEnumValue = Symbol("ignored protobuf JSON enum value");

export interface JsonOptions {
  readonly emitDefaultValues?: boolean;
  readonly useProtoFieldNames?: boolean;
  readonly enumsAsNumbers?: boolean;
  readonly ignoreUnknownFields?: boolean;
  /** Reject repeated fields, aliases, conflicting oneof members and duplicate map keys when reading JSON. */
  readonly rejectDuplicateFields?: boolean;
  readonly sortMapKeys?: boolean;
  readonly recursionLimit?: number;
}

/** Options for a value from JSON.parse, which keeps a repeated key at its first position. */
interface UnorderedJsonOptions extends JsonOptions {
  readonly isUnordered?: true;
}

/** Thrown if the result depends on the order of the keys in the text. */
class KeyOrderNeeded extends Error {}

const wrapperTypes = new Map<string, ScalarType>([
  ["google.protobuf.DoubleValue", "double"],
  ["google.protobuf.FloatValue", "float"],
  ["google.protobuf.Int64Value", "int64"],
  ["google.protobuf.UInt64Value", "uint64"],
  ["google.protobuf.Int32Value", "int32"],
  ["google.protobuf.UInt32Value", "uint32"],
  ["google.protobuf.BoolValue", "bool"],
  ["google.protobuf.StringValue", "string"],
  ["google.protobuf.BytesValue", "bytes"],
]);

const specialMessageNames = new Set([
  "google.protobuf.Any",
  "google.protobuf.Duration",
  "google.protobuf.FieldMask",
  "google.protobuf.ListValue",
  "google.protobuf.Struct",
  "google.protobuf.Timestamp",
  "google.protobuf.Value",
  ...wrapperTypes.keys(),
]);

export function toJson(
  schema: SchemaDescriptor,
  message: MessageDescriptor | string,
  value: object,
  options: JsonOptions = {},
): JsonValue {
  const descriptor = resolveMessageDescriptor(schema, message);
  const recursionLimit = checkedJsonRecursionLimit(options.recursionLimit);
  assertInitialized(schema, descriptor, value, MAX_MESSAGE_RECURSION);
  return messageToJson(schema, descriptor, value as Record<string, unknown>, options, 0, recursionLimit);
}

export function fromJson(
  schema: SchemaDescriptor,
  message: MessageDescriptor | string,
  json: unknown,
  options: JsonOptions = {},
): MessageValue {
  const descriptor = resolveMessageDescriptor(schema, message);
  const recursionLimit = checkedJsonRecursionLimit(options.recursionLimit);
  const value = messageFromJson(schema, descriptor, json, options, 0, recursionLimit);
  assertInitialized(schema, descriptor, value, MAX_MESSAGE_RECURSION);
  return value;
}

/** Whether `toJson` has produced a -0, which JSON.stringify would print as 0. */
let hasNegativeZero = false;

export function stringifyMessage(
  schema: SchemaDescriptor,
  message: MessageDescriptor | string,
  value: object,
  options: JsonOptions & { readonly space?: string | number } = {},
): string {
  hasNegativeZero = false;
  const json = toJson(schema, message, value, options);
  if (!hasNegativeZero) return JSON.stringify(json, null, options.space);
  const rawJSON = (JSON as typeof JSON & { rawJSON?: (text: string) => unknown }).rawJSON;
  if (rawJSON) {
    return JSON.stringify(json, (_key, item: unknown) =>
      typeof item === "number" && Object.is(item, -0) ? rawJSON("-0.0") : item, options.space);
  }
  const serialized = JSON.stringify(json, null, options.space);
  let marker = "__protobuf_negative_zero__";
  while (serialized.includes(JSON.stringify(marker))) marker += "_";
  return JSON.stringify(json, (_key, item: unknown) =>
    typeof item === "number" && Object.is(item, -0) ? marker : item, options.space)
    .replaceAll(JSON.stringify(marker), "-0.0");
}

export function parseMessageJson(
  schema: SchemaDescriptor,
  message: MessageDescriptor | string,
  json: string,
  options: JsonOptions = {},
): MessageValue {
  try {
    if (!options.rejectDuplicateFields && !needsExactParser.test(json) && !hasEscapedKey(json)) {
      try {
        const unordered: UnorderedJsonOptions = { ...options, isUnordered: true };
        return fromJson(schema, message, JSON.parse(json), unordered);
      } catch (error) {
        // The parser below keeps the order, and reports what is wrong with the text.
        if (!(error instanceof KeyOrderNeeded || error instanceof SyntaxError)) throw error;
      }
    }
    return fromJson(schema, message, parseLosslessJson(json, checkedJsonRecursionLimit(options.recursionLimit)), options);
  } catch (error) {
    if (error instanceof WireFormatError) throw error;
    throw new WireFormatError(`Invalid ProtoJSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function messageToJson(
  schema: SchemaDescriptor,
  descriptor: MessageDescriptor,
  value: Record<string, unknown>,
  options: JsonOptions,
  depth: number,
  recursionLimit: number,
): JsonValue {
  if (depth > recursionLimit) throw new WireFormatError(`JSON recursion exceeds ${recursionLimit}.`);
  const fullName = descriptor.fullName;
  if (fullName === "google.protobuf.Timestamp") return timestampToJson(value);
  if (fullName === "google.protobuf.Duration") return durationToJson(value);
  if (fullName === "google.protobuf.FieldMask") return fieldMaskToJson(value);
  if (fullName === "google.protobuf.Any") return anyToJson(schema, value, options, depth, recursionLimit);
  if (fullName === "google.protobuf.Struct") return structToJson(schema, value, options, depth, recursionLimit);
  if (fullName === "google.protobuf.ListValue") return listValueToJson(schema, value, options, depth, recursionLimit);
  if (fullName === "google.protobuf.Value") return valueToJson(schema, value, options, depth, recursionLimit);
  const wrapperType = wrapperTypes.get(fullName);
  if (wrapperType !== undefined) {
    return scalarToJson(wrapperType, value.value ?? getFieldValue(schema, descriptor, value, "value"));
  }

  const output: { [key: string]: JsonValue } = {};
  for (const field of descriptor.fields) {
    const jsonName = options.useProtoFieldNames ? field.name : field.jsonName;
    let fieldValue: unknown;
    if (field.oneof !== undefined) {
      const oneof = value[field.oneofPropertyName ?? toPropertyName(field.oneof)] as { case?: string; value?: unknown } | undefined;
      if (oneof?.case === undefined) continue;
      if (oneof.case !== field.propertyName) continue;
      fieldValue = oneof.value;
    } else {
      fieldValue = value[field.propertyName];
      if (options.emitDefaultValues && (fieldValue === undefined || fieldValue === null)
        && (field.presence === "implicit" || field.label === "repeated" || field.mapKeyType !== undefined)) {
        fieldValue = getFieldValue(schema, descriptor, value, field.name);
      }
    }
    if (fieldValue === undefined || fieldValue === null) continue;
    if (field.mapKeyType !== undefined) {
      const entries = Object.entries(fieldValue as Record<string, unknown>)
        .map(([key, item]) => [parseMapKey(field.mapKeyType!, key), item] as const);
      if (entries.length === 0 && !options.emitDefaultValues) continue;
      if (options.sortMapKeys) entries.sort(([left], [right]) => compareMapKey(field.mapKeyType!, left, right));
      const mapOutput: { [key: string]: JsonValue } = {};
      for (const [key, mapValue] of entries) {
        setJson(mapOutput, key, fieldValueToJson(schema, field, mapValue, options, depth + 1, recursionLimit));
      }
      setJson(output, jsonName, mapOutput);
      continue;
    }
    if (field.label === "repeated") {
      const items = fieldValue as unknown[];
      if (items.length === 0 && !options.emitDefaultValues) continue;
      setJson(output, jsonName, items.map((item) => fieldValueToJson(schema, field, item, options, depth + 1, recursionLimit)));
      continue;
    }
    if (field.presence === "implicit" && isDefaultValue(schema, field, fieldValue) && !options.emitDefaultValues) continue;
    setJson(output, jsonName, fieldValueToJson(schema, field, fieldValue, options, depth + 1, recursionLimit));
  }
  const extensions = value.$extensions;
  if (extensions instanceof ExtensionSet) {
    for (const [extension, extensionValue] of extensions) {
      if (extension.extendee !== descriptor.fullName || extensionValue === undefined || extensionValue === null) continue;
      const key = `[${extension.fullName}]`;
      const field = extension.field;
      if (field.label === "repeated") {
        const items = extensionValue as unknown[];
        if (items.length === 0 && !options.emitDefaultValues) continue;
        setJson(output, key, items.map((item) => fieldValueToJson(schema, field, item, options, depth + 1, recursionLimit)));
      } else {
        setJson(output, key, fieldValueToJson(schema, field, extensionValue, options, depth + 1, recursionLimit));
      }
    }
  }
  return output;
}

function messageFromJson(
  schema: SchemaDescriptor,
  descriptor: MessageDescriptor,
  json: unknown,
  options: UnorderedJsonOptions,
  depth: number,
  recursionLimit: number,
): MessageValue {
  if (depth > recursionLimit) throw new WireFormatError(`JSON recursion exceeds ${recursionLimit}.`);
  const fullName = descriptor.fullName;
  if (fullName === "google.protobuf.Timestamp") return timestampFromJson(schema, descriptor, json);
  if (fullName === "google.protobuf.Duration") return durationFromJson(schema, descriptor, json);
  if (fullName === "google.protobuf.FieldMask") return fieldMaskFromJson(schema, descriptor, json);
  if (fullName === "google.protobuf.Any") return anyFromJson(schema, descriptor, json, options, depth, recursionLimit);
  if (fullName === "google.protobuf.Struct") return structFromJson(schema, descriptor, json, options, depth, recursionLimit);
  if (fullName === "google.protobuf.ListValue") return listValueFromJson(schema, descriptor, json, options, depth, recursionLimit);
  if (fullName === "google.protobuf.Value") return valueFromJson(schema, descriptor, json, options, depth, recursionLimit);
  const wrapperType = wrapperTypes.get(fullName);
  if (wrapperType !== undefined) {
    const wrapped = createMessage(schema, descriptor);
    if (json !== null) setOwn(wrapped, "value", scalarFromJson(wrapperType, json));
    return wrapped;
  }

  if (!isJsonObject(json)) throw new WireFormatError(`Message ${fullName} must be represented by a JSON object.`);
  const output = createMessage(schema, descriptor);
  const fields = getJsonFields(descriptor);
  const seenFields = options.rejectDuplicateFields ? new Set<FieldDescriptor>() : undefined;
  const checkDuplicate = (field: FieldDescriptor): void => {
    if (seenFields === undefined) return;
    if (seenFields.has(field)) throw new WireFormatError(`Duplicate JSON field ${field.name} in ${fullName}.`);
    seenFields.add(field);
  };
  const ordered = orderedEntries(json);
  let oneofs: Set<string> | undefined;
  const keys = ordered?.map(([key]) => key) ?? Object.keys(json);
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    const rawValue = ordered === undefined ? json[key] : ordered[index]![1];
    const field = fields.get(key);
    if (field === undefined) {
      const extension = findJsonExtension(schema, descriptor.fullName, key);
      if (extension !== undefined) {
        checkDuplicate(extension.field);
        if (extension.field.label === "repeated") {
          if (rawValue === null) {
            output.$extensions!.delete(extension);
            continue;
          }
          if (!Array.isArray(rawValue)) throw new WireFormatError(`Extension ${extension.fullName} must be a JSON array.`);
          if (!isNullJsonValueField(extension.field.type) && rawValue.includes(null)) throw new WireFormatError(`Repeated extension ${extension.fullName} cannot contain null.`);
          output.$extensions!.set(extension, repeatedValuesFromJson(schema, extension.field, rawValue, options, depth + 1, recursionLimit));
        } else if (rawValue !== null || isNullJsonValueField(extension.field.type)) {
          const value = fieldValueFromJson(schema, extension.field, rawValue, options, depth + 1, recursionLimit);
          if (value !== ignoredEnumValue) output.$extensions!.set(extension, value);
        } else {
          output.$extensions!.delete(extension);
        }
        continue;
      }
      if (options.ignoreUnknownFields) continue;
      throw new WireFormatError(`Unknown JSON field ${JSON.stringify(key)} in ${fullName}.`);
    }
    checkDuplicate(field);
    if (options.isUnordered) {
      if (key !== field.jsonName && Object.hasOwn(json, field.jsonName)) throw new KeyOrderNeeded();
      if (field.oneof !== undefined) {
        if (oneofs?.has(field.oneof)) throw new KeyOrderNeeded();
        (oneofs ??= new Set()).add(field.oneof);
      }
    }
    if (field.label === "repeated" && field.mapKeyType === undefined) {
      if (rawValue === null) {
        setOwn(output, field.propertyName, []);
        continue;
      }
      if (!Array.isArray(rawValue)) throw new WireFormatError(`Field ${field.name} must be a JSON array.`);
      if (!isNullJsonValueField(field.type) && rawValue.includes(null)) throw new WireFormatError(`Repeated field ${field.name} cannot contain null.`);
      setOwn(output, field.propertyName, repeatedValuesFromJson(schema, field, rawValue, options, depth + 1, recursionLimit));
    } else if (field.mapKeyType !== undefined) {
      if (rawValue === null) {
        setOwn(output, field.propertyName, Object.create(null) as Record<string, unknown>);
        continue;
      }
      if (!isJsonObject(rawValue)) throw new WireFormatError(`Map field ${field.name} must be a JSON object.`);
      const map = Object.create(null) as Record<string, unknown>;
      // An ignored enum value still counts as an occurrence of its key.
      const seenKeys = options.rejectDuplicateFields ? new Set<string>() : undefined;
      for (const [keyValue, item] of jsonObjectEntries(rawValue)) {
        if (item === null && !isNullJsonValueField(field.type)) {
          throw new WireFormatError(`Map field ${field.name} cannot contain null values.`);
        }
        const normalizedKey = parseMapKey(field.mapKeyType, keyValue);
        if (options.isUnordered && normalizedKey !== keyValue) throw new KeyOrderNeeded();
        if (seenKeys?.has(normalizedKey)) {
          throw new WireFormatError(`Duplicate JSON map key ${JSON.stringify(normalizedKey)} in ${fullName}.${field.name}.`);
        }
        seenKeys?.add(normalizedKey);
        const value = fieldValueFromJson(schema, field, item, options, depth + 1, recursionLimit);
        if (value !== ignoredEnumValue) setOwn(map, normalizedKey, value);
      }
      setOwn(output, field.propertyName, map);
    } else if (rawValue === null && !isNullJsonValueField(field.type)) {
      resetJsonField(output, createMessage(schema, descriptor), field);
      continue;
    } else {
      const value = fieldValueFromJson(schema, field, rawValue, options, depth + 1, recursionLimit);
      if (value === ignoredEnumValue) continue;
      if (field.oneof !== undefined) {
        const property = field.oneofPropertyName ?? toPropertyName(field.oneof);
        const active = output[property] as { case?: string } | undefined;
        if (options.rejectDuplicateFields && active !== undefined && active.case !== field.propertyName) {
          throw new WireFormatError(`Multiple fields from oneof ${field.oneof} in ${fullName}.`);
        }
        setOwn(output, property, { case: field.propertyName, value });
      } else {
        setOwn(output, field.propertyName, value);
      }
    }
  }
  return output;
}

const jsonFields = new WeakMap<MessageDescriptor, ReadonlyMap<string, FieldDescriptor>>();

/** Fields by JSON name and by Proto name. A JSON name wins over a Proto name. */
function getJsonFields(descriptor: MessageDescriptor): ReadonlyMap<string, FieldDescriptor> {
  let fields = jsonFields.get(descriptor);
  if (fields === undefined) {
    fields = new Map([
      ...descriptor.fields.map((field) => [field.name, field] as const),
      ...descriptor.fields.map((field) => [field.jsonName, field] as const).reverse(),
    ]);
    jsonFields.set(descriptor, fields);
  }
  return fields;
}

function repeatedValuesFromJson(
  schema: SchemaDescriptor,
  field: FieldDescriptor,
  values: unknown[],
  options: JsonOptions,
  depth: number,
  recursionLimit: number,
): unknown[] {
  const result: unknown[] = [];
  for (const item of values) {
    const value = fieldValueFromJson(schema, field, item, options, depth, recursionLimit);
    if (value !== ignoredEnumValue) result.push(value);
  }
  return result;
}

function findJsonExtension(schema: SchemaDescriptor, extendee: string, key: string) {
  const match = /^\[([A-Za-z_][A-Za-z0-9_.]*)\]$/.exec(key);
  if (match === null) return undefined;
  const extension = schema.extensions.get(match[1]!);
  return extension?.extendee === extendee ? extension : undefined;
}

function fieldValueToJson(
  schema: SchemaDescriptor,
  field: FieldDescriptor,
  value: unknown,
  options: JsonOptions,
  depth: number,
  recursionLimit: number,
): JsonValue {
  if (typeof field.type !== "string") {
    if ("enum" in field.type) return enumToJson(schema, field.type.enum, value, options);
    const descriptor = resolveMessageDescriptor(schema, field.type.message);
    return messageToJson(schema, descriptor, value as Record<string, unknown>, options, depth, recursionLimit);
  }
  return scalarToJson(field.type, value);
}

function fieldValueFromJson(
  schema: SchemaDescriptor,
  field: FieldDescriptor,
  value: unknown,
  options: JsonOptions,
  depth: number,
  recursionLimit: number,
): unknown {
  if (typeof field.type !== "string") {
    if ("enum" in field.type) return enumFromJson(schema, field.type.enum, value, options);
    const descriptor = resolveMessageDescriptor(schema, field.type.message);
    return messageFromJson(schema, descriptor, value, options, depth, recursionLimit);
  }
  return scalarFromJson(field.type, value);
}

function scalarToJson(type: ScalarType, value: unknown): JsonValue {
  if (value === null || value === undefined) return null;
  switch (type) {
    case "bytes":
      if (!(value instanceof Uint8Array)) throw new WireFormatError("Bytes values must be Uint8Array instances.");
      return encodeBase64(value);
    case "int64":
    case "uint64":
    case "sint64":
    case "fixed64":
    case "sfixed64":
      if (typeof value !== "bigint") throw new WireFormatError(`64-bit values for ${type} must be bigint.`);
      if (type.startsWith("u") || type === "fixed64") {
        if (value < 0n || value > (1n << 64n) - 1n) throw new WireFormatError(`Value is outside the ${type} range.`);
      } else if (value < -(1n << 63n) || value > (1n << 63n) - 1n) {
        throw new WireFormatError(`Value is outside the ${type} range.`);
      }
      return String(value);
    case "float":
    case "double":
      if (typeof value !== "number") throw new WireFormatError("Floating-point values must be numbers.");
      return floatToJson(type === "float" ? Math.fround(value) : value, type);
    case "bool":
      if (typeof value !== "boolean") throw new WireFormatError("Boolean values must be booleans.");
      return value;
    case "string":
      if (typeof value !== "string") throw new WireFormatError("String values must be strings.");
      return validateUnicode(value);
    default:
      if (typeof value !== "number" || !Number.isInteger(value)) throw new WireFormatError("32-bit integer values must be integers.");
      if (type.startsWith("u") || type === "fixed32") {
        if (value < 0 || value > 4_294_967_295) throw new WireFormatError(`Value is outside the ${type} range.`);
      } else if (value < -2_147_483_648 || value > 2_147_483_647) {
        throw new WireFormatError(`Value is outside the ${type} range.`);
      }
      return value;
  }
}

function floatToJson(value: number, type: "float" | "double"): number | string {
  if (!Number.isFinite(value)) return String(value);
  if (Object.is(value, -0)) hasNegativeZero = true;
  return type === "float" ? shortestFloat(value) : value;
}

function scalarFromJson(type: ScalarType, value: unknown): unknown {
  if (type === "string") {
    if (typeof value !== "string") throw new WireFormatError("Expected a JSON string.");
    return validateUnicode(value);
  }
  if (type === "bytes") {
    if (typeof value !== "string") throw new WireFormatError("Expected a base64 JSON string.");
    return decodeBase64(value);
  }
  if (type === "bool") {
    if (typeof value !== "boolean") throw new WireFormatError("Expected a JSON boolean.");
    return value;
  }
  if (type === "float" || type === "double") {
    let number: number;
    if (value instanceof JsonNumberToken) {
      number = Number(value.raw);
    } else if (typeof value === "number") {
      number = value;
    } else if (value === "NaN") return Number.NaN;
    else if (value === "Infinity") return Infinity;
    else if (value === "-Infinity") return -Infinity;
    else if (typeof value === "string" && /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)) {
      number = Number(value);
    } else throw new WireFormatError("Expected a JSON number or a floating-point special string.");
    if (!Number.isFinite(number)) throw new WireFormatError("Expected a finite JSON number, but the value is outside the finite range.");
    if (type === "double") return number;
    const rounded = Math.fround(number);
    if (!Number.isFinite(rounded)) throw new WireFormatError("Expected a finite JSON number, but the value is outside the finite range.");
    return rounded;
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && !type.endsWith("64")) return checkJsonInt32(type, value);
  const number = parseJsonInteger(value instanceof JsonNumberToken ? value.raw : value);
  if (type.endsWith("64")) {
    const result = BigInt(number);
    if (type.startsWith("u") || type === "fixed64") {
      if (result < 0n || result > (1n << 64n) - 1n) throw new WireFormatError(`Value is outside the ${type} range.`);
    } else if (result < -(1n << 63n) || result > (1n << 63n) - 1n) {
      throw new WireFormatError(`Value is outside the ${type} range.`);
    }
    return result;
  }
  return checkJsonInt32(type, Number(number));
}

function checkJsonInt32(type: ScalarType, value: number): number {
  const isUnsigned = type === "uint32" || type === "fixed32";
  if (value < (isUnsigned ? 0 : -2_147_483_648) || value > (isUnsigned ? 4_294_967_295 : 2_147_483_647)) {
    throw new WireFormatError(`Value is outside the ${type} range.`);
  }
  // JSON allows -0 for an integer.
  return value === 0 ? 0 : value;
}

function checkedEnumNumber(enumeration: EnumDescriptor, value: number): number {
  if (value < -2_147_483_648 || value > 2_147_483_647) {
    throw new WireFormatError(`Enum value is outside the int32 range for ${enumeration.fullName}.`);
  }
  if (!enumeration.open && !enumeration.namesByNumber.has(value)) {
    throw new WireFormatError(`Unknown enum value ${value} for closed enum ${enumeration.fullName}.`);
  }
  return value === 0 ? 0 : value;
}

function enumToJson(schema: SchemaDescriptor, enumName: string, value: unknown, options: JsonOptions): JsonValue {
  if (typeof value !== "number" || !Number.isInteger(value)) throw new WireFormatError(`Enum ${enumName} values must be integers.`);
  if (enumName === "google.protobuf.NullValue" && value === 0) return null;
  const enumeration = requireEnum(schema, enumName);
  const numeric = checkedEnumNumber(enumeration, value);
  if (options.enumsAsNumbers) return numeric;
  return enumeration.jsonNameByNumber.get(numeric) ?? enumeration.namesByNumber.get(numeric)?.[0] ?? numeric;
}

function enumFromJson(
  schema: SchemaDescriptor,
  enumName: string,
  value: unknown,
  options: UnorderedJsonOptions,
): number | typeof ignoredEnumValue {
  if (enumName === "google.protobuf.NullValue" && value === null) return 0;
  const enumeration = requireEnum(schema, enumName);
  if (typeof value === "string") {
    const named = enumeration.values.get(value) ?? enumeration.numberByJsonName.get(value);
    if (named !== undefined) return named;
    if (/^[+-]?\d+$/.test(value)) return checkedEnumNumber(enumeration, Number(value));
    if (options.ignoreUnknownFields) {
      // JSON.parse may have replaced an earlier recognized value with this ignored name.
      if (options.isUnordered) throw new KeyOrderNeeded();
      return ignoredEnumValue;
    }
    throw new WireFormatError(`Unknown enum value ${JSON.stringify(value)} for ${enumName}.`);
  }
  if (value instanceof JsonNumberToken) value = parseJsonInteger(value.raw);
  if (typeof value === "bigint") return checkedEnumNumber(enumeration, Number(value));
  if (typeof value !== "number" || !Number.isInteger(value)) throw new WireFormatError(`Expected a name or integer for enum ${enumName}.`);
  return checkedEnumNumber(enumeration, value);
}

function anyToJson(
  schema: SchemaDescriptor,
  value: Record<string, unknown>,
  options: JsonOptions,
  depth: number,
  recursionLimit: number,
): JsonValue {
  const typeUrl = value.typeUrl;
  const bytes = value.value ?? new Uint8Array();
  if ((typeUrl === "" || typeUrl === undefined) && bytes instanceof Uint8Array && bytes.length === 0) return {};
  if (typeof typeUrl !== "string" || typeUrl.length === 0 || !(bytes instanceof Uint8Array)) {
    throw new WireFormatError("google.protobuf.Any requires a typeUrl and Uint8Array value.");
  }
  const typeName = typeUrl.slice(typeUrl.lastIndexOf("/") + 1);
  const descriptor = resolveMessageDescriptor(schema, typeName);
  const unpacked = decodeMessage(schema, descriptor, bytes);
  const inner = messageToJson(schema, descriptor, unpacked, options, depth + 1, recursionLimit);
  const result: { [key: string]: JsonValue } = {};
  setJson(result, "@type", typeUrl);
  if (specialMessageNames.has(typeName)) setJson(result, "value", inner);
  else if (isJsonObject(inner)) {
    for (const [key, item] of Object.entries(inner)) setJson(result, key, item);
  }
  return result;
}

// The envelope fields bypass the normal message field checks.
function anyField(json: Record<string, unknown>, key: "@type" | "value", options: JsonOptions): unknown {
  const entries = options.rejectDuplicateFields && orderedEntries(json);
  if (entries) {
    let seen = false;
    for (const [name] of entries) {
      if (name !== key) continue;
      if (seen) throw new WireFormatError(`Duplicate JSON field ${key} in google.protobuf.Any.`);
      seen = true;
    }
  }
  return json[key];
}

function anyFromJson(
  schema: SchemaDescriptor,
  descriptor: MessageDescriptor,
  json: unknown,
  options: JsonOptions,
  depth: number,
  recursionLimit: number,
): MessageValue {
  if (!isJsonObject(json)) throw new WireFormatError("google.protobuf.Any must be represented by a JSON object.");
  if (Object.keys(json).length === 0) return createMessage(schema, descriptor);
  const typeUrl = anyField(json, "@type", options);
  if (typeof typeUrl !== "string" || typeUrl.length === 0) throw new WireFormatError("google.protobuf.Any requires a string @type field.");
  const typeName = typeUrl.slice(typeUrl.lastIndexOf("/") + 1);
  const valueDescriptor = resolveMessageDescriptor(schema, typeName);
  let innerJson: unknown;
  if (specialMessageNames.has(typeName)) {
    if (!("value" in json)) throw new WireFormatError(`Any containing ${typeName} requires a value field.`);
    innerJson = anyField(json, "value", options);
    if (Object.keys(json).some((key) => key !== "@type" && key !== "value")) {
      throw new WireFormatError(`Any containing ${typeName} accepts only @type and value.`);
    }
  } else {
    const content: { [key: string]: unknown } = Object.create(null) as { [key: string]: unknown };
    const innerEntries = jsonObjectEntries(json).filter(([key]) => key !== "@type");
    for (const [key, item] of innerEntries) setOwn(content, key, item);
    if (orderedEntries(json) !== undefined) setJsonObjectEntries(content, innerEntries);
    innerJson = content;
  }
  const inner = messageFromJson(schema, valueDescriptor, innerJson, options, depth + 1, recursionLimit);
  return createMessage(schema, descriptor, { typeUrl, value: encodeMessage(schema, valueDescriptor, inner) });
}

function structToJson(schema: SchemaDescriptor, value: Record<string, unknown>, options: JsonOptions, depth: number, recursionLimit: number): JsonValue {
  const fields = value.fields as Record<string, unknown> | undefined;
  const output: { [key: string]: JsonValue } = {};
  for (const [key, item] of Object.entries(fields ?? {})) setJson(output, validateUnicode(key), valueToJson(schema, item as Record<string, unknown>, options, depth + 1, recursionLimit));
  return output;
}

function structFromJson(
  schema: SchemaDescriptor,
  descriptor: MessageDescriptor,
  json: unknown,
  options: JsonOptions,
  depth: number,
  recursionLimit: number,
): MessageValue {
  if (!isJsonObject(json)) throw new WireFormatError("google.protobuf.Struct must be represented by a JSON object.");
  const fields: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const valueDescriptor = resolveMessageDescriptor(schema, "google.protobuf.Value");
  for (const [key, item] of jsonObjectEntries(json)) {
    if (options.rejectDuplicateFields && Object.hasOwn(fields, key)) {
      throw new WireFormatError(`Duplicate JSON field ${JSON.stringify(key)} in google.protobuf.Struct.`);
    }
    setOwn(fields, validateUnicode(key), valueFromJson(schema, valueDescriptor, item, options, depth + 1, recursionLimit));
  }
  return createMessage(schema, descriptor, { fields });
}

function listValueToJson(schema: SchemaDescriptor, value: Record<string, unknown>, options: JsonOptions, depth: number, recursionLimit: number): JsonValue {
  return ((value.values as unknown[] | undefined) ?? []).map((item) => valueToJson(schema, item as Record<string, unknown>, options, depth + 1, recursionLimit));
}

function listValueFromJson(
  schema: SchemaDescriptor,
  descriptor: MessageDescriptor,
  json: unknown,
  options: JsonOptions,
  depth: number,
  recursionLimit: number,
): MessageValue {
  if (!Array.isArray(json)) throw new WireFormatError("google.protobuf.ListValue must be represented by a JSON array.");
  const valueDescriptor = resolveMessageDescriptor(schema, "google.protobuf.Value");
  return createMessage(schema, descriptor, {
    values: json.map((item) => valueFromJson(schema, valueDescriptor, item, options, depth + 1, recursionLimit)),
  });
}

function valueToJson(schema: SchemaDescriptor, value: Record<string, unknown>, options: JsonOptions, depth: number, recursionLimit: number): JsonValue {
  if (depth > recursionLimit) throw new WireFormatError(`JSON recursion exceeds ${recursionLimit}.`);
  const descriptor = schema.messages.get("google.protobuf.Value");
  if (descriptor === undefined) throw new WireFormatError("google.protobuf.Value is not registered.");
  const oneof = value.kind as { case?: string; value?: unknown } | undefined;
  switch (oneof?.case) {
    case "nullValue": return null;
    case "numberValue":
      if (typeof oneof.value !== "number" || !Number.isFinite(oneof.value)) {
        throw new WireFormatError("google.protobuf.Value cannot represent non-finite JSON numbers.");
      }
      if (Object.is(oneof.value, -0)) hasNegativeZero = true;
      return oneof.value;
    case "stringValue": return scalarToJson("string", oneof.value);
    case "boolValue": return scalarToJson("bool", oneof.value);
    case "structValue": return structToJson(schema, oneof.value as Record<string, unknown>, options, depth + 1, recursionLimit);
    case "listValue": return listValueToJson(schema, oneof.value as Record<string, unknown>, options, depth + 1, recursionLimit);
    default: return null;
  }
}

function valueFromJson(
  schema: SchemaDescriptor,
  descriptor: MessageDescriptor,
  json: unknown,
  options: JsonOptions,
  depth: number,
  recursionLimit: number,
): MessageValue {
  if (depth > recursionLimit) throw new WireFormatError(`JSON recursion exceeds ${recursionLimit}.`);
  if (json === null) return createMessage(schema, descriptor, { kind: { case: "nullValue", value: 0 } });
  if (typeof json === "boolean") return createMessage(schema, descriptor, { kind: { case: "boolValue", value: json } });
  if (typeof json === "number") {
    if (!Number.isFinite(json)) throw new WireFormatError("google.protobuf.Value cannot represent non-finite JSON numbers.");
    return createMessage(schema, descriptor, { kind: { case: "numberValue", value: json } });
  }
  if (json instanceof JsonNumberToken) {
    const number = Number(json.raw);
    if (!Number.isFinite(number)) throw new WireFormatError("google.protobuf.Value cannot represent non-finite JSON numbers.");
    return createMessage(schema, descriptor, { kind: { case: "numberValue", value: number } });
  }
  if (typeof json === "bigint") throw new WireFormatError("google.protobuf.Value numbers must be JSON numbers.");
  if (typeof json === "string") return createMessage(schema, descriptor, { kind: { case: "stringValue", value: validateUnicode(json) } });
  if (Array.isArray(json)) {
    return createMessage(schema, descriptor, {
      kind: { case: "listValue", value: listValueFromJson(schema, resolveMessageDescriptor(schema, "google.protobuf.ListValue"), json, options, depth + 1, recursionLimit) },
    });
  }
  if (isJsonObject(json)) {
    return createMessage(schema, descriptor, {
      kind: { case: "structValue", value: structFromJson(schema, resolveMessageDescriptor(schema, "google.protobuf.Struct"), json, options, depth + 1, recursionLimit) },
    });
  }
  throw new WireFormatError("google.protobuf.Value cannot represent this JSON value.");
}

function timestampToJson(value: Record<string, unknown>): string {
  const seconds = asBigInt(value.seconds ?? 0n, "Timestamp seconds");
  const nanos = asNumber(value.nanos ?? 0, "Timestamp nanos");
  if (seconds < -62_135_596_800n || seconds > 253_402_300_799n || !Number.isInteger(nanos) || nanos < 0 || nanos > 999_999_999) {
    throw new WireFormatError("Timestamp fields are outside their valid range.");
  }
  const milliseconds = Number(seconds * 1000n + BigInt(Math.floor(nanos / 1_000_000)));
  const date = new Date(milliseconds);
  if (Number.isNaN(date.getTime())) throw new WireFormatError("Timestamp is outside the JavaScript Date range.");
  const base = date.toISOString().slice(0, 19);
  if (nanos === 0) return `${base}Z`;
  const digits = String(nanos).padStart(9, "0");
  const fractionLength = nanos % 1_000_000 === 0 ? 3 : nanos % 1_000 === 0 ? 6 : 9;
  return `${base}.${digits.slice(0, fractionLength)}Z`;
}

function timestampFromJson(schema: SchemaDescriptor, descriptor: MessageDescriptor, json: unknown): MessageValue {
  if (typeof json !== "string") throw new WireFormatError("google.protobuf.Timestamp must be represented by an RFC 3339 string.");
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/.exec(json);
  if (match === null) throw new WireFormatError("Invalid RFC 3339 Timestamp string.");
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ?? "";
  if (year < 1 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59 || fraction.length > 9) {
    throw new WireFormatError("Timestamp components are outside their valid range.");
  }
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new WireFormatError("Timestamp contains an invalid calendar date.");
  }
  const timezone = match[8]!;
  let offsetSeconds = 0;
  if (timezone !== "Z") {
    const offsetHours = Number(timezone.slice(1, 3));
    const offsetMinutes = Number(timezone.slice(4, 6));
    if (offsetHours > 23 || offsetMinutes > 59) throw new WireFormatError("Timestamp timezone offset is invalid.");
    offsetSeconds = (offsetHours * 60 + offsetMinutes) * 60 * (timezone[0] === "+" ? 1 : -1);
  }
  const seconds = BigInt(Math.floor(date.getTime() / 1000) - offsetSeconds);
  const nanos = Number((fraction + "000000000").slice(0, 9));
  if (seconds < -62_135_596_800n || seconds > 253_402_300_799n) {
    throw new WireFormatError("Timestamp is outside its valid range.");
  }
  return createMessage(schema, descriptor, { seconds, nanos });
}

function durationToJson(value: Record<string, unknown>): string {
  const seconds = asBigInt(value.seconds ?? 0n, "Duration seconds");
  const nanos = asNumber(value.nanos ?? 0, "Duration nanos");
  if (seconds < -315_576_000_000n || seconds > 315_576_000_000n || !Number.isInteger(nanos) || Math.abs(nanos) > 999_999_999) {
    throw new WireFormatError("Duration fields are outside their valid range.");
  }
  if (seconds < 0n && nanos > 0 || seconds > 0n && nanos < 0) throw new WireFormatError("Duration seconds and nanos must share the same sign.");
  const totalNanos = seconds * 1_000_000_000n + BigInt(nanos);
  const negative = totalNanos < 0n;
  const absolute = negative ? -totalNanos : totalNanos;
  const whole = absolute / 1_000_000_000n;
  const fraction = absolute % 1_000_000_000n;
  if (fraction === 0n) return `${negative ? "-" : ""}${whole}s`;
  const digits = String(fraction).padStart(9, "0");
  const length = fraction % 1_000_000n === 0n ? 3 : fraction % 1_000n === 0n ? 6 : 9;
  return `${negative ? "-" : ""}${whole}.${digits.slice(0, length)}s`;
}

function durationFromJson(schema: SchemaDescriptor, descriptor: MessageDescriptor, json: unknown): MessageValue {
  if (typeof json !== "string") throw new WireFormatError("google.protobuf.Duration must be represented by a string.");
  const match = /^(-?)(\d+)(?:\.(\d+))?s$/.exec(json);
  if (match === null || (match[3]?.length ?? 0) > 9) throw new WireFormatError("Invalid ProtoJSON Duration string.");
  const sign = match[1] === "-" ? -1n : 1n;
  let seconds = BigInt(match[2]!);
  let nanos = BigInt((match[3] ?? "").padEnd(9, "0") || "0");
  if (seconds > 315_576_000_000n) throw new WireFormatError("Duration is outside its valid range.");
  seconds *= sign;
  nanos *= sign;
  return createMessage(schema, descriptor, { seconds, nanos: Number(nanos) });
}

function fieldMaskToJson(value: Record<string, unknown>): string {
  const paths = (value.paths as string[] | undefined) ?? [];
  return paths.map((path) => {
    if (!/^(?:[a-z0-9.]|_[a-z])*$/.test(path)) throw new WireFormatError("FieldMask path cannot be represented in ProtoJSON.");
    return snakeToCamel(path);
  }).join(",");
}

function fieldMaskFromJson(schema: SchemaDescriptor, descriptor: MessageDescriptor, json: unknown): MessageValue {
  if (typeof json !== "string") throw new WireFormatError("google.protobuf.FieldMask must be represented by a string.");
  if (!/^[A-Za-z0-9.,]*$/.test(json)) throw new WireFormatError("Invalid ProtoJSON FieldMask character.");
  const paths = json === "" ? [] : json.split(",").map((path) => path.split(".").map(camelToSnake).join("."));
  return createMessage(schema, descriptor, { paths });
}

function isDefaultValue(schema: SchemaDescriptor, field: FieldDescriptor, value: unknown): boolean {
  if (field.mapKeyType !== undefined) return Object.keys(value as object).length === 0;
  if (field.label === "repeated") return (value as unknown[]).length === 0;
  if (field.defaultValue !== undefined) {
    if (typeof field.defaultValue === "object" && field.defaultValue !== null && "identifier" in field.defaultValue) {
      if (typeof field.type !== "string" && "enum" in field.type) {
        const enumDefault = schema.enums.get(field.type.enum)?.values.get(field.defaultValue.identifier);
        return enumDefault !== undefined && value === enumDefault;
      }
      return false;
    }
    if (field.type === "bytes" && value instanceof Uint8Array) {
      const defaultBytes = field.defaultValue instanceof Uint8Array
        ? field.defaultValue
        : typeof field.defaultValue === "string"
          ? new TextEncoder().encode(field.defaultValue)
          : undefined;
      if (defaultBytes !== undefined) {
        return value.length === defaultBytes.length && value.every((byte, index) => byte === defaultBytes[index]);
      }
    }
    return value === field.defaultValue;
  }
  if (typeof field.type !== "string") {
    if ("message" in field.type) return false;
    const enumeration = schema.enums.get(field.type.enum);
    const defaultValue = enumeration?.values.values().next().value ?? 0;
    return value === defaultValue;
  }
  switch (field.type) {
    case "string": return value === "";
    case "bytes": return value instanceof Uint8Array && value.length === 0;
    case "bool": return value === false;
    case "int64":
    case "uint64":
    case "sint64":
    case "fixed64":
    case "sfixed64": return value === 0n;
    case "float":
    case "double": return Object.is(value, 0);
    default: return value === 0;
  }
}

function requireEnum(schema: SchemaDescriptor, name: string): EnumDescriptor {
  const enumeration = schema.enums.get(name);
  if (enumeration === undefined) throw new WireFormatError(`Enum ${name} is not registered.`);
  return enumeration;
}

function isNullValueEnum(type: FieldType): boolean {
  return typeof type !== "string" && "enum" in type && type.enum === "google.protobuf.NullValue";
}

function isNullJsonValueField(type: FieldType): boolean {
  return isNullValueEnum(type) || typeof type !== "string" && "message" in type && type.message === "google.protobuf.Value";
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof JsonNumberToken);
}

function jsonObjectEntries(value: Record<string, unknown>): readonly (readonly [string, unknown])[] {
  return orderedEntries(value) ?? Object.entries(value);
}

/** The entries in the order of the text, if the exact parser found that an object cannot keep it. */
function orderedEntries(value: Record<string, unknown>): readonly (readonly [string, unknown])[] | undefined {
  return (value as Record<PropertyKey, unknown>)[jsonObjectEntriesSymbol] as readonly (readonly [string, unknown])[] | undefined;
}

function setJsonObjectEntries(target: Record<string, unknown>, entries: readonly (readonly [string, unknown])[]): void {
  Object.defineProperty(target, jsonObjectEntriesSymbol, { value: entries, configurable: true });
}

function resetJsonField(output: MessageValue, defaults: MessageValue, field: FieldDescriptor): void {
  if (field.oneof !== undefined) {
    const property = field.oneofPropertyName ?? toPropertyName(field.oneof);
    const activeCase = output[property] as { case?: string } | undefined;
    if (activeCase?.case === field.propertyName) delete output[property];
  } else if (field.presence === "implicit") {
    setOwn(output, field.propertyName, defaults[field.propertyName]);
  } else {
    delete output[field.propertyName];
  }
}

/** Sets a member of a plain JSON object. Assigning to `__proto__` would replace its prototype. */
function setJson(target: { [key: string]: JsonValue }, name: string, value: JsonValue): void {
  if (name === "__proto__") Object.defineProperty(target, name, { value, configurable: true, enumerable: true, writable: true });
  else target[name] = value;
}

/** Sets a member of a message or a map, which have a null prototype. */
function setOwn(target: Record<string, unknown>, name: string, value: unknown): void {
  target[name] = value;
}

function toPropertyName(name: string): string {
  return name.replace(/_([a-zA-Z0-9])/g, (_, letter: string) => letter.toUpperCase());
}

function snakeToCamel(name: string): string {
  return name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

function camelToSnake(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

function compareMapKey(type: NonNullable<FieldDescriptor["mapKeyType"]>, left: string, right: string): number {
  if (left === right) return 0;
  if (type === "bool") return left === "false" ? -1 : 1;
  if (type !== "string") {
    const a = BigInt(left);
    const b = BigInt(right);
    return a < b ? -1 : a > b ? 1 : 0;
  }
  return left < right ? -1 : 1;
}

function parseMapKey(type: NonNullable<FieldDescriptor["mapKeyType"]>, value: string): string {
  if (type === "string") return validateUnicode(value);
  if (type === "bool") {
    if (value !== "true" && value !== "false") throw new WireFormatError(`Invalid bool map key ${JSON.stringify(value)}.`);
    return value;
  }
  if (!/^-?\d+$/.test(value)) throw new WireFormatError(`Invalid integer map key ${JSON.stringify(value)}.`);
  const integer = BigInt(value);
  const unsigned = type.startsWith("u") || type === "fixed32" || type === "fixed64";
  const bits = type.endsWith("64") ? 64n : 32n;
  const minimum = unsigned ? 0n : -(1n << (bits - 1n));
  const maximum = unsigned ? (1n << bits) - 1n : (1n << (bits - 1n)) - 1n;
  if (integer < minimum || integer > maximum) throw new WireFormatError(`Map key is outside the ${type} range.`);
  return integer.toString();
}

function parseJsonInteger(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value)) throw new WireFormatError("Expected an integer JSON value.");
    return BigInt(value);
  }
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  if (typeof value !== "string" || value.length === 0) throw new WireFormatError("Expected a quoted or unquoted JSON integer.");
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(value);
  if (match === null) throw new WireFormatError("Invalid integer JSON value.");
  const sign = match[1] === "-" ? -1n : 1n;
  const fraction = match[3] ?? "";
  const exponent = Number(match[4] ?? 0) - fraction.length;
  let integer = BigInt(`${match[2]}${fraction}`);
  if (exponent >= 0) {
    if (exponent > 1000) throw new WireFormatError("Integer JSON exponent is too large.");
    integer *= 10n ** BigInt(exponent);
  } else {
    const places = -exponent;
    if (places > 1000) throw new WireFormatError("Integer JSON exponent is too small.");
    const divisor = 10n ** BigInt(places);
    if (integer % divisor !== 0n) throw new WireFormatError("Integer JSON values cannot have a nonzero fractional portion.");
    integer /= divisor;
  }
  return sign * integer;
}


function asBigInt(value: unknown, name: string): bigint {
  if (typeof value !== "bigint") throw new WireFormatError(`${name} must be a bigint.`);
  return value;
}

function asNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value)) throw new WireFormatError(`${name} must be an integer.`);
  return value;
}

const base64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const base64Pairs = [...base64Alphabet].flatMap((first) => [...base64Alphabet].map((second) => first + second));
const base64Digits = new Int8Array(0x80).fill(-1);
for (const [digit, character] of [...base64Alphabet].entries()) base64Digits[character.charCodeAt(0)] = digit;
base64Digits[0x2d] = 62;
base64Digits[0x5f] = 63;

function encodeBase64(bytes: Uint8Array): string {
  let output = "";
  const end = bytes.length - bytes.length % 3;
  for (let index = 0; index < end; index += 3) {
    const group = (bytes[index]! << 16) | (bytes[index + 1]! << 8) | bytes[index + 2]!;
    output += base64Pairs[group >> 12]! + base64Pairs[group & 0xfff]!;
  }
  if (end === bytes.length) return output;
  const group = (bytes[end]! << 16) | ((bytes[end + 1] ?? 0) << 8);
  return output + base64Pairs[group >> 12]! + (end + 1 === bytes.length ? "==" : `${base64Alphabet[(group >> 6) & 63]!}=`);
}

function decodeBase64(value: string): Uint8Array {
  let length = value.length;
  if (value.endsWith("=")) {
    if (length % 4 !== 0) throw new WireFormatError("Invalid base64 padding.");
    length -= value.endsWith("==") ? 2 : 1;
  }
  if (length % 4 === 1) throw new WireFormatError("Invalid base64 value.");
  const output = new Uint8Array(Math.floor(length * 3 / 4));
  let variants = 0;
  let group = 0;
  let offset = 0;
  for (let index = 0; index < length; index++) {
    const code = value.charCodeAt(index);
    const digit = code < 0x80 ? base64Digits[code]! : -1;
    if (digit < 0) throw new WireFormatError("Invalid base64 value.");
    if (digit >= 62) variants |= code === 0x2b || code === 0x2f ? 1 : 2;
    group = (group << 6) | digit;
    if (index % 4 === 0) continue;
    output[offset++] = group >> (6 - index % 4 * 2);
  }
  if (variants === 3) throw new WireFormatError("Invalid base64 value.");
  return output;
}

function validateUnicode(value: string): string {
  assertWellFormed(value);
  return value;
}

function checkedJsonRecursionLimit(limit: number | undefined): number {
  if (limit === undefined) return 100;
  if (!Number.isSafeInteger(limit)) throw new WireFormatError("JSON recursion limit must be a safe integer.");
  return Math.min(limit, MAX_MESSAGE_RECURSION);
}

/**
 * What JSON.parse loses: digits of numbers that round to an integer, and
 * whether a surrogate is unpaired. A number that rounds to an integer has 16
 * digits or more, and its fraction starts with zeros or nines. With a
 * positive exponent, 10 digits are enough to lose some.
 */
const needsExactParser = new RegExp([
  /(?:^|[\s:,[])-?(?:\d{16}|\d{10,}\.[09]|\d+\.(?:0{6}|9{6})|\d[\d.]{8,}[eE]|[\d.]+[eE]-\d{3})/,
  /\\u[dD][89a-fA-F]|[\ud800-\udfff]/,
].map((pattern) => pattern.source).join("|"), "u");

/**
 * Whether a key contains an escape. JSON.parse of Node.js 24 and 26 can read
 * such a key wrongly: once it has parsed `{"a\\":1}`, it returns the key of
 * `{"a\n":1}` as `a\`.
 */
function hasEscapedKey(source: string): boolean {
  if (!source.includes("\\")) return false;
  for (let start = source.indexOf('"'); start !== -1;) {
    let end = start + 1;
    let isEscaped = false;
    for (let code = source.charCodeAt(end); code !== 0x22; code = source.charCodeAt(end)) {
      if (end >= source.length) return false;
      if (code === 0x5c) isEscaped = true;
      end += code === 0x5c ? 2 : 1;
    }
    end++;
    if (isEscaped) {
      while (/\s/.test(source.charAt(end))) end++;
      if (source[end] === ":") return true;
    }
    start = source.indexOf('"', end);
  }
  return false;
}

function parseLosslessJson(source: string, recursionLimit: number): unknown {
  let offset = 0;
  const number = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  const whitespace = (): void => {
    for (;;) {
      const code = source.charCodeAt(offset);
      if (code !== 0x20 && code !== 0x0a && code !== 0x0d && code !== 0x09) return;
      offset++;
    }
  };
  const string = (): string => {
    const start = offset;
    if (source[offset] !== '"') throw new WireFormatError("Invalid ProtoJSON: expected a string.");
    offset++;
    while (offset < source.length) {
      const character = source[offset++]!;
      if (character === '"') {
        let result: string;
        try {
          result = JSON.parse(source.slice(start, offset)) as string;
        } catch (error) {
          throw new WireFormatError(`Invalid ProtoJSON string: ${error instanceof Error ? error.message : String(error)}`);
        }
        return validateUnicode(result);
      }
      if (character === "\\") offset++;
      else if (character.charCodeAt(0) < 0x20) throw new WireFormatError("Invalid ProtoJSON: unescaped control character.");
    }
    throw new WireFormatError("Invalid ProtoJSON: unterminated string.");
  };
  const parseValue = (depth: number): unknown => {
    // A repeated or map field adds a JSON container around each message.
    if (depth > Math.max(0, recursionLimit) * 2 + 2) throw new WireFormatError(`JSON recursion exceeds ${recursionLimit}.`);
    whitespace();
    const character = source[offset];
    if (character === '"') return string();
    if (character === "{") {
      offset++;
      whitespace();
      const result = Object.create(null) as Record<string, unknown>;
      const entries: [string, unknown][] = [];
      let needsOrder = false;
      if (source[offset] === "}") {
        offset++;
        return result;
      }
      while (true) {
        whitespace();
        const key = string();
        whitespace();
        if (source[offset++] !== ":") throw new WireFormatError("Invalid ProtoJSON: expected a colon.");
        const value = parseValue(depth + 1);
        // An object also moves keys such as "1" to the front.
        needsOrder ||= key in result || /^\d/.test(key);
        setOwn(result, key, value);
        entries.push([key, value]);
        whitespace();
        const separator = source[offset++];
        if (separator === "}") {
          if (needsOrder) setJsonObjectEntries(result, entries);
          return result;
        }
        if (separator !== ",") throw new WireFormatError("Invalid ProtoJSON: expected a comma or closing brace.");
      }
    }
    if (character === "[") {
      offset++;
      whitespace();
      const result: unknown[] = [];
      if (source[offset] === "]") { offset++; return result; }
      while (true) {
        result.push(parseValue(depth + 1));
        whitespace();
        const separator = source[offset++];
        if (separator === "]") return result;
        if (separator !== ",") throw new WireFormatError("Invalid ProtoJSON: expected a comma or closing bracket.");
      }
    }
    if (source.startsWith("true", offset)) { offset += 4; return true; }
    if (source.startsWith("false", offset)) { offset += 5; return false; }
    if (source.startsWith("null", offset)) { offset += 4; return null; }
    number.lastIndex = offset;
    const match = number.exec(source);
    if (match !== null) {
      const raw = match[0];
      offset += raw.length;
      return new JsonNumberToken(raw);
    }
    throw new WireFormatError("Invalid ProtoJSON value.");
  };
  const result = parseValue(0);
  whitespace();
  if (offset !== source.length) throw new WireFormatError("Invalid ProtoJSON: trailing content.");
  return result;
}
