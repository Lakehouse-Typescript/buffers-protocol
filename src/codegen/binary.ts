import type { EnumDescriptor, FieldDescriptor, MessageDescriptor, ScalarType } from "../schema.js";

function supportsBinary(message: MessageDescriptor, enums: ReadonlyMap<string, EnumDescriptor>, includeOneofs = false, includeExtensions = false): boolean {
  return (includeExtensions || message.extensionRanges.length === 0) && !message.options.some((option) => option.name === "message_set_wire_format" && option.value === true)
    && !message.fields.some((field) => {
      if (field.presence === "required" || (field.defaultValue !== undefined
        && (field.presence !== "explicit" || field.oneof !== undefined || field.mapKeyType !== undefined || field.label === "repeated"))) return true;
      if (field.oneof !== undefined && (!includeOneofs || field.oneofPropertyName === undefined || field.label === "repeated")) return true;
      if (typeof field.type !== "string" && "message" in field.type) {
        return field.messageEncoding !== "length-delimited" || (field.label !== "repeated" && field.presence !== "explicit");
      }
      if (typeof field.type !== "string") {
        if (!("enum" in field.type)) return true;
        const enumeration = enums.get(field.type.enum);
        if (enumeration === undefined || (enumeration.values.values().next().value !== 0
          && (field.mapKeyType !== undefined || (field.label !== "repeated" && field.presence === "implicit")))) return true;
      }
      if (field.mapKeyType !== undefined) return false;
      return field.oneof === undefined && field.label !== "repeated" && field.presence !== "implicit" && field.presence !== "explicit";
    });
}

function binaryType(field: FieldDescriptor): ScalarType {
  return typeof field.type === "string" ? field.type : "int32";
}

function enumGuards(message: MessageDescriptor, enums: ReadonlyMap<string, EnumDescriptor>, fallback: string): string[] {
  const names = new Set(message.fields.flatMap((field) => typeof field.type !== "string" && "enum" in field.type ? [field.type.enum] : []));
  return [...names].map((name) => {
    const lookup = `$$protobuf_runtime.defaultRegistry.enums.get(${JSON.stringify(name)})`;
    const enumeration = enums.get(name)!;
    return `    if (${lookup}?.open !== ${enumeration.open} || ${lookup}?.values.values().next().value !== ${enumeration.values.values().next().value}) return ${fallback};`;
  });
}

function closedEnumCheck(field: FieldDescriptor, enums: ReadonlyMap<string, EnumDescriptor>, value: string): string | undefined {
  if (typeof field.type === "string" || !("enum" in field.type) || enums.get(field.type.enum)?.open !== false) return undefined;
  return `if (!$$protobuf_runtime.defaultRegistry.enums.get(${JSON.stringify(field.type.enum)})!.namesByNumber.has(${value})) return undefined;`;
}

