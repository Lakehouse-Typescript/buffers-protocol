import type {
  ExtensionDeclaration,
  ExtensionRange,
  NumberRange,
  ProtoConstant,
  ProtoEnum,
  ProtoEnumValue,
  ProtoField,
  ProtoFile,
  ProtoImport,
  ProtoMessage,
  ProtoMethod,
  ProtoOneof,
  ProtoOption,
  ProtoService,
  SourceSpan,
} from "../schema.js";
import {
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
  DEFAULT_RECURSION_LIMIT,
  type WireField,
} from "./wire.js";

export interface DescriptorProtoInput {
  readonly name: string;
  readonly bytes: Uint8Array;
}

const scalarNames = new Map<number, string>([
  [1, "double"], [2, "float"], [3, "int64"], [4, "uint64"], [5, "int32"],
  [6, "fixed64"], [7, "fixed32"], [8, "bool"], [9, "string"], [12, "bytes"],
  [13, "uint32"], [15, "sfixed32"], [16, "sfixed64"], [17, "sint32"], [18, "sint64"],
]);

const featureValues = new Map<number, ReadonlyMap<number, string>>([
  [1, new Map([[1, "EXPLICIT"], [2, "IMPLICIT"], [3, "LEGACY_REQUIRED"]])],
  [2, new Map([[1, "OPEN"], [2, "CLOSED"]])],
  [3, new Map([[1, "PACKED"], [2, "EXPANDED"]])],
  [4, new Map([[2, "VERIFY"], [3, "NONE"]])],
  [5, new Map([[1, "LENGTH_PREFIXED"], [2, "DELIMITED"]])],
  [6, new Map([[1, "ALLOW"], [2, "LEGACY_BEST_EFFORT"]])],
  [7, new Map([[1, "STYLE2024"], [2, "STYLE_LEGACY"], [3, "STYLE2026"]])],
  [8, new Map([[1, "EXPORT_ALL"], [2, "EXPORT_TOP_LEVEL"], [3, "LOCAL_ALL"], [4, "STRICT"]])],
  [9, new Map([[1, "LEGACY_NO_EXPLICIT_LIMITS"], [2, "PROTO_LIMITS2026"]])],
]);

const featureNames = new Map<number, string>([
  [1, "field_presence"], [2, "enum_type"], [3, "repeated_field_encoding"],
  [4, "utf8_validation"], [5, "message_encoding"], [6, "json_format"],
  [7, "enforce_naming_style"], [8, "default_symbol_visibility"], [9, "enforce_proto_limits"],
]);

interface SourceInfoLocation {
  readonly span: readonly number[];
  readonly leadingComments?: string;
  readonly trailingComments?: string;
  readonly leadingDetachedComments: readonly string[];
}

type SourceInfoIndex = ReadonlyMap<string, SourceInfoLocation>;

