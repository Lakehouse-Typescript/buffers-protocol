import type { EnumDescriptor, FieldDescriptor, MessageDescriptor, ScalarType, SchemaDescriptor } from "../schema.js";

/** The names that generated binary code uses for messages and enums. */
export interface BinaryNames {
  /** TypeScript names of the messages in this file that have a generated codec. */
  readonly codecs: ReadonlyMap<string, string>;
  /** Constants that hold the enum descriptors, by full enum name. */
  readonly enums: ReadonlyMap<string, string>;
}

const runtime = "$$protobuf_runtime";
const registry = `${runtime}.defaultRegistry`;

/** Whether generated code can read and write a message without the general codec. */
export function supportsBinary(message: MessageDescriptor, enums: ReadonlyMap<string, EnumDescriptor>): boolean {
  if (message.options.some((option) => option.name === "message_set_wire_format" && option.value === true)) return false;
  return message.fields.every((field) => {
    const isSingular = field.mapKeyType === undefined && field.label !== "repeated";
    if (field.presence === "required" || field.presence === "implicit" && field.defaultValue !== undefined) return false;
    if (field.oneof !== undefined && (field.oneofPropertyName === undefined || !isSingular)) return false;
    if (typeof field.type === "string") return true;
    if ("message" in field.type) {
      return field.messageEncoding === "length-delimited" && (!isSingular || field.presence === "explicit");
    }
    const enumeration = enums.get(field.type.enum);
    if (enumeration === undefined) return false;
    const needsDefault = field.mapKeyType !== undefined || isSingular && field.presence === "implicit";
    return !needsDefault || enumeration.values.values().next().value === 0;
  });
}

/** Whether a message, or a message below it, can miss a required field. */
export function canMissRequired(message: MessageDescriptor, schema: SchemaDescriptor): boolean {
  const seen = new Set([message]);
  for (const { fields } of seen) {
    for (const field of fields) {
      if (field.presence === "required") return true;
      const child = typeof field.type === "string" || !("message" in field.type) ? undefined : schema.messages.get(field.type.message);
      if (child !== undefined) seen.add(child);
    }
  }
  return false;
}

function binaryType(field: FieldDescriptor): ScalarType {
  return typeof field.type === "string" ? field.type : "int32";
}

/** A condition that is true once another file has replaced a descriptor this code was made for. */
function staleDescriptors(message: MessageDescriptor, typeName: string, names: BinaryNames): string {
  const enums = new Set(message.fields.flatMap((field) => typeof field.type !== "string" && "enum" in field.type ? [field.type.enum] : []));
  return [
    `${registry}.messages.get(${JSON.stringify(message.fullName)}) !== $$type_${typeName}`,
    ...[...enums].map((name) => `${registry}.enums.get(${JSON.stringify(name)}) !== ${names.enums.get(name)!}`),
  ].join(" || ");
}

function closedEnumCheck(field: FieldDescriptor, enums: ReadonlyMap<string, EnumDescriptor>, names: BinaryNames, value: string): string | undefined {
  if (typeof field.type === "string" || !("enum" in field.type) || enums.get(field.type.enum)?.open !== false) return undefined;
  return `if (!${names.enums.get(field.type.enum)!}.namesByNumber.has(${value})) return undefined;`;
}

function property(name: string): string {
  return name === "__proto__" ? `[${JSON.stringify(name)}]` : JSON.stringify(name);
}

function readChild(child: string, names: BinaryNames, reader = "reader"): string {
  const local = names.codecs.get(child);
  return local === undefined
    ? `${runtime}.readNestedMessage(${reader}, ${JSON.stringify(child)}, depth + 1, compact)`
    : `${runtime}.readNested(${reader}, $$read_${local}, depth + 1, compact)`;
}

/**
 * The body of a `$$read` function. It returns undefined for input that needs
 * the general codec, such as a message field that occurs twice.
 */