export function renderBinaryDecode(message: MessageDescriptor, returnType: string, fileDescriptor: string,
  enums: ReadonlyMap<string, EnumDescriptor>, localMessages: ReadonlyMap<string, string>, compact = false): string[] | undefined {
  if (!supportsBinary(message, enums, true, true)) return undefined;

  const name = JSON.stringify(message.fullName);
  const fallback = "undefined";
  const initializers = [`      __proto__: null,`];
  for (const field of message.fields) {
    if (field.oneof !== undefined) continue;
    if (field.mapKeyType === undefined && field.label !== "repeated" && field.presence === "explicit") continue;
    const key = field.propertyName === "__proto__" ? `[${JSON.stringify(field.propertyName)}]` : JSON.stringify(field.propertyName);
    if (typeof field.type !== "string" && "message" in field.type && field.label !== "repeated") continue;
    initializers.push(`      ${key}: ${field.mapKeyType !== undefined ? "globalThis.Object.create(null) as globalThis.Record<string, unknown>" : field.label === "repeated" ? "[]" : defaultScalar(binaryType(field))},`);
  }
  const withExtensions = [initializers[0]!, `      $extensions: new $$protobuf_runtime.ExtensionSet(${name}),`, ...initializers.slice(1)];
  const canOmitExtensions = message.syntax === "proto3" && message.extensionRanges.length === 0;
  const readFunction = compact ? "$$readCompact_" : "$$read_";
  const compactOption = compact ? ", omitEmptyExtensions: true" : message.syntax === "proto3" ? ", omitEmptyExtensions: false" : "";
  const lines = [
    `    if ($$protobuf_runtime.defaultRegistry.messages.get(${name}) !== ${fileDescriptor}.messages.get(${name})) return ${fallback};`,
    ...enumGuards(message, enums, fallback),
    `    const value = {`, ...(compact && canOmitExtensions ? initializers : withExtensions),
    `    } as unknown as ${returnType};`,
  ];
  lines.push(`    while (!reader.done) {`, `      switch (reader.readTag()) {`);
  for (const field of message.fields) {
    const oneof = field.oneof === undefined ? undefined : field.oneofPropertyName;
    const target = `value[${JSON.stringify(oneof ?? field.propertyName)}]`;
    const variant = JSON.stringify(field.propertyName);
    if (field.mapKeyType !== undefined) {
      const keyType = field.mapKeyType;
      const defaultKey = keyType === "string" ? "" : keyType === "bool" ? "false" : "0";
      const readKey = readScalar(keyType, "reader", field);
      const keyCase = `case ${8 + wireType(keyType)}: key = ${keyType === "string" ? readKey : `globalThis.String(${readKey})`}; break;`;
      lines.push(`        case ${field.number * 8 + 2}: {`,
        `          const frame = reader.enterDelimited();`, `          let key = ${JSON.stringify(defaultKey)};`);
      if (typeof field.type !== "string" && "message" in field.type) {
        const child = field.type.message;
        const local = localMessages.get(child);
        lines.push(`          let entry: unknown;`);
        const readChild = local === undefined ? [
          `                  const bytes = reader.readBytes(reader.readLength());`,
          `                  try {`,
          `                    entry = $$protobuf_runtime.decodeMessage($$protobuf_runtime.defaultRegistry, ${JSON.stringify(child)}, bytes, { recursionLimit: 99 - depth${compactOption} });`,
          `                  } catch { return ${fallback}; }`,
        ] : [
          `                  const childFrame = reader.enterDelimited();`,
          `                  const nested = ${readFunction}${local}(reader, depth + 1);`,
          `                  if (nested === undefined) return ${fallback};`,
          `                  reader.leaveDelimited(childFrame);`, `                  entry = nested;`,
        ];
        lines.push(`          while (!reader.done) {`, `            switch (reader.readTag()) {`,
          `              ${keyCase}`,
          `              case 18: {`,
          `                if (entry !== undefined || depth >= 100) return ${fallback};`,
          ...readChild, `                break;`, `              }`,
          `              default: return ${fallback};`, `            }`, `          }`,
          `          if (entry === undefined) return ${fallback};`);
      } else {
        const type = binaryType(field);
        const check = closedEnumCheck(field, enums, "decoded");
        lines.push(`          let entry = ${defaultScalar(type)};`,
          `          while (!reader.done) {`, `            switch (reader.readTag()) {`,
          `              ${keyCase}`,
          ...(check === undefined ? [`              case ${16 + wireType(type)}: entry = ${readScalar(type, "reader", field)}; break;`] : [
            `              case ${16 + wireType(type)}: {`, `                const decoded = ${readScalar(type, "reader", field)};`,
            `                ${check}`, `                entry = decoded; break;`, `              }`,
          ]),
          `              default: return ${fallback};`, `            }`, `          }`);
      }
      lines.push(`          reader.leaveDelimited(frame);`,
        `          ${target}[key] = entry as unknown as typeof ${target}[string];`,
        `          break;`, `        }`);
      continue;
    }
    if (typeof field.type !== "string" && "message" in field.type) {
      const child = field.type.message;
      const local = localMessages.get(child);
      lines.push(`        case ${field.number * 8 + 2}: {`,
        ...(field.label === "repeated" ? [] : oneof === undefined
          ? [`          if (${target} !== undefined) return ${fallback};`]
          : [`          if (${target}?.case === ${variant}) return ${fallback};`]));
      if (local === undefined) {
        lines.push(
          `          if (depth >= 100) return ${fallback};`,
          `          const bytes = reader.readBytes(reader.readLength());`,
          `          let nested: unknown;`,
          `          try {`,
          `            nested = $$protobuf_runtime.decodeMessage($$protobuf_runtime.defaultRegistry, ${JSON.stringify(child)}, bytes, { recursionLimit: 99 - depth${compactOption} });`,
          `          } catch {`,
          `            return ${fallback};`,
          `          }`,
        );
      } else {
        lines.push(
          `          const frame = reader.enterDelimited();`,
          `          const nested = ${readFunction}${local}(reader, depth + 1);`,
          `          if (nested === undefined) return ${fallback};`,
          `          reader.leaveDelimited(frame);`,
        );
      }
      lines.push(
        `          ${field.label === "repeated"
          ? `${target}.push(nested as unknown as typeof ${target}[number])`
          : oneof === undefined ? `${target} = nested as unknown as globalThis.NonNullable<typeof ${target}>`
            : `${target} = { case: ${variant}, value: nested } as unknown as globalThis.NonNullable<typeof ${target}>`};`,
        `          break;`, `        }`);
      continue;
    }
    const type = binaryType(field);
    const wire = wireType(type);
    const read = readScalar(type, "reader", field);
    const check = closedEnumCheck(field, enums, "decoded");
    const decoded = check === undefined ? read : "decoded";
    const item = check === undefined ? decoded : `${decoded} as unknown as typeof ${target}[number]`;
    const scalar = check === undefined ? decoded : `${decoded} as unknown as globalThis.NonNullable<typeof ${target}>`;
    lines.push(`        case ${field.number * 8 + wire}: {`,
      ...(check === undefined ? [] : [`          const decoded = ${read};`, `          ${check}`]),
      `          ${field.label === "repeated" ? `${target}.push(${item})`
        : oneof === undefined ? `${target} = ${scalar}`
          : `${target} = { case: ${variant}, value: ${decoded} } as unknown as globalThis.NonNullable<typeof ${target}>`};`,
      `          break;`, `        }`);
    if (field.label === "repeated" && type !== "string" && type !== "bytes") {
      lines.push(`        case ${field.number * 8 + 2}: {`, `          const packed = reader.readSubReader();`,
        ...(check === undefined ? [`          while (!packed.done) ${target}.push(${readScalar(type, "packed", field)});`] : [
          `          while (!packed.done) {`, `            const decoded = ${readScalar(type, "packed", field)};`,
          `            ${check}`, `            ${target}.push(${item});`, `          }`,
        ]), `          break;`, `        }`);
    }
  }
  lines.push(`        default: return ${fallback};`, `      }`, `    }`, `    return value;`);
  return lines;
}