export function fileDescriptorToProto(input: DescriptorProtoInput): ProtoFile {
  const root = parseWireFields(input.bytes);
  const name = getString(root, 1) ?? input.name;
  const sourceInfo = parseSourceInfo(getBytes(root, 9));
  const packageName = getString(root, 2);
  const syntaxValue = getString(root, 12) ?? "proto2";
  const editionValue = getInt32(root, 14);
  const edition = editionValue === undefined ? undefined : editionNumber(editionValue);
  const syntax: ProtoFile["syntax"] = edition !== undefined ? "editions" : syntaxValue === "proto3" ? "proto3" : "proto2";
  if (syntaxValue !== "proto2" && syntaxValue !== "proto3" && syntaxValue !== "editions") {
    throw new PluginWireError(`Unsupported syntax ${JSON.stringify(syntaxValue)} in ${name}.`);
  }

  const imports: ProtoImport[] = [];
  const dependencies = getRepeatedStrings(root, 3);
  const publicIndexes = new Set(getRepeatedInt32(root, 10));
  const weakIndexes = new Set(getRepeatedInt32(root, 11));
  for (let index = 0; index < dependencies.length; index++) {
    imports.push({
      path: dependencies[index]!,
      modifier: publicIndexes.has(index) ? "public" : weakIndexes.has(index) ? "weak" : "normal",
      span: sourceSpan(name, sourceInfo, [3, index]),
    });
  }
  const optionDependencies = getRepeatedStrings(root, 15);
  for (let index = 0; index < optionDependencies.length; index++) {
    imports.push({ path: optionDependencies[index]!, modifier: "option", span: sourceSpan(name, sourceInfo, [15, index]) });
  }

  const rawMessages = getRepeatedBytes(root, 4).map((bytes, index) => readMessageDescriptor(bytes, packageName ?? "", name, sourceInfo, [4, index]));
  const mapEntries = new Map<string, RawMessage>();
  for (const message of rawMessages) collectRawMapEntries(message, mapEntries);
  const declarations: ProtoFile["declarations"][number][] = [];
  const fileOptions = decodeOptions(getBytes(root, 8), "file", name, sourceInfo, [8]);
  for (const message of rawMessages) declarations.push(toProtoMessage(message, syntax, name, mapEntries, sourceInfo));
  const topEnums = getRepeatedBytes(root, 5);
  for (let index = 0; index < topEnums.length; index++) {
    declarations.push(parseEnumDescriptor(topEnums[index]!, name, sourceInfo, [5, index]));
  }
  const topServices = getRepeatedBytes(root, 6);
  for (let index = 0; index < topServices.length; index++) {
    declarations.push(parseService(topServices[index]!, name, sourceInfo, [6, index]));
  }
  const topExtensions = getRepeatedBytes(root, 7);
  for (let index = 0; index < topExtensions.length; index++) {
    const path = [7, index];
    const extension = parseField(topExtensions[index]!, syntax, name, undefined, mapEntries, sourceInfo, path);
    const extendee = readString(parseWireFields(topExtensions[index]!), 2);
    declarations.push({ kind: "extend", extendee, fields: [extension], span: sourceSpan(name, sourceInfo, path) });
  }

  return {
    sourceName: name,
    syntax,
    ...(edition === undefined ? {} : { edition }),
    ...(packageName === undefined ? {} : { packageName }),
    imports,
    options: fileOptions,
    declarations,
    span: sourceSpan(name, sourceInfo, []),
  };
}

interface RawMessage {
  readonly name: string;
  readonly fullName: string;
  readonly fields: readonly Uint8Array[];
  readonly nested: readonly RawMessage[];
  readonly enums: readonly Uint8Array[];
  readonly oneofs: readonly Uint8Array[];
  readonly extensions: readonly Uint8Array[];
  readonly extensionRanges: readonly ExtensionRange[];
  readonly reservedRanges: readonly NumberRange[];
  readonly reservedNames: readonly string[];
  readonly options: readonly ProtoOption[];
  readonly visibility?: "local" | "export";
  readonly mapEntry: boolean;
  readonly path: readonly number[];
  readonly span: SourceSpan;
}

function readMessageDescriptor(
  bytes: Uint8Array,
  parentName: string,
  source: string,
  sourceInfo: SourceInfoIndex,
  path: readonly number[],
  depth = 0,
): RawMessage {
  if (depth >= DEFAULT_RECURSION_LIMIT) {
    throw new PluginWireError(`Message descriptor nesting exceeds ${DEFAULT_RECURSION_LIMIT}.`);
  }
  const fields = parseWireFields(bytes);
  const name = readString(fields, 1);
  const fullName = parentName.length === 0 ? name : `${parentName}.${name}`;
  const optionsBytes = getBytes(fields, 7);
  const optionsFields = optionsBytes === undefined ? [] : parseWireFields(optionsBytes);
  const visibility = visibilityName(getInt32(fields, 11));
  return {
    name,
    fullName,
    fields: getRepeatedBytes(fields, 2),
    nested: getRepeatedBytes(fields, 3).map((nested, index) => readMessageDescriptor(nested, fullName, source, sourceInfo, [...path, 3, index], depth + 1)),
    enums: getRepeatedBytes(fields, 4),
    extensions: getRepeatedBytes(fields, 6),
    extensionRanges: getRepeatedBytes(fields, 5).map((range, index): ExtensionRange => {
      const rangeFields = parseWireFields(range);
      const start = getInt32(rangeFields, 1) ?? 1;
      const exclusiveEnd = getInt32(rangeFields, 2) ?? 2;
      const options = getBytes(rangeFields, 3);
      const rangePath = [...path, 5, index];
      return { start, end: exclusiveEnd - 1, span: sourceSpan(source, sourceInfo, rangePath), ...parseExtensionRangeOptions(options, source, sourceInfo, [...rangePath, 3]) };
    }),
    oneofs: getRepeatedBytes(fields, 8),
    reservedRanges: getRepeatedBytes(fields, 9).map((range, index) => {
      const rangeFields = parseWireFields(range);
      const start = getInt32(rangeFields, 1) ?? 1;
      const exclusiveEnd = getInt32(rangeFields, 2) ?? 2;
      return { start, end: exclusiveEnd - 1, span: sourceSpan(source, sourceInfo, [...path, 9, index]) };
    }),
    reservedNames: getRepeatedStrings(fields, 10),
    options: decodeOptions(optionsBytes, "message", source, sourceInfo, [...path, 7]),
    ...(visibility === undefined ? {} : { visibility }),
    mapEntry: getBoolean(optionsFields, 7) === true,
    path,
    span: sourceSpan(source, sourceInfo, path),
  };
}