export function renderBinaryDecode(message: MessageDescriptor, typeName: string, enums: ReadonlyMap<string, EnumDescriptor>, names: BinaryNames): string[] {
  const initializers: string[] = [];
  for (const field of message.fields) {
    if (field.oneof !== undefined || field.mapKeyType === undefined && field.label !== "repeated" && field.presence === "explicit") continue;
    initializers.push(`      ${property(field.propertyName)}: ${field.mapKeyType !== undefined
      ? "globalThis.Object.create(null) as globalThis.Record<string, unknown>"
      : field.label === "repeated" ? "[]" : defaultScalar(binaryType(field))},`);
  }
  const extensions = `$extensions: new ${runtime}.ExtensionSet(${JSON.stringify(message.fullName)}),`;
  const withExtensions = [`{`, `      __proto__: null,`, `      ${extensions}`, ...initializers, `    }`];
  const literal = message.syntax === "proto3" && message.extensionRanges.length === 0
    ? [`compact ? {`, `      __proto__: null,`, ...initializers, `    } : ${withExtensions[0]!}`, ...withExtensions.slice(1)]
    : withExtensions;
  const lines = [
    `  if (depth > 100 || ${staleDescriptors(message, typeName, names)}) return undefined;`,
    `  const value = (${literal.join("\n")}) as unknown as ${typeName};`,
    `  while (!reader.done) {`,
    `    const start = reader.position;`,
    `    const tag = reader.readTag()!;`,
    `    switch (tag) {`,
  ];
  for (const field of message.fields) {
    lines.push(...(field.mapKeyType === undefined ? renderFieldDecode(field, enums, names) : renderMapDecode(field, enums, names)).map((line) => `      ${line}`));
  }
  lines.push(
    `      default: if (!${runtime}.keepUnknownField(reader, start, tag, ${JSON.stringify(message.fullName)}, value, depth)) return undefined;`,
    `    }`, `  }`, `  return value;`,
  );
  return lines;
}

function renderFieldDecode(field: FieldDescriptor, enums: ReadonlyMap<string, EnumDescriptor>, names: BinaryNames): string[] {
  const target = `value[${JSON.stringify(field.oneofPropertyName ?? field.propertyName)}]`;
  const variant = JSON.stringify(field.propertyName);
  const type = field.oneof !== undefined || field.presence === "explicit" ? `globalThis.NonNullable<typeof ${target}>` : `typeof ${target}`;
  const assign = (value: string): string => field.label === "repeated"
    ? `${target}.push(${value} as typeof ${target}[number]);`
    : field.oneof === undefined ? `${target} = ${value} as ${type};`
    : `${target} = { case: ${variant}, value: ${value} } as ${type}; `
      + `${runtime}.keepOneofPosition((value as ${runtime}.MessageWithUnknownFields)[${runtime}.unknownFieldsSymbol], ${JSON.stringify(field.oneofPropertyName ?? field.oneof)});`;
  if (typeof field.type !== "string" && "message" in field.type) {
    return [
      `case ${field.number * 8 + 2}: {`,
      ...(field.label === "repeated" ? [] : field.oneof === undefined
        ? [`  if (${target} !== undefined) return undefined;`]
        : [`  if (${target}?.case === ${variant}) return undefined;`]),
      `  const nested = ${readChild(field.type.message, names)};`,
      `  if (nested === undefined) return undefined;`,
      `  ${assign("nested as unknown")}`,
      `  break;`, `}`,
    ];
  }
  const scalar = binaryType(field);
  const check = closedEnumCheck(field, enums, names, "decoded");
  const lines = check === undefined
    ? [`case ${field.number * 8 + wireType(scalar)}: ${assign(readScalar(scalar, "reader", field))} break;`]
    : [`case ${field.number * 8 + wireType(scalar)}: {`, `  const decoded = ${readScalar(scalar, "reader", field)};`, `  ${check}`, `  ${assign("decoded")}`, `  break;`, `}`];
  if (field.label === "repeated" && scalar !== "string" && scalar !== "bytes") {
    lines.push(
      `case ${field.number * 8 + 2}: {`,
      `  const frame = reader.enterDelimited();`,
      `  while (!reader.done) {`,
      `    const decoded = ${readScalar(scalar, "reader", field)};`,
      ...(check === undefined ? [] : [`    ${check}`]),
      `    ${assign("decoded")}`,
      `  }`,
      `  reader.leaveDelimited(frame);`,
      `  break;`, `}`,
    );
  }
  return lines;
}