export function renderBinaryEncode(message: MessageDescriptor, fileDescriptor: string,
  enums: ReadonlyMap<string, EnumDescriptor>, localMessages: ReadonlyMap<string, string>): string[] | undefined {
  if (!supportsBinary(message, enums, true)) return undefined;
  if (message.syntax !== "proto3" && message.fields.some((field) => field.label === "repeated"
    && typeof field.type !== "string" && "message" in field.type)) return undefined;
  const name = JSON.stringify(message.fullName);
  const fallback = `writer.writeBytes($$protobuf_runtime.encodeMessageAtDepth($$protobuf_runtime.defaultRegistry, ${name}, value, depth))`;
  const nestedFields = message.fields.some((field) => typeof field.type !== "string" && "message" in field.type);
  const lines = [
    `    if (value === null || typeof value !== "object" || globalThis.Array.isArray(value)) return ${fallback};`,
    `    const descriptor = ${fileDescriptor}.messages.get(${name});`,
    `    if (descriptor === undefined || $$protobuf_runtime.defaultRegistry.messages.get(${name}) !== descriptor) return ${fallback};`,
    ...enumGuards(message, enums, fallback),
    `    const prototype = globalThis.Object.getPrototypeOf(value) as unknown;`,
    `    if (prototype !== null && prototype !== globalThis.Object.prototype) return ${fallback};`,
    `    const extension = globalThis.Object.getOwnPropertyDescriptor(value, "$extensions");`,
    `    const unknown = globalThis.Object.getOwnPropertyDescriptor(value, $$protobuf_runtime.unknownFieldsSymbol);`,
    `    if ((extension === undefined ? "$extensions" in value : !("value" in extension)) || (unknown === undefined ? $$protobuf_runtime.unknownFieldsSymbol in value : !("value" in unknown))) return ${fallback};`,
    `    const extensions: unknown = extension?.value;`,
    `    if (extensions !== undefined) {`,
    `      if (!(extensions instanceof $$protobuf_runtime.ExtensionSet) || globalThis.Object.getPrototypeOf(extensions) !== $$protobuf_runtime.ExtensionSet.prototype || globalThis.Reflect.ownKeys(extensions).some((key) => key !== "extendee" && key !== "values")) return ${fallback};`,
    `      const extendee = globalThis.Object.getOwnPropertyDescriptor(extensions, "extendee");`,
    `      const values = globalThis.Object.getOwnPropertyDescriptor(extensions, "values");`,
    `      if (extendee?.value !== ${name} || (values !== undefined && (!("value" in values) || values.value !== undefined))) return ${fallback};`,
    `    }`,
    `    if (unknown?.value !== undefined) return ${fallback};`,
    `    $$protobuf_runtime.assertKnownFields(descriptor, value as unknown as { [key: string]: unknown });`,
    ...(message.oneofs.size > 0 ? [`    $$protobuf_runtime.assertOneofSelections(descriptor, value as unknown as { [key: string]: unknown });`] : []),
    ...(nestedFields ? [`    if (!_checked) $$protobuf_runtime.assertInitialized($$protobuf_runtime.defaultRegistry, ${name}, value);`] : []),
  ];
  const groups: { oneof: string | undefined; fields: { field: FieldDescriptor; index: number }[] }[] = [];
  for (const [index, field] of message.fields.entries()) {
    const previous = groups[groups.length - 1];
    if (field.oneof !== undefined && previous?.oneof === field.oneof) previous.fields.push({ field, index });
    else groups.push({ oneof: field.oneof, fields: [{ field, index }] });
  }
  const grouped = groups.length < message.fields.length;
  if (grouped) {
    for (const [index, group] of groups.entries()) {
      if (group.oneof === undefined) continue;
      const property = JSON.stringify(group.fields[0]!.field.oneofPropertyName);
      lines.push(`    const choice${index} = value[${property}] as { case?: unknown } | null | undefined;`,
        `    const case${index} = choice${index}?.case === undefined ? undefined : choice${index}.case;`);
    }
  }
  for (const [index, group] of groups.entries()) {
    if (grouped && group.oneof !== undefined) {
      lines.push(`    switch (case${index}) {`);
      for (const entry of group.fields) {
        lines.push(`      case ${JSON.stringify(entry.field.propertyName)}: {`,
          ...renderBinaryEncodeField(message, entry.field, entry.index, localMessages).map((line) => `    ${line}`),
          `        break;`, `      }`);
      }
      lines.push(`    }`);
    } else {
      const entry = group.fields[0]!;
      lines.push(...renderBinaryEncodeField(message, entry.field, entry.index, localMessages));
    }
  }
  lines.push(`    $$protobuf_runtime.writeBinaryMessageTail(writer, $$protobuf_runtime.defaultRegistry, descriptor, value);`);
  return lines;
}