function parseExtensionRangeOptions(
  bytes: Uint8Array | undefined,
  source: string,
  sourceInfo: SourceInfoIndex,
  path: readonly number[],
): Pick<ExtensionRange, "verification" | "declarations" | "options"> {
  if (bytes === undefined) return { verification: "unverified", declarations: [], options: [] };
  const fields = parseWireFields(bytes);
  const verificationCode = getInt32(fields, 3) ?? 1;
  const verification = verificationCode === 0 ? "declaration" : verificationCode === 1 ? "unverified" : undefined;
  if (verification === undefined) throw new PluginWireError(`Extension range has unsupported verification value ${verificationCode}.`);
  const declarations = getRepeatedBytes(fields, 2).map((declaration, index): ExtensionDeclaration => {
    const values = parseWireFields(declaration);
    return {
      number: getInt32(values, 1) ?? 0,
      fullName: getString(values, 2) ?? "",
      type: getString(values, 3) ?? "",
      reserved: getBoolean(values, 5) ?? false,
      repeated: getBoolean(values, 6) ?? false,
      span: sourceSpan(source, sourceInfo, [...path, 2, index]),
    };
  });
  return { verification, declarations, options: decodeOptions(bytes, "extension range", source, sourceInfo, path) };
}

function collectRawMapEntries(message: RawMessage, result: Map<string, RawMessage>): void {
  if (message.mapEntry) result.set(message.fullName, message);
  for (const nested of message.nested) collectRawMapEntries(nested, result);
}