function renderMapDecode(field: FieldDescriptor, enums: ReadonlyMap<string, EnumDescriptor>, names: BinaryNames): string[] {
  const keyType = field.mapKeyType!;
  const key = readScalar(keyType, "reader", field);
  const target = `value[${JSON.stringify(field.propertyName)}]`;
  const child = typeof field.type !== "string" && "message" in field.type ? field.type.message : undefined;
  const type = binaryType(field);
  const check = closedEnumCheck(field, enums, names, "entry");
  return [
    `case ${field.number * 8 + 2}: {`,
    `  const frame = reader.enterDelimited();`,
    `  let key = ${JSON.stringify(keyType === "string" ? "" : keyType === "bool" ? "false" : "0")};`,
    `  let entry${child === undefined ? ` = ${defaultScalar(type)}` : ": unknown"};`,
    `  while (!reader.done) {`,
    `    switch (reader.readTag()) {`,
    `      case ${8 + wireType(keyType)}: key = ${keyType === "string" ? key : `globalThis.String(${key})`}; break;`,
    ...(child === undefined ? [
      `      case ${16 + wireType(type)}: entry = ${readScalar(type, "reader", field)}; ${check === undefined ? "" : `${check} `}break;`,
    ] : [
      `      case 18:`,
      `        if (entry !== undefined) return undefined;`,
      `        entry = ${readChild(child, names)};`,
      `        if (entry === undefined) return undefined;`,
      `        break;`,
    ]),
    `      default: return undefined;`,
    `    }`,
    `  }`,
    ...(child === undefined ? [] : [`  if (entry === undefined) return undefined;`]),
    `  reader.leaveDelimited(frame);`,
    `  ${target}[key] = entry as typeof ${target}[string];`,
    `  break;`, `}`,
  ];
}

/** The body of a `$$write` function. */
export function renderBinaryEncode(message: MessageDescriptor, typeName: string, schema: SchemaDescriptor, names: BinaryNames): string[] {
  const properties = new Set(message.fields.map((field) => field.oneofPropertyName ?? field.propertyName));
  const name = JSON.stringify(message.fullName);
  const lines = [
    `  if (depth > 100) throw new ${runtime}.WireFormatError("Message recursion exceeds 100.");`,
    `  if (value === null || typeof value !== "object" || globalThis.Array.isArray(value) || ${staleDescriptors(message, typeName, names)}) return ${runtime}.writeMessage(writer, ${name}, value, depth);`,
    ...(message.oneofs.size === 0 ? [] : [
      `  if (${runtime}.unknownFieldsSymbol in value && ${runtime}.hasOrderedOneofs(value)) return ${runtime}.writeMessage(writer, ${name}, value, depth);`,
    ]),
    `  for (const key in value) {`,
    `    switch (key) {`,
    `      case "$extensions":${[...properties].map((item) => ` case ${JSON.stringify(item)}:`).join("")} break;`,
    `      default: ${runtime}.assertKnownFields($$type_${typeName}, value as unknown as { [key: string]: unknown });`,
    `    }`,
    `  }`,
    ...(canMissRequired(message, schema) ? [`  if (!checked) ${runtime}.assertInitialized(${registry}, ${name}, value);`] : []),
  ];
  const groups: { readonly oneof: string | undefined; readonly fields: FieldDescriptor[] }[] = [];
  for (const field of message.fields) {
    const previous = groups[groups.length - 1];
    if (field.oneof !== undefined && previous?.oneof === field.oneof) previous.fields.push(field);
    else groups.push({ oneof: field.oneof, fields: [field] });
  }
  for (const { oneof, fields } of groups) {
    const [field] = fields as [FieldDescriptor];
    const source = `value[${JSON.stringify(field.oneofPropertyName ?? field.propertyName)}]`;
    if (oneof === undefined) {
      lines.push(`  const field${field.number}: unknown = ${source};`,
        `  if (field${field.number} !== undefined && field${field.number} !== null) {`,
        ...renderFieldEncode(message, field, `field${field.number}`, names).map((line) => `    ${line}`), `  }`);
      continue;
    }
    const choice = `choice${field.number}`;
    const invalid = `${runtime}.assertOneofSelections($$type_${typeName}, value as unknown as { [key: string]: unknown });`;
    lines.push(
      `  const ${choice} = ${source} as { readonly case?: unknown; readonly value?: unknown } | null | undefined;`,
      `  if (${choice} !== undefined && ${choice} !== null) {`,
      `    const selected = ${choice}.value;`,
      `    if (selected === undefined || selected === null) ${invalid}`,
      `    else switch (${choice}.case) {`,
      ...fields.flatMap((item) => [
        `      case ${JSON.stringify(item.propertyName)}: {`,
        ...renderFieldEncode(message, item, "selected", names).map((line) => `        ${line}`),
        `        break;`, `      }`,
      ]),
      `      default: ${invalid}`, `    }`, `  }`,
    );
  }
  lines.push(`  ${runtime}.writeBinaryMessageTail(writer, ${registry}, $$type_${typeName}, value, depth);`);
  return lines;
}

function writeChild(child: string, value: string, names: BinaryNames): string {
  const local = names.codecs.get(child);
  return local === undefined
    ? `${runtime}.writeNestedMessage(writer, ${JSON.stringify(child)}, ${value}, depth + 1);`
    : `${runtime}.writeNested(writer, $$write_${local}, ${value} as ${local}, depth + 1);`;
}