function renderBinaryEncodeField(message: MessageDescriptor, field: FieldDescriptor, index: number,
  localMessages: ReadonlyMap<string, string>): string[] {
  const lines: string[] = [];
  const type = binaryType(field);
  const current = `field${index}`;
  if (field.oneof === undefined) {
    lines.push(`    const ${current}: unknown = value[${JSON.stringify(field.propertyName)}];`);
  } else {
    lines.push(`    const selection${index} = value[${JSON.stringify(field.oneofPropertyName)}] as { case?: unknown; value?: unknown } | null | undefined;`,
      `    const ${current}: unknown = selection${index}?.case === ${JSON.stringify(field.propertyName)} ? selection${index}.value : undefined;`);
  }
  lines.push(`    if (${current} !== undefined && ${current} !== null) {`);
  if (field.mapKeyType !== undefined) {
    lines.push(`      $$protobuf_runtime.assertMapValue(${current}, ${JSON.stringify(field.name)});`);
  }
  if (field.mapKeyType !== undefined && typeof field.type !== "string" && "message" in field.type) {
    const child = field.type.message;
    const local = localMessages.get(child);
    lines.push(`      for (const key of globalThis.Object.keys(${current} as object)) {`,
      `        writer.writeUint32(${field.number * 8 + 2});`, `        const frame = writer.beginDelimited();`,
      ...renderBinaryMapKey(field),
      `        const item: unknown = (${current} as globalThis.Record<string, unknown>)[key];`,
      `        if (item !== undefined && item !== null) {`);
    if (local === undefined) {
      lines.push(`          const nested = $$protobuf_runtime.encodeMessageAtDepth($$protobuf_runtime.defaultRegistry, ${JSON.stringify(child)}, item as object, depth + 1);`,
        `          writer.writeUint32(18);`, `          writer.writeUint32(nested.length);`, `          writer.writeBytes(nested);`);
    } else {
      lines.push(`          writer.writeUint32(18);`, `          const childFrame = writer.beginDelimited();`,
        `          $$write_${local}(writer, item as ${local}, depth + 1, true);`, `          writer.endDelimited(childFrame);`);
    }
    lines.push(`        }`, `        writer.endDelimited(frame);`, `      }`, `    }`);
    return lines;
  }
  if (field.mapKeyType !== undefined) {
    const type = binaryType(field);
    const valueField = { ...field, name: "value" };
    lines.push(`      for (const key of globalThis.Object.keys(${current} as object)) {`,
      `        writer.writeUint32(${field.number * 8 + 2});`, `        const frame = writer.beginDelimited();`,
      ...renderBinaryMapKey(field),
      `        const item: unknown = (${current} as globalThis.Record<string, unknown>)[key];`,
      `        if (item !== undefined && item !== null) {`,
      `          if (!(${validScalar(type, "item")})) throw new $$protobuf_runtime.WireFormatError(${JSON.stringify(scalarError(type, valueField))});`,
      `          if (${nonDefault(type, "item")}) {`,
      `            writer.writeUint32(${16 + wireType(type)});`,
      `            ${writeScalar(type, "writer", "item", valueField)}`, `          }`, `        }`,
      `        writer.endDelimited(frame);`, `      }`, `    }`);
    return lines;
  }
  if (typeof field.type !== "string" && "message" in field.type) {
    const child = field.type.message;
    const local = localMessages.get(child);
    const write = (item: string, indent: string): string[] => local === undefined ? [
      `${indent}const nested = $$protobuf_runtime.encodeMessageAtDepth($$protobuf_runtime.defaultRegistry, ${JSON.stringify(child)}, ${item} as object, depth + 1);`,
      `${indent}writer.writeUint32(${field.number * 8 + 2});`,
      `${indent}writer.writeUint32(nested.length);`,
      `${indent}writer.writeBytes(nested);`,
    ] : [
      `${indent}writer.writeUint32(${field.number * 8 + 2});`,
      `${indent}const frame = writer.beginDelimited();`,
      `${indent}$$write_${local}(writer, ${item} as ${local}, depth + 1, true);`,
      `${indent}writer.endDelimited(frame);`,
    ];
    if (field.label === "repeated") {
      lines.push(`      if (!globalThis.Array.isArray(${current})) throw new $$protobuf_runtime.WireFormatError(${JSON.stringify(`Field ${message.fullName}.${field.name} must be an array.`)});`,
        `      for (const item of ${current}) {`, ...write("item", "        "), `      }`);
    } else {
      lines.push(...write(current, "      "));
    }
    lines.push(`    }`);
    return lines;
  }
  const failure = `throw new $$protobuf_runtime.WireFormatError(${JSON.stringify(scalarError(type, field))});`;
  if (field.label === "repeated") {
    lines.push(`      if (!globalThis.Array.isArray(${current})) throw new $$protobuf_runtime.WireFormatError(${JSON.stringify(`Field ${message.fullName}.${field.name} must be an array.`)});`);
    const packed = field.packed && type !== "string" && type !== "bytes";
    if (packed) lines.push(`      if (${current}.length > 0) {`, `        const packed = $$protobuf_runtime.BinaryWriter.acquire();`);
    lines.push(`      ${packed ? "  " : ""}for (const item of ${current}) {`,
      `        ${packed ? "  " : ""}if (!(${validScalar(type, "item")})) ${failure}`);
    if (!packed) lines.push(`        writer.writeUint32(${field.number * 8 + wireType(type)});`);
    lines.push(`        ${packed ? "  " : ""}${writeScalar(type, packed ? "packed" : "writer", "item", field)}`,
      `      ${packed ? "  " : ""}}`);
    if (packed) lines.push(`        writer.writeUint32(${field.number * 8 + 2});`,
      `        writer.writeVarint(globalThis.BigInt(packed.size));`, `        writer.writeBytes(packed.finish());`, `      }`);
  } else if (field.oneof !== undefined) {
    lines.push(`      if (!(${validScalar(type, current)})) ${failure}`,
      `      writer.writeUint32(${field.number * 8 + wireType(type)});`,
      `      ${writeScalar(type, "writer", current, field)}`);
  } else if (field.presence === "explicit") {
    lines.push(`      if (!(${validScalar(type, current)})) ${failure}`,
      `      writer.writeUint32(${field.number * 8 + wireType(type)});`,
      `      ${writeScalar(type, "writer", current, field)}`);
  } else {
    lines.push(`      if (!(${validScalar(type, current)})) ${failure}`,
      `      if (${nonDefault(type, current)}) {`,
      `        writer.writeUint32(${field.number * 8 + wireType(type)});`,
      `        ${writeScalar(type, "writer", current, field)}`, `      }`);
  }
  lines.push(`    }`);
  return lines;
}