function toProtoMessage(
  message: RawMessage,
  syntax: ProtoFile["syntax"],
  source: string,
  mapEntries: ReadonlyMap<string, RawMessage>,
  sourceInfo: SourceInfoIndex,
): ProtoMessage {
  const nestedMessages = message.nested
    .filter((nested) => !nested.mapEntry)
    .map((nested) => toProtoMessage(nested, syntax, source, mapEntries, sourceInfo));
  const nestedEnums = message.enums.map((bytes, index) => parseEnumDescriptor(bytes, source, sourceInfo, [...message.path, 4, index]));
  const rawFields = message.fields.map((bytes) => parseWireFields(bytes));
  const syntheticOneofs = new Set<number>();
  rawFields.forEach((fields) => {
    if (getBoolean(fields, 17) === true) {
      const index = getInt32(fields, 9);
      if (index !== undefined) syntheticOneofs.add(index);
    }
  });
  const oneofDescriptors = message.oneofs.map((bytes) => parseWireFields(bytes));
  const realOneofNames = oneofDescriptors
    .map((fields, index) => ({ name: readString(fields, 1), index }))
    .filter((entry) => !syntheticOneofs.has(entry.index));
  const realOneofNameByIndex = new Map(realOneofNames.map((entry) => [entry.index, entry.name]));
  const nestedProtoByName = new Map(nestedMessages.map((nested) => [`${message.fullName}.${nested.name}`, nested]));
  const fields = rawFields.map((raw, index) => {
    const oneofIndex = getInt32(raw, 9);
    const oneof = oneofIndex === undefined || syntheticOneofs.has(oneofIndex) ? undefined : realOneofNameByIndex.get(oneofIndex);
    const field = parseField(raw, syntax, source, oneof, mapEntries, sourceInfo, [...message.path, 2, index]);
    const type = getInt32(raw, 5);
    if (type === 10) {
      const groupType = normalizeType(readString(raw, 6));
      const nestedGroup = nestedProtoByName.get(groupType);
      if (nestedGroup === undefined) throw new PluginWireError(`Group field ${field.name} references missing group ${groupType}.`);
      return { ...field, group: nestedGroup };
    }
    return field;
  });
  const oneofs: ProtoOneof[] = realOneofNames.map(({ name, index }) => {
    const oneofFields = fields.filter((field) => field.oneof === name);
    return {
      name,
      fields: oneofFields,
      options: decodeOptions(getBytes(oneofDescriptors[index]!, 2), "oneof", source, sourceInfo, [...message.path, 8, index, 2]),
      synthetic: false,
      span: sourceSpan(source, sourceInfo, [...message.path, 8, index]),
    };
  });
  const extendsList = message.extensions.map((bytes, index) => {
    const fields = parseWireFields(bytes);
    const path = [...message.path, 6, index];
    return {
      kind: "extend" as const,
      extendee: readString(fields, 2),
      fields: [parseField(bytes, syntax, source, undefined, mapEntries, sourceInfo, path)],
      span: sourceSpan(source, sourceInfo, path),
    };
  });
  return {
    kind: "message",
    name: message.name,
    ...(message.visibility === undefined ? {} : { visibility: message.visibility }),
    fields,
    oneofs,
    messages: nestedMessages,
    enums: nestedEnums,
    extends: extendsList,
    extensionRanges: message.extensionRanges,
    reservedRanges: message.reservedRanges,
    reservedNames: message.reservedNames,
    options: message.options,
    span: message.span,
  };
}

function parseField(
  encodedOrFields: Uint8Array | readonly WireField[],
  syntax: ProtoFile["syntax"],
  source: string,
  oneof: string | undefined,
  mapEntries: ReadonlyMap<string, RawMessage>,
  sourceInfo: SourceInfoIndex,
  path: readonly number[],
): ProtoField {
  const fields = encodedOrFields instanceof Uint8Array ? parseWireFields(encodedOrFields) : encodedOrFields;
  const name = readString(fields, 1);
  const number = getInt32(fields, 3);
  const labelCode = Number(getVarint(fields, 4) ?? 1n);
  const fieldType = Number(getVarint(fields, 5) ?? 0n);
  const typeName = getString(fields, 6);
  const defaultText = getString(fields, 7);
  const jsonName = getString(fields, 10);
  const proto3Optional = getBoolean(fields, 17) === true;
  const label: ProtoField["label"] = labelCode === 2 ? "required" : labelCode === 3 ? "repeated" : "optional";
  const labelSpecified = syntax === "proto2" || syntax === "proto3" && (labelCode === 3 || proto3Optional);
  let fieldTypeName = scalarNames.get(fieldType);
  let mapKeyType: string | undefined;
  if (fieldType === 10 || fieldType === 11 || fieldType === 14) fieldTypeName = normalizeType(typeName ?? "");
  if (fieldTypeName === undefined) throw new PluginWireError(`Field ${name} has unsupported descriptor type ${fieldType}.`);
  if (fieldType === 11 && labelCode === 3) {
    const entry = mapEntries.get(normalizeType(typeName ?? ""));
    if (entry !== undefined) {
      const key = entry.fields.map((bytes) => parseWireFields(bytes)).find((item) => getInt32(item, 3) === 1);
      const value = entry.fields.map((bytes) => parseWireFields(bytes)).find((item) => getInt32(item, 3) === 2);
      if (key === undefined || value === undefined) throw new PluginWireError(`Map entry ${entry.fullName} must contain key and value fields.`);
      mapKeyType = scalarNames.get(Number(getVarint(key, 5) ?? 0n));
      fieldTypeName = scalarNames.get(Number(getVarint(value, 5) ?? 0n)) ?? normalizeType(getString(value, 6) ?? "");
      if (mapKeyType === undefined) throw new PluginWireError(`Map entry ${entry.fullName} has an invalid key type.`);
    }
  }
  const options = decodeOptions(getBytes(fields, 8), "field", source, sourceInfo, [...path, 8]);
  if (defaultText !== undefined) options.push(option("default", parseDefault(defaultText, fieldType), source, sourceInfo, [...path, 7]));
  if (jsonName !== undefined) options.push(option("json_name", jsonName, source, sourceInfo, [...path, 10]));
  return {
    kind: "field",
    name,
    number: number ?? 0,
    type: fieldTypeName,
    label,
    labelSpecified,
    ...(mapKeyType === undefined ? {} : { mapKeyType }),
    ...(oneof === undefined ? {} : { oneof }),
    options,
    span: sourceSpan(source, sourceInfo, path),
  };
}