function renderFieldEncode(message: MessageDescriptor, field: FieldDescriptor, current: string, names: BinaryNames): string[] {
  if (field.mapKeyType !== undefined) return renderMapEncode(field, current, names);
  const type = binaryType(field);
  const child = typeof field.type !== "string" && "message" in field.type ? field.type.message : undefined;
  const isArray = `if (!globalThis.Array.isArray(${current})) throw new ${runtime}.WireFormatError(${JSON.stringify(`Field ${message.fullName}.${field.name} must be an array.`)});`;
  const tag = `writer.writeUint32(${field.number * 8 + (child === undefined ? wireType(type) : 2)});`;
  if (child !== undefined) {
    return field.label === "repeated"
      ? [isArray, `for (const item of ${current}) {`, `  ${tag}`, `  ${writeChild(child, "item", names)}`, `}`]
      : [tag, writeChild(child, current, names)];
  }
  const check = (value: string): string => `if (!(${validScalar(type, value)})) throw new ${runtime}.WireFormatError(${JSON.stringify(scalarError(type, field))});`;
  if (field.label === "repeated") {
    if (!field.packed || type === "string" || type === "bytes") {
      return [isArray, `for (const item of ${current}) {`, `  ${check("item")}`, `  ${tag}`, `  ${writeScalar(type, "item", field)}`, `}`];
    }
    return [
      isArray,
      `if (${current}.length > 0) {`,
      `  writer.writeUint32(${field.number * 8 + 2});`,
      `  const frame = writer.beginDelimited();`,
      `  for (const item of ${current}) {`, `    ${check("item")}`, `    ${writeScalar(type, "item", field)}`, `  }`,
      `  writer.endDelimited(frame);`, `}`,
    ];
  }
  if (field.oneof !== undefined || field.presence === "explicit") return [check(current), tag, writeScalar(type, current, field)];
  return [check(current), `if (${nonDefault(type, current)}) {`, `  ${tag}`, `  ${writeScalar(type, current, field)}`, `}`];
}

function renderMapEncode(field: FieldDescriptor, current: string, names: BinaryNames): string[] {
  const keyType = field.mapKeyType!;
  const keyField = { ...field, name: "key" };
  const valueField = { ...field, name: "value" };
  const type = binaryType(field);
  const child = typeof field.type !== "string" && "message" in field.type ? field.type.message : undefined;
  const convertedKey = keyType === "bool" ? `key === "true"`
    : defaultScalar(keyType) === "0n" ? `globalThis.BigInt(key)` : `globalThis.Number(key)`;
  return [
    `${runtime}.assertMapValue(${current}, ${JSON.stringify(field.name)});`,
    `for (const key of globalThis.Object.keys(${current} as object)) {`,
    `  writer.writeUint32(${field.number * 8 + 2});`,
    `  const frame = writer.beginDelimited();`,
    ...(keyType === "string" ? [`  writer.writeUint32(10);`, `  ${writeScalar(keyType, "key", keyField)}`] : [
      `  const keyValue = ${convertedKey};`,
      ...(keyType === "bool" ? [] : [`  if (!(${validScalar(keyType, "keyValue")})) throw new ${runtime}.WireFormatError(${JSON.stringify(scalarError(keyType, keyField))});`]),
      `  writer.writeUint32(${8 + wireType(keyType)});`, `  ${writeScalar(keyType, "keyValue", keyField)}`,
    ]),
    `  const item = (${current} as globalThis.Record<string, unknown>)[key];`,
    ...(child === undefined ? [
      `  if (item !== undefined && item !== null) {`,
      `    if (!(${validScalar(type, "item")})) throw new ${runtime}.WireFormatError(${JSON.stringify(scalarError(type, valueField))});`,
      `    writer.writeUint32(${16 + wireType(type)});`, `    ${writeScalar(type, "item", valueField)}`,
      `  }`,
    ] : [`  writer.writeUint32(18);`, `  ${writeChild(child, "item", names)}`]),
    `  writer.endDelimited(frame);`,
    `}`,
  ];
}

function scalarError(type: ScalarType, field: FieldDescriptor): string {
  const expected = type === "int32" || type === "sint32" || type === "sfixed32" ? "a signed 32-bit integer"
    : type === "uint32" || type === "fixed32" ? "an unsigned 32-bit integer"
    : type === "int64" || type === "sint64" || type === "sfixed64" ? "a signed 64-bit bigint"
    : type === "uint64" || type === "fixed64" ? "an unsigned 64-bit bigint"
    : type === "float" || type === "double" ? "a number"
    : type === "bool" ? "a boolean" : type === "string" ? "a string" : "a Uint8Array";
  return `Field ${field.name} must be ${expected}.`;
}