function renderBinaryMapKey(field: FieldDescriptor): string[] {
  const type = field.mapKeyType!;
  if (type === "string") {
    return [`        if (key !== "") {`, `          writer.writeUint32(10);`,
      `          writer.writeString(key, ${field.utf8Validation !== "none"});`, `        }`];
  }
  const wide = type === "int64" || type === "uint64" || type === "sint64" || type === "fixed64" || type === "sfixed64";
  const converted = type === "bool" ? `key === "true"` : wide ? `globalThis.BigInt(key)` : `globalThis.Number(key)`;
  const keyField = { ...field, name: "key" };
  return [`        const keyValue = ${converted};`, `        if (${nonDefault(type, "keyValue")}) {`,
    `          if (!(${validScalar(type, "keyValue")})) throw new $$protobuf_runtime.WireFormatError(${JSON.stringify(scalarError(type, keyField))});`,
    `          writer.writeUint32(${8 + wireType(type)});`,
    `          ${writeScalar(type, "writer", "keyValue", keyField)}`, `        }`];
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
      return `typeof ${value} === "number" && globalThis.Number.isInteger(${value}) && ${value} >= -2147483648 && ${value} <= 2147483647`;
    case "uint32": case "fixed32":
      return `typeof ${value} === "number" && globalThis.Number.isInteger(${value}) && ${value} >= 0 && ${value} <= 4294967295`;
    case "int64": case "sint64": case "sfixed64":
      return `typeof ${value} === "bigint" && ${value} >= -(1n << 63n) && ${value} < (1n << 63n)`;
    case "uint64": case "fixed64":
      return `typeof ${value} === "bigint" && ${value} >= 0n && ${value} < (1n << 64n)`;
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

function writeScalar(type: ScalarType, writer: string, value: string, field: FieldDescriptor): string {
  switch (type) {
    case "int32": return `if (${value} >= 0) ${writer}.writeUint32(${value}); else ${writer}.writeVarint(globalThis.BigInt(${value}));`;
    case "uint32": return `${writer}.writeUint32(${value});`;
    case "sint32": return `${writer}.writeUint32(((${value} << 1) ^ (${value} >> 31)) >>> 0);`;
    case "int64": case "uint64": return `${writer}.writeVarint(${value});`;
    case "sint64": return `${writer}.writeVarint((${value} << 1n) ^ (${value} >> 63n));`;
    case "fixed32": return `${writer}.writeFixed32(${value});`;
    case "sfixed32": return `${writer}.writeSFixed32(${value});`;
    case "fixed64": return `${writer}.writeFixed64(${value});`;
    case "sfixed64": return `${writer}.writeSFixed64(${value});`;
    case "float": return `${writer}.writeFloat32(${value});`;
    case "double": return `${writer}.writeFloat64(${value});`;
    case "bool": return `${writer}.writeByte(${value} ? 1 : 0);`;
    case "string": return `${writer}.writeString(${value}, ${field.utf8Validation !== "none"});`;
    case "bytes": return `${writer}.writeVarint(globalThis.BigInt(${value}.length)); ${writer}.writeBytes(${value});`;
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