function parseEnumDescriptor(bytes: Uint8Array, source: string, sourceInfo: SourceInfoIndex, path: readonly number[]): ProtoEnum {
  const fields = parseWireFields(bytes);
  const name = readString(fields, 1);
  const options = decodeOptions(getBytes(fields, 3), "enum", source, sourceInfo, [...path, 3]);
  const visibility = visibilityName(getInt32(fields, 6));
  const values = getRepeatedBytes(fields, 2).map((valueBytes, index): ProtoEnumValue => {
    const valueFields = parseWireFields(valueBytes);
    const valuePath = [...path, 2, index];
    return {
      name: readString(valueFields, 1),
      number: getInt32(valueFields, 2) ?? 0,
      options: decodeOptions(getBytes(valueFields, 3), "enum value", source, sourceInfo, [...valuePath, 3]),
      span: sourceSpan(source, sourceInfo, valuePath),
    };
  });
  return {
    kind: "enum",
    name,
    ...(visibility === undefined ? {} : { visibility }),
    values,
    reservedRanges: getRepeatedBytes(fields, 4).map((rangeBytes, index) => {
      const range = parseWireFields(rangeBytes);
      return {
        start: getInt32(range, 1) ?? 0,
        end: getInt32(range, 2) ?? 0,
        span: sourceSpan(source, sourceInfo, [...path, 4, index]),
      };
    }),
    reservedNames: getRepeatedStrings(fields, 5),
    options,
    span: sourceSpan(source, sourceInfo, path),
  };
}

function parseService(bytes: Uint8Array, source: string, sourceInfo: SourceInfoIndex, path: readonly number[]): ProtoService {
  const fields = parseWireFields(bytes);
  const methods = getRepeatedBytes(fields, 2).map((methodBytes, index): ProtoMethod => {
    const method = parseWireFields(methodBytes);
    const methodPath = [...path, 2, index];
    return {
      name: readString(method, 1),
      inputType: ensureLeadingDot(readString(method, 2)),
      outputType: ensureLeadingDot(readString(method, 3)),
      clientStreaming: getBoolean(method, 5) ?? false,
      serverStreaming: getBoolean(method, 6) ?? false,
      options: decodeOptions(getBytes(method, 4), "method", source, sourceInfo, [...methodPath, 4]),
      span: sourceSpan(source, sourceInfo, methodPath),
    };
  });
  return {
    kind: "service",
    name: readString(fields, 1),
    methods,
    options: decodeOptions(getBytes(fields, 3), "service", source, sourceInfo, [...path, 3]),
    span: sourceSpan(source, sourceInfo, path),
  };
}