function validScalar(type: ScalarType, value: string): string {
  switch (type) {
    case "int32": case "sint32": case "sfixed32":
      return `typeof ${value} === "number" && (${value} | 0) === ${value}`;
    case "uint32": case "fixed32":
      return `typeof ${value} === "number" && (${value} >>> 0) === ${value}`;
    case "int64": case "sint64": case "sfixed64":
      return `typeof ${value} === "bigint" && globalThis.BigInt.asIntN(64, ${value}) === ${value}`;
    case "uint64": case "fixed64":
      return `typeof ${value} === "bigint" && globalThis.BigInt.asUintN(64, ${value}) === ${value}`;
    case "float": case "double": return `typeof ${value} === "number"`;
    case "bool": return `typeof ${value} === "boolean"`;
    case "string": return `typeof ${value} === "string"`;
    case "bytes": return `${value} instanceof globalThis.Uint8Array`;
  }
}

function nonDefault(type: ScalarType, value: string): string {
  switch (type) {
    case "float": case "double": return `!globalThis.Object.is(${value}, 0)`;
    case "int64": case "uint64": case "sint64": case "fixed64": case "sfixed64": return `${value} !== 0n`;
    case "bool": return value;
    case "string": return `${value} !== ""`;
    case "bytes": return `${value}.length !== 0`;
    default: return `${value} !== 0`;
  }
}

function writeScalar(type: ScalarType, value: string, field: FieldDescriptor): string {
  switch (type) {
    case "int32": return `if (${value} >= 0) writer.writeUint32(${value}); else writer.writeVarint(globalThis.BigInt(${value}));`;
    case "uint32": return `writer.writeUint32(${value});`;
    case "sint32": return `writer.writeUint32(((${value} << 1) ^ (${value} >> 31)) >>> 0);`;
    case "int64": case "uint64": return `writer.writeVarint(${value});`;
    case "sint64": return `writer.writeVarint((${value} << 1n) ^ (${value} >> 63n));`;
    case "fixed32": return `writer.writeFixed32(${value});`;
    case "sfixed32": return `writer.writeSFixed32(${value});`;
    case "fixed64": return `writer.writeFixed64(${value});`;
    case "sfixed64": return `writer.writeSFixed64(${value});`;
    case "float": return `writer.writeFloat32(${value});`;
    case "double": return `writer.writeFloat64(${value});`;
    case "bool": return `writer.writeByte(${value} ? 1 : 0);`;
    case "string": return `writer.writeString(${value}, ${field.utf8Validation !== "none"});`;
    case "bytes": return `writer.writeUint32(${value}.length); writer.writeBytes(${value});`;
  }
}

function wireType(type: ScalarType): number {
  switch (type) {
    case "double": case "fixed64": case "sfixed64": return 1;
    case "string": case "bytes": return 2;
    case "float": case "fixed32": case "sfixed32": return 5;
    default: return 0;
  }
}

function defaultScalar(type: ScalarType): string {
  switch (type) {
    case "int64": case "uint64": case "sint64": case "fixed64": case "sfixed64": return "0n";
    case "bool": return "false";
    case "string": return '""';
    case "bytes": return "new globalThis.Uint8Array()";
    default: return "0";
  }
}

function readScalar(type: ScalarType, reader: string, field: FieldDescriptor): string {
  switch (type) {
    case "int32": return `(${reader}.readUint32() | 0)`;
    case "uint32": return `${reader}.readUint32()`;
    case "sint32": return `${reader}.readSint32()`;
    case "int64": return `globalThis.BigInt.asIntN(64, ${reader}.readVarint())`;
    case "uint64": return `${reader}.readVarint()`;
    case "sint64": return `${reader}.readSint64()`;
    case "fixed32": return `${reader}.readFixed32()`;
    case "sfixed32": return `${reader}.readSFixed32()`;
    case "fixed64": return `${reader}.readFixed64()`;
    case "sfixed64": return `${reader}.readSFixed64()`;
    case "float": return `${reader}.readFloat32()`;
    case "double": return `${reader}.readFloat64()`;
    case "bool": return `${reader}.readBoolean()`;
    case "string": return `${reader}.readString(${field.utf8Validation !== "none"})`;
    case "bytes": return `new globalThis.Uint8Array(${reader}.readBytes(${reader}.readLength()))`;
  }
}