function decodeOptions(
  bytes: Uint8Array | undefined,
  kind: "file" | "message" | "field" | "enum" | "oneof" | "enum value" | "service" | "method" | "extension range",
  source: string,
  sourceInfo: SourceInfoIndex,
  path: readonly number[],
): ProtoOption[] {
  if (bytes === undefined) return [];
  const fields = parseWireFields(bytes);
  const options: ProtoOption[] = [];
  const addBoolean = (fieldNumber: number, name: string): void => {
    const value = getBoolean(fields, fieldNumber);
    if (value !== undefined) options.push(option(name, value, source, sourceInfo, [...path, fieldNumber]));
  };
  if (kind === "field") {
    addBoolean(2, "packed");
    const retention = getInt32(fields, 17);
    const retentionName = retention === 0 ? "RETENTION_UNKNOWN"
      : retention === 1 ? "RETENTION_RUNTIME"
        : retention === 2 ? "RETENTION_SOURCE"
          : undefined;
    if (retentionName !== undefined) {
      options.push(option("retention", { identifier: retentionName }, source, sourceInfo, [...path, 17]));
    }
  }
  if (kind === "message") addBoolean(1, "message_set_wire_format");
  if (kind === "enum") addBoolean(2, "allow_alias");
  if (kind === "enum value") {
    const customJsonOptions = getBytes(fields, 998);
    if (customJsonOptions !== undefined) {
      const jsonName = getString(parseWireFields(customJsonOptions), 1);
      if (jsonName !== undefined) options.push(option("(pb.enumvalue.json).string", jsonName, source, sourceInfo, [...path, 998, 1]));
    }
  }
  const featureField = kind === "file" ? 50
    : kind === "message" ? 12
      : kind === "field" ? 21
        : kind === "enum" ? 7
          : kind === "oneof" ? 1
            : kind === "enum value" ? 2
              : kind === "service" ? 34
                : kind === "method" ? 35
                  : 50;
  const featureBytes = getBytes(fields, featureField);
  if (featureBytes !== undefined) {
    let hasOpaqueFeature = false;
    for (const feature of parseWireFields(featureBytes)) {
      const featureName = featureNames.get(feature.number);
      if (featureName === undefined || feature.wireType !== 0 || typeof feature.value !== "bigint") {
        hasOpaqueFeature = true;
        continue;
      }
      const valueName = featureValues.get(feature.number)?.get(Number(feature.value));
      if (featureName !== undefined && valueName !== undefined) {
        options.push(option(`features.${featureName}`, { identifier: valueName }, source, sourceInfo, [...path, featureField, feature.number]));
      } else {
        hasOpaqueFeature = true;
      }
    }
    if (hasOpaqueFeature) {
      options.push({
        name: "$protobuf_feature_set_wire",
        value: "",
        span: sourceSpan(source, sourceInfo, [...path, featureField]),
        rawFeatureSet: bytesToHex(featureBytes),
      });
    }
  }
  if (bytes !== undefined) {
    options.push({
      name: "$protobuf_options_wire",
      value: "",
      span: sourceSpan(source, sourceInfo, path),
      rawOptionsBytes: Uint8Array.from(bytes),
    });
  }
  return options;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function parseDefault(value: string, type: number): ProtoConstant {
  if (type === 8) return value === "true";
  if (type === 9) return value;
  if (type === 12) return decodeCEscapes(value);
  if (type === 14) return { identifier: value };
  if (type === 1 || type === 2) {
    if (value === "inf" || value === "Infinity") return Infinity;
    if (value === "-inf" || value === "-Infinity") return -Infinity;
    if (value.toLowerCase() === "nan") return Number.NaN;
    return Number(value);
  }
  if (type === 3 || type === 4 || type === 6 || type === 16 || type === 18) return BigInt(value);
  return Number(value);
}

function decodeCEscapes(value: string): Uint8Array {
  const result: number[] = [];
  const encoder = new TextEncoder();
  for (let index = 0; index < value.length; index++) {
    const character = value[index]!;
    if (character !== "\\") {
      const codePoint = value.codePointAt(index)!;
      const decoded = String.fromCodePoint(codePoint);
      result.push(...encoder.encode(decoded));
      index += decoded.length - 1;
      continue;
    }
    const next = value[++index];
    if (next === undefined) throw new PluginWireError("Bytes default contains a trailing escape.");
    const simple: Readonly<Record<string, string>> = {
      a: "\u0007", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\u000b", "\\": "\\", "'": "'", '"': '"', "?": "?",
    };
    if (simple[next] !== undefined) { result.push(...encoder.encode(simple[next]!)); continue; }
    if (next === "x" || next === "X") {
      const match = /^[0-9a-fA-F]{1,2}/.exec(value.slice(index + 1));
      if (match === null) throw new PluginWireError("Bytes default has an invalid hexadecimal escape.");
      result.push(parseInt(match[0], 16));
      index += match[0].length;
      continue;
    }
    if (next >= "0" && next <= "7") {
      const match = /^[0-7]{0,2}/.exec(value.slice(index + 1))![0];
      result.push(parseInt(next + match, 8) & 0xff);
      index += match.length;
      continue;
    }
    throw new PluginWireError(`Bytes default contains an invalid escape \\${next}.`);
  }
  return Uint8Array.from(result);
}

function editionNumber(value: number): number | undefined {
  const editions = new Map([[998, 2], [999, 3], [1000, 2023], [1001, 2024], [1002, 2026]]);
  const edition = editions.get(value);
  if (edition === undefined) throw new PluginWireError(`Unsupported edition enum value ${value}.`);
  if (edition < 2023) return undefined;
  return edition;
}

function visibilityName(value: number | undefined): "local" | "export" | undefined {
  return value === 1 ? "local" : value === 2 ? "export" : undefined;
}

function readString(fields: readonly WireField[], number: number): string {
  const value = getString(fields, number);
  if (value === undefined) throw new PluginWireError(`Descriptor field ${number} is required.`);
  return value;
}

function ensureLeadingDot(name: string): string {
  return name.startsWith(".") ? name : `.${name}`;
}

function normalizeType(name: string): string {
  return name.startsWith(".") ? name.slice(1) : name;
}

function parseSourceInfo(bytes: Uint8Array | undefined): SourceInfoIndex {
  if (bytes === undefined) return new Map();
  const locations = new Map<string, SourceInfoLocation>();
  for (const encodedLocation of getRepeatedBytes(parseWireFields(bytes), 1)) {
    const fields = parseWireFields(encodedLocation);
    const path = getRepeatedInt32(fields, 1);
    const spanValues = getRepeatedInt32(fields, 2);
    if (spanValues.length !== 3 && spanValues.length !== 4) {
      throw new PluginWireError("SourceCodeInfo location span must contain three or four integers.");
    }
    if (spanValues.some((value) => value < 0)) {
      throw new PluginWireError("SourceCodeInfo location span cannot contain negative coordinates.");
    }
    const key = path.join(".");
    const leadingComments = getString(fields, 3);
    const trailingComments = getString(fields, 4);
    const location: SourceInfoLocation = {
      span: spanValues,
      ...(leadingComments === undefined ? {} : { leadingComments }),
      ...(trailingComments === undefined ? {} : { trailingComments }),
      leadingDetachedComments: getRepeatedStrings(fields, 6),
    };
    const previous = locations.get(key);
    const mergedLeadingComments = previous?.leadingComments ?? location.leadingComments;
    const mergedTrailingComments = previous?.trailingComments ?? location.trailingComments;
    locations.set(key, previous === undefined ? location : {
      span: previous.span,
      ...(mergedLeadingComments === undefined ? {} : { leadingComments: mergedLeadingComments }),
      ...(mergedTrailingComments === undefined ? {} : { trailingComments: mergedTrailingComments }),
      leadingDetachedComments: [...new Set([...previous.leadingDetachedComments, ...location.leadingDetachedComments])],
    });
  }
  return locations;
}

function sourceSpan(source: string, sourceInfo: SourceInfoIndex, path: readonly number[]): SourceSpan {
  let location: SourceInfoLocation | undefined;
  for (let length = path.length; length >= 0; length--) {
    location = sourceInfo.get(path.slice(0, length).join("."));
    if (location !== undefined) break;
  }
  if (location === undefined) return fallbackSpan(source);
  const [startLine, startColumn, endLineOrColumn, endColumn] = location.span;
  const endLine = endColumn === undefined ? startLine! : endLineOrColumn!;
  const finalColumn = endColumn === undefined ? endLineOrColumn! : endColumn;
  return {
    start: { source, line: startLine! + 1, column: startColumn! + 1 },
    end: { source, line: endLine + 1, column: finalColumn + 1 },
    ...(location.leadingComments === undefined ? {} : { leadingComments: location.leadingComments }),
    ...(location.trailingComments === undefined ? {} : { trailingComments: location.trailingComments }),
    ...(location.leadingDetachedComments.length === 0 ? {} : { leadingDetachedComments: location.leadingDetachedComments }),
  };
}

function fallbackSpan(source: string): SourceSpan {
  const location = { source, offset: 0, line: 1, column: 1 };
  return { start: location, end: location };
}

function option(
  name: string,
  value: ProtoConstant,
  source: string,
  sourceInfo: SourceInfoIndex,
  path: readonly number[],
): ProtoOption {
  return { name, value, span: sourceSpan(source, sourceInfo, path) };
}

