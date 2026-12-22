import type {
  EnumDescriptor,
  FieldDescriptor,
  FieldType,
  ExtensionDescriptor,
  FileDescriptor,
  MessageDescriptor,
  SchemaDescriptor,
  SourceSpan,
  ProtoAggregate,
  ProtoConstant,
} from "../schema.js";
import { renderBinaryDecode, renderBinaryEncode } from "./binary.js";

const typescriptReservedIdentifiers = new Set([
  "abstract", "accessor", "any", "assert", "asserts", "async", "await", "bigint", "boolean", "break", "case", "catch", "class", "const", "constructor", "continue", "debugger", "declare", "default", "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for", "from", "function", "get", "global", "globalThis", "if", "implements", "import", "in", "infer", "instanceof", "interface", "is", "keyof", "let", "module", "namespace", "never", "new", "null", "number", "object", "of", "out", "package", "private", "protected", "public", "readonly", "require", "return", "satisfies", "set", "static", "string", "super", "switch", "symbol", "this", "throw", "true", "try", "type", "typeof", "undefined", "unique", "unknown", "using", "var", "void", "while", "with", "yield",
]);

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export interface CodegenOptions {
  readonly files?: readonly string[];
  readonly runtimeModule?: string;
  readonly schemaModule?: string;
  readonly outputSuffix?: string;
  readonly includeWellKnown?: boolean;
  readonly includeSourceOptions?: boolean;
  readonly fastBinary?: boolean;
}

export interface GeneratedTypeScriptFile {
  readonly name: string;
  readonly content: string;
}

interface GenerationContext {
  readonly ownersByType: ReadonlyMap<string, FileDescriptor>;
  readonly wellKnownMessages: readonly MessageDescriptor[];
  readonly wellKnownEnums: readonly EnumDescriptor[];
  readonly wellKnownTypeNames: ReadonlyMap<string, string>;
  readonly localTypeNamesByFile: Map<FileDescriptor, ReadonlyMap<string, string>>;
  readonly sourceRetention: SourceRetentionIndex;
}

export function generateTypeScript(
  schema: SchemaDescriptor,
  options: CodegenOptions = {},
): readonly GeneratedTypeScriptFile[] {
  const suffix = options.outputSuffix ?? "_pb.ts";
  validateOutputSuffix(suffix);
  const selected = options.files === undefined
    ? [...schema.files.keys()].filter((name) => options.includeWellKnown || !isWellKnown(name))
    : options.files.map(normalizeFileName);
  if (selected.length === 0) return [];
  const context = createGenerationContext(schema);
  const includeSourceOptions = options.includeSourceOptions ?? false;
  const outputs: GeneratedTypeScriptFile[] = [];
  const outputNames = new Set<string>();
  for (const fileName of selected) {
    const file = findFile(schema, fileName);
    const outputName = generatedFileName(file.name, suffix);
    validateGeneratedFileName(outputName);
    if (outputNames.has(outputName)) throw new Error(`Generated file name ${JSON.stringify(outputName)} is duplicated.`);
    outputNames.add(outputName);
    outputs.push({
      name: outputName,
      content: generateFile(
        schema,
        file,
        suffix,
        options.runtimeModule ?? "buffers-protocol/runtime",
        options.schemaModule ?? "buffers-protocol",
        context,
        includeSourceOptions,
        options.fastBinary ?? true,
      ),
    });
  }
  return outputs;
}

export function generateTypeScriptFile(
  schema: SchemaDescriptor,
  fileName: string,
  options: Omit<CodegenOptions, "files"> = {},
): GeneratedTypeScriptFile {
  const files = generateTypeScript(schema, { ...options, files: [fileName] });
  return files[0]!;
}

function createGenerationContext(schema: SchemaDescriptor): GenerationContext {
  const ownersByType = new Map<string, FileDescriptor>();
  for (const file of schema.files.values()) {
    for (const fullName of file.messages.keys()) ownersByType.set(fullName, file);
    for (const fullName of file.enums.keys()) ownersByType.set(fullName, file);
  }
  const wellKnownMessages = [...schema.messages.values()]
    .filter((message) => isWellKnown(ownersByType.get(message.fullName)?.name ?? ""))
    .sort((left, right) => compareText(left.fullName, right.fullName));
  const wellKnownEnums = [...schema.enums.values()]
    .filter((enumeration) => isWellKnown(ownersByType.get(enumeration.fullName)?.name ?? ""))
    .sort((left, right) => compareText(left.fullName, right.fullName));
  const wellKnownTypeNames = allocateWellKnownTypeNames(
    [...wellKnownMessages.map((message) => message.fullName), ...wellKnownEnums.map((enumeration) => enumeration.fullName)],
  );
  return {
    ownersByType,
    wellKnownMessages,
    wellKnownEnums,
    wellKnownTypeNames,
    localTypeNamesByFile: new Map(),
    sourceRetention: buildSourceRetentionIndex(schema),
  };
}

function generateFile(
  schema: SchemaDescriptor,
  file: FileDescriptor,
  suffix: string,
  runtimeModule: string,
  schemaModule: string,
  context: GenerationContext,
  includeSourceOptions: boolean,
  fastBinary: boolean,
): string {
  const { wellKnownMessages, wellKnownEnums, wellKnownTypeNames } = context;
  const names = allocateFileNames(file, context);
  const importedTypes = assignImportedAliases(collectImportedTypes(context, file));
  const typeReferences = new Map<string, string>(wellKnownTypeNames);
  for (const [fullName, name] of names.localTypes) typeReferences.set(fullName, name);
  for (const [fullName, imported] of importedTypes) typeReferences.set(fullName, imported.alias);
  const importsByFile = new Map<string, { module: string; names: Map<string, { readonly alias: string; readonly fullName: string }> }>();
  for (const [fullName, reference] of importedTypes) {
    const existing = importsByFile.get(reference.file.name) ?? {
      module: moduleSpecifier(file.name, reference.file.name, suffix),
      names: new Map<string, { readonly alias: string; readonly fullName: string }>(),
    };
    const previous = existing.names.get(reference.typeName);
    if (previous !== undefined && previous.fullName !== fullName) {
      throw new Error(`Imported types ${JSON.stringify(previous.fullName)} and ${JSON.stringify(fullName)} map to the same TypeScript name ${JSON.stringify(reference.typeName)} in ${reference.file.name}.`);
    }
    existing.names.set(reference.typeName, { alias: reference.alias, fullName });
    importsByFile.set(reference.file.name, existing);
  }

  const lines: string[] = [
    `import * as $$protobuf_runtime from ${JSON.stringify(runtimeModule)};`,
    `import type * as $$protobuf_schema from ${JSON.stringify(schemaModule)};`,
  ];
  for (const imported of [...importsByFile.values()].sort((left, right) => compareText(left.module, right.module))) {
    const names = [...imported.names].map(([name, reference]) => `${name} as ${reference.alias}`).sort().join(", ");
    lines.push(`import type { ${names} } from ${JSON.stringify(imported.module)};`);
  }
  lines.push("");

  const dependencies = dependencyClosure(schema, file);
  for (const dependency of dependencies) {
    if (dependency.name === file.name) continue;
    lines.push(`$$protobuf_runtime.registerFileDescriptor(${fileDescriptorLiteral(dependency, context.sourceRetention, includeSourceOptions)} as unknown as $$protobuf_schema.FileDescriptor);`);
  }
  lines.push(...renderDocumentation(file.span));
  lines.push(`export const ${names.descriptors.file} = $$protobuf_runtime.registerFileDescriptor(${fileDescriptorLiteral(file, context.sourceRetention, includeSourceOptions)} as unknown as $$protobuf_schema.FileDescriptor);`);
  lines.push(`export const ${names.descriptors.schema} = $$protobuf_runtime.defaultRegistry;`);

  for (const extension of file.extensions.values()) {
    const name = names.extensions.get(extension.fullName)!;
    const baseType = renderFieldType(extension.field.type, typeReferences);
    const valueType = extension.field.label === "repeated" ? `${baseType}[]` : baseType;
    lines.push(...renderDocumentation(extension.field.span));
    lines.push(`export const ${name} = ${names.descriptors.file}.extensions.get(${JSON.stringify(extension.fullName)})! as $$protobuf_schema.ExtensionDescriptor<${JSON.stringify(extension.extendee)}, ${valueType}>;`);
  }

  for (const enumeration of wellKnownEnums) lines.push(renderEnum(enumeration, wellKnownTypeNames.get(enumeration.fullName)!, false));
  for (const message of wellKnownMessages) {
    lines.push(renderMessage(message, wellKnownTypeNames.get(message.fullName)!, typeReferences, names.wellKnownOneofs, false));
  }

  for (const enumeration of file.enums.values()) {
    lines.push(renderEnum(enumeration, names.localTypes.get(enumeration.fullName)!, true));
  }
  const localMessages = new Map([...file.messages.keys()].map((fullName) => [fullName, names.localTypes.get(fullName)!]));
  for (const message of file.messages.values()) {
    const name = names.localTypes.get(message.fullName)!;
    lines.push(renderMessage(message, name, typeReferences, names.oneofs, true));
    lines.push(renderMessageApi(message, name, typeReferences, schema.enums,
      fastBinary ? names.descriptors.file : undefined, localMessages));
  }
  if ([...names.localTypes.values()].includes("$globalThis")) {
    lines.push("export { $globalThis as globalThis };");
  }
  for (const service of file.services.values()) {
    const name = names.services.get(service.fullName)!;
    lines.push(...renderDocumentation(service.span));
    lines.push(`export interface ${name} {`);
    for (const method of service.methods) {
      const input = renderFieldType({ message: method.inputType }, typeReferences);
      const output = renderFieldType({ message: method.outputType }, typeReferences);
      const request = method.clientStreaming ? `globalThis.AsyncIterable<${input}>` : input;
      const response = method.serverStreaming ? `globalThis.AsyncIterable<${output}>` : `globalThis.Promise<${output}>`;
      lines.push(...renderDocumentation(method.span, "  "));
      lines.push(`  ${JSON.stringify(lowerCamel(method.name))}(request: ${request}): ${response};`);
    }
    lines.push("}");
  }
  return `${lines.filter((line, index) => line !== "" || lines[index - 1] !== "").join("\n").trimEnd()}\n`;
}

function renderMessageApi(
  message: MessageDescriptor,
  typeName: string,
  typeReferences: ReadonlyMap<string, string>,
  enums: ReadonlyMap<string, EnumDescriptor>,
  fileDescriptorName?: string,
  localMessages: ReadonlyMap<string, string> = new Map(),
): string {
  const fullName = message.fullName;
  const requiredFields = message.fields.filter((field) => field.presence === "required");
  const requiredKeys = requiredFields.map((field) => JSON.stringify(field.propertyName)).join(" | ");
  const initialType = `globalThis.Partial<${typeName}>${requiredKeys.length === 0 ? "" : ` & globalThis.Pick<${typeName}, ${requiredKeys}>`}`;
  const returnType = `${typeName} & { $extensions: $$protobuf_runtime.ExtensionSet<${JSON.stringify(fullName)}> }`;
  const binaryDecode = fileDescriptorName === undefined ? undefined : renderBinaryDecode(message, returnType, fileDescriptorName, enums, localMessages);
  const compactBinaryDecode = fileDescriptorName !== undefined && message.syntax === "proto3"
    ? renderBinaryDecode(message, typeName, fileDescriptorName, enums, localMessages, true) : undefined;
  const binaryEncode = fileDescriptorName === undefined ? undefined : renderBinaryEncode(message, fileDescriptorName, enums, localMessages);
  const checkInitialization = requiredFields.length === 0 ? [] : [`    $$protobuf_runtime.assertInitialized($$protobuf_runtime.defaultRegistry, ${JSON.stringify(fullName)}, value as unknown as { [key: string]: unknown });`];
  const accessors = message.fields.filter((field) => field.presence !== "implicit");
  const accessorSuffixes = presenceAccessorSuffixes(accessors);
  const accessorLines: string[] = [];
  for (const field of accessors) {
    const suffix = accessorSuffixes.get(field.number)!;
    const fieldType = renderFieldType(field.type, typeReferences);
    const getterType = fieldType;
    const reference = `value as unknown as { [key: string]: unknown }`;
    accessorLines.push(
      `  get${suffix}(value: ${typeName}): ${getterType} {`,
      `    return $$protobuf_runtime.getFieldValue($$protobuf_runtime.defaultRegistry, ${JSON.stringify(fullName)}, ${reference}, ${JSON.stringify(field.name)}) as ${getterType};`,
      "  },",
      `  has${suffix}(value: ${typeName}): boolean {`,
      `    return $$protobuf_runtime.hasField($$protobuf_runtime.defaultRegistry, ${JSON.stringify(fullName)}, ${reference}, ${JSON.stringify(field.name)});`,
      "  },",
      `  clear${suffix}(value: ${typeName}): void {`,
      `    $$protobuf_runtime.clearField($$protobuf_runtime.defaultRegistry, ${JSON.stringify(fullName)}, ${reference}, ${JSON.stringify(field.name)});`,
      "  },",
    );
  }
  return [
    ...renderDocumentation(message.span),
    `export const ${typeName} = {`,
    `  create(initial: ${initialType}${requiredFields.length === 0 ? " = {}" : ""}): ${returnType} {`,
    `    const value = $$protobuf_runtime.createMessage($$protobuf_runtime.defaultRegistry, ${JSON.stringify(fullName)}, initial);`,
    ...checkInitialization,
    `    return value as unknown as ${returnType};`,
    "  },",
    `  encode(value: ${typeName}): globalThis.Uint8Array {`,
    ...(binaryEncode === undefined
      ? [`    return $$protobuf_runtime.encodeMessage($$protobuf_runtime.defaultRegistry, ${JSON.stringify(fullName)}, value);`]
      : [`    return $$encode_${typeName}(value, 0);`]),
    "  },",
    `  decode(bytes: globalThis.Uint8Array, options?: $$protobuf_runtime.DecodeOptions): ${typeName} {`,
    ...(binaryDecode === undefined
      ? [`    return $$protobuf_runtime.decodeMessage($$protobuf_runtime.defaultRegistry, ${JSON.stringify(fullName)}, bytes, options) as unknown as ${returnType};`]
      : [
        `    if (options !== undefined && (options.preserveUnknownFields !== undefined || options.checkRequired !== undefined || options.recursionLimit !== undefined || options.maxBytes !== undefined))`,
        `      return $$protobuf_runtime.decodeMessage($$protobuf_runtime.defaultRegistry, ${JSON.stringify(fullName)}, bytes, options) as unknown as ${returnType};`,
        `    if (options?.omitEmptyExtensions ${message.syntax === "proto3" ? "!== false" : "!== undefined"}) {`,
        ...(compactBinaryDecode === undefined
          ? [`      return $$protobuf_runtime.decodeMessage($$protobuf_runtime.defaultRegistry, ${JSON.stringify(fullName)}, bytes, options) as unknown as ${returnType};`]
          : [
            `      const decoded = bytes.length <= $$protobuf_runtime.DEFAULT_MAX_MESSAGE_BYTES`,
            `        ? $$readCompact_${typeName}(new $$protobuf_runtime.BinaryReader(bytes), 0) : undefined;`,
            `      return decoded ?? $$protobuf_runtime.decodeMessage($$protobuf_runtime.defaultRegistry, ${JSON.stringify(fullName)}, bytes, options) as unknown as ${returnType};`,
          ]),
        `    }`,
        `    return $$decode_${typeName}(bytes, 0) ?? $$protobuf_runtime.decodeMessage($$protobuf_runtime.defaultRegistry, ${JSON.stringify(fullName)}, bytes, options) as unknown as ${returnType};`,
      ]),
    "  },",
    `  toJson(value: ${typeName}, options?: $$protobuf_runtime.JsonOptions): $$protobuf_runtime.JsonValue {`,
    ...checkInitialization,
    `    return $$protobuf_runtime.toJson($$protobuf_runtime.defaultRegistry, ${JSON.stringify(fullName)}, value, options);`,
    "  },",
    `  fromJson(value: unknown, options?: $$protobuf_runtime.JsonOptions): ${typeName} {`,
    `    const message = $$protobuf_runtime.fromJson($$protobuf_runtime.defaultRegistry, ${JSON.stringify(fullName)}, value, options);`,
    ...(requiredFields.length === 0 ? [] : [`    $$protobuf_runtime.assertInitialized($$protobuf_runtime.defaultRegistry, ${JSON.stringify(fullName)}, message);`]),
    `    return message as unknown as ${returnType};`,
    "  },",
    ...accessorLines,
    "} as const;",
    ...(fileDescriptorName === undefined ? [] : [
      ...(binaryEncode === undefined ? [] : [
        `function $$encode_${typeName}(value: ${typeName}, depth: number): globalThis.Uint8Array {`,
        `    const writer = $$protobuf_runtime.BinaryWriter.acquire();`,
        `    $$write_${typeName}(writer, value, depth);`,
        `    return writer.finish();`,
        "}",
      ]),
      `function $$write_${typeName}(writer: $$protobuf_runtime.BinaryWriter, value: ${typeName}, depth: number, _checked = false): void {`,
      `    if (depth > 100) throw new $$protobuf_runtime.WireFormatError("Message recursion exceeds 100.");`,
      ...(binaryEncode ?? [`    writer.writeBytes($$protobuf_runtime.encodeMessageAtDepth($$protobuf_runtime.defaultRegistry, ${JSON.stringify(fullName)}, value, depth));`]),
      "}",
      `function $$decode_${typeName}(bytes: globalThis.Uint8Array, depth: number): ${typeName} | undefined {`,
      ...(binaryDecode === undefined ? [`    return undefined;`] : [
        `    if (bytes.length > $$protobuf_runtime.DEFAULT_MAX_MESSAGE_BYTES) return undefined;`,
        `    return $$read_${typeName}(new $$protobuf_runtime.BinaryReader(bytes), depth);`,
      ]),
      "}",
      `function $$read_${typeName}(reader: $$protobuf_runtime.BinaryReader, depth: number): ${typeName} | undefined {`,
      `    if (depth > 100) return undefined;`,
      ...(binaryDecode ?? [`    return undefined;`]),
      "}",
      ...(message.syntax === "proto3" ? [
        `function $$readCompact_${typeName}(reader: $$protobuf_runtime.BinaryReader, depth: number): ${typeName} | undefined {`,
        `    if (depth > 100) return undefined;`,
        ...(compactBinaryDecode ?? [`    return undefined;`]),
        "}",
      ] : []),
    ]),
  ].join("\n");
}

function presenceAccessorSuffixes(fields: readonly FieldDescriptor[]): ReadonlyMap<number, string> {
  const baseNames = fields.map((field) => ({ field, base: capitalize(field.propertyName) }));
  const counts = new Map<string, number>();
  for (const { base } of baseNames) counts.set(base, (counts.get(base) ?? 0) + 1);
  const reserved = new Set(baseNames.map(({ base }) => base));
  const used = new Set<string>();
  const result = new Map<number, string>();
  for (const { field, base } of baseNames) {
    let suffix = counts.get(base) === 1 ? base : `${base}_${field.number}`;
    let disambiguator = 2;
    while (used.has(suffix) || (suffix !== base && reserved.has(suffix))) {
      suffix = `${base}_${field.number}_${disambiguator++}`;
    }
    used.add(suffix);
    result.set(field.number, suffix);
  }
  return result;
}

function renderEnum(
  descriptor: EnumDescriptor,
  typeName: string,
  exported: boolean,
): string {
  const names = [...descriptor.values.entries()];
  const prefix = exported ? "export " : "";
  const constName = exported ? typeName : typeName;
  const entries = names.map(([name, value]) => [
    ...renderDocumentation(descriptor.valueSpans.get(name), "  "),
    `  ${JSON.stringify(name)}: ${value},`,
  ].join("\n")).join("\n");
  const knownValues = [...new Set(names.map(([, value]) => value))];
  const union = knownValues.length === 0 ? "never" : knownValues.join(" | ");
  return [
    ...renderDocumentation(descriptor.span),
    `${prefix}const ${constName} = {`,
    entries,
    `} as const;`,
    ...renderDocumentation(descriptor.span),
    `${prefix}type ${typeName} = ${union}${descriptor.open ? " | (number & {})" : ""};`,
  ].join("\n");
}

function renderMessage(
  descriptor: MessageDescriptor,
  typeName: string,
  typeReferences: ReadonlyMap<string, string>,
  oneofTypeNames: ReadonlyMap<string, string>,
  exported: boolean,
): string {
  const prefix = exported ? "export " : "";
  const memberLines: string[] = [`  $extensions?: $$protobuf_runtime.ExtensionSet<${JSON.stringify(descriptor.fullName)}>;`];
  const oneofTypes: string[] = [];
  const oneofs = new Map<string, FieldDescriptor[]>();
  for (const field of descriptor.fields) {
    if (field.oneof !== undefined) {
      const fields = oneofs.get(field.oneof) ?? [];
      fields.push(field);
      oneofs.set(field.oneof, fields);
      continue;
    }
    const valueType = field.mapKeyType === undefined
      ? field.label === "repeated"
        ? `${renderFieldType(field.type, typeReferences)}[]`
        : renderFieldType(field.type, typeReferences)
      : `{ [key: string]: ${renderFieldType(field.type, typeReferences)} }`;
    memberLines.push(...renderDocumentation(field.span, "  "));
    memberLines.push(`  ${JSON.stringify(field.propertyName)}${field.presence === "explicit" ? "?" : ""}: ${valueType};`);
  }
  for (const [oneofName, fields] of oneofs) {
    const unionName = oneofTypeNames.get(oneofTypeNameKey(descriptor.fullName, oneofName, !exported));
    if (unionName === undefined) throw new Error(`Oneof ${descriptor.fullName}.${oneofName} has no allocated TypeScript name.`);
    const members = fields.map((field) => ({
      field,
      type: `{ case: ${JSON.stringify(field.propertyName)}; value: ${renderFieldType(field.type, typeReferences)} }`,
    }));
    const oneofSpan = descriptor.oneofSpans.get(oneofName);
    memberLines.push(...renderDocumentation(oneofSpan, "  "));
    memberLines.push(`  ${JSON.stringify(fields[0]?.oneofPropertyName ?? toPropertyName(oneofName))}?: ${unionName};`);
    const hasVariantDocumentation = members.some(({ field }) => renderDocumentation(field.span).length > 0);
    oneofTypes.push(hasVariantDocumentation
      ? [
        ...renderDocumentation(oneofSpan),
        `${prefix}type ${unionName} =`,
        ...members.flatMap(({ field, type }) => [
          ...renderDocumentation(field.span, "  "),
          `  | ${type}`,
        ]),
        ";",
      ].join("\n")
      : [
        ...renderDocumentation(oneofSpan),
        `${prefix}type ${unionName} = ${members.map(({ type }) => type).join(" | ")};`,
      ].join("\n"));
  }
  return [
    ...oneofTypes,
    ...renderDocumentation(descriptor.span),
    `${prefix}interface ${typeName} {`,
    ...memberLines,
    "}",
  ].join("\n");
}

function renderDocumentation(span: SourceSpan | undefined, indent = ""): string[] {
  if (span === undefined) return [];
  const sections = [
    ...(span.leadingDetachedComments ?? []),
    span.leadingComments,
    span.trailingComments,
  ].filter((comment): comment is string => comment !== undefined && comment.trim() !== "");
  if (sections.length === 0) return [];
  const body = sections
    .map((section) => section.replace(/\r\n?/g, "\n").trim())
    .join("\n\n")
    .split("\n")
    .map((line) => line.replace(/\*\//g, "*\\/"));
  return [`${indent}/**`, ...body.map((line) => `${indent} *${line === "" ? "" : ` ${line}`}`), `${indent} */`];
}

function renderFieldType(
  type: FieldType,
  typeReferences: ReadonlyMap<string, string>,
): string {
  if (typeof type === "string") {
    switch (type) {
      case "int64": case "uint64": case "sint64": case "fixed64": case "sfixed64": return "bigint";
      case "int32": case "uint32": case "sint32": case "fixed32": case "sfixed32":
      case "float": case "double": return "number";
      case "bool": return "boolean";
      case "string": return "string";
      case "bytes": return "globalThis.Uint8Array";
    }
  }
  const fullName = "message" in type ? type.message : type.enum;
  const resolved = typeReferences.get(fullName);
  if (resolved === undefined) throw new Error(`Type ${JSON.stringify(fullName)} has no TypeScript reference in the generated file.`);
  return resolved;
}

interface ImportedType {
  readonly alias: string;
  readonly file: FileDescriptor;
  readonly typeName: string;
}

interface AllocatedFileNames {
  readonly localTypes: ReadonlyMap<string, string>;
  readonly oneofs: ReadonlyMap<string, string>;
  readonly wellKnownOneofs: ReadonlyMap<string, string>;
  readonly services: ReadonlyMap<string, string>;
  readonly extensions: ReadonlyMap<string, string>;
  readonly descriptors: { readonly file: string; readonly schema: string };
}

function allocateWellKnownTypeNames(fullNames: readonly string[]): Map<string, string> {
  const result = new Map<string, string>();
  const used = new Set<string>();
  for (const fullName of [...new Set(fullNames)].sort(compareText)) {
    result.set(fullName, allocateExportName(`_wkt_${safeTypeName(fullName)}`, used));
  }
  return result;
}

function allocateLocalTypeNames(file: FileDescriptor, wellKnownTypeNames: ReadonlyMap<string, string>): Map<string, string> {
  const used = new Set(wellKnownTypeNames.values());
  const result = new Map<string, string>();
  for (const fullName of [...file.messages.keys(), ...file.enums.keys()].sort(compareText)) {
    result.set(fullName, allocateExportName(localTypeName(file, fullName), used));
  }
  return result;
}

function allocateFileNames(
  file: FileDescriptor,
  context: GenerationContext,
): AllocatedFileNames {
  const { wellKnownTypeNames, wellKnownMessages } = context;
  const used = new Set(wellKnownTypeNames.values());
  const localTypes = localTypeNamesFor(context, file);
  for (const name of localTypes.values()) used.add(name);

  const oneofs = new Map<string, string>();
  for (const message of [...file.messages.values()].sort((left, right) => compareText(left.fullName, right.fullName))) {
    const messageName = localTypes.get(message.fullName)!;
    for (const [oneofName, fields] of message.oneofs) {
      const displayName = fields[0]?.oneofPropertyName ?? fields[0]?.oneof ?? oneofName;
      const preferred = `${messageName}${capitalize(toPropertyName(displayName))}Choice`;
      oneofs.set(oneofTypeNameKey(message.fullName, oneofName), allocateExportName(preferred, used));
    }
  }

  const services = new Map<string, string>();
  for (const service of [...file.services.values()].sort((left, right) => compareText(left.fullName, right.fullName))) {
    services.set(service.fullName, allocateExportName(`${localTypeName(file, service.fullName)}Client`, used));
  }

  const extensions = new Map<string, string>();
  for (const fullName of [...file.extensions.keys()].sort(compareText)) {
    extensions.set(fullName, allocateExportName(extensionConstantName(fullName), used));
  }

  const descriptors = allocateDescriptorExportNames(used);
  const wellKnownOneofs = new Map<string, string>();
  for (const message of wellKnownMessages) {
    const messageName = wellKnownTypeNames.get(message.fullName)!;
    for (const [oneofName, fields] of message.oneofs) {
      const displayName = fields[0]?.oneofPropertyName ?? fields[0]?.oneof ?? oneofName;
      const preferred = `${messageName}${capitalize(toPropertyName(displayName))}Choice`;
      wellKnownOneofs.set(oneofTypeNameKey(message.fullName, oneofName, true), allocateExportName(preferred, used));
    }
  }

  return {
    localTypes,
    oneofs,
    wellKnownOneofs,
    services,
    extensions,
    descriptors,
  };
}

function oneofTypeNameKey(messageFullName: string, oneofName: string, wellKnown = false): string {
  return `${wellKnown ? "well-known" : "local"}\0${messageFullName}\0${oneofName}`;
}

function collectImportedTypes(context: GenerationContext, file: FileDescriptor): Map<string, ImportedType> {
  const referenced = new Set<string>();
  for (const message of file.messages.values()) {
    for (const field of message.fields) {
      if (typeof field.type !== "string") referenced.add("message" in field.type ? field.type.message : field.type.enum);
    }
  }
  for (const extension of file.extensions.values()) {
    if (typeof extension.field.type !== "string") referenced.add("message" in extension.field.type ? extension.field.type.message : extension.field.type.enum);
  }
  for (const service of file.services.values()) {
    for (const method of service.methods) {
      referenced.add(method.inputType);
      referenced.add(method.outputType);
    }
  }
  const result = new Map<string, ImportedType>();
  const { ownersByType } = context;
  for (const fullName of referenced) {
    const owner = ownersByType.get(fullName);
    if (owner === undefined || owner.name === file.name || isWellKnown(owner.name)) continue;
    const localTypes = localTypeNamesFor(context, owner);
    const typeName = localTypes.get(fullName);
    if (typeName === undefined) throw new Error(`Type ${JSON.stringify(fullName)} has no allocated TypeScript name in ${owner.name}.`);
    result.set(fullName, {
      alias: `_dep_${safeTypeName(fullName)}`,
      file: owner,
      typeName,
    });
  }
  return result;
}

function localTypeNamesFor(context: GenerationContext, file: FileDescriptor): ReadonlyMap<string, string> {
  const existing = context.localTypeNamesByFile.get(file);
  if (existing !== undefined) return existing;
  const names = allocateLocalTypeNames(file, context.wellKnownTypeNames);
  context.localTypeNamesByFile.set(file, names);
  return names;
}

function assignImportedAliases(importedTypes: ReadonlyMap<string, ImportedType>): Map<string, ImportedType> {
  const result = new Map<string, ImportedType>();
  const usedAliases = new Set<string>();
  for (const [fullName, imported] of [...importedTypes].sort(([left], [right]) => compareText(left, right))) {
    const base = `$$protobuf_dep_${safeTypeName(fullName)}`;
    let alias = base;
    let suffix = 2;
    while (usedAliases.has(alias)) alias = `${base}__${suffix++}`;
    usedAliases.add(alias);
    result.set(fullName, { ...imported, alias });
  }
  return result;
}

function dependencyClosure(schema: SchemaDescriptor, file: FileDescriptor): FileDescriptor[] {
  const dependencies = new Map<string, FileDescriptor>();
  const pending = [file];
  while (pending.length > 0) {
    const current = pending.pop()!;
    for (const imported of current.imports) {
      if (imported.modifier === "option") continue;
      const dependency = maybeFindFile(schema, imported.path);
      if (dependency === undefined) continue;
      if (dependency.name === file.name || dependencies.has(dependency.name)) continue;
      dependencies.set(dependency.name, dependency);
      pending.push(dependency);
    }
  }
  return [...dependencies.values()].sort((left, right) => compareText(left.name, right.name));
}

function findFile(schema: SchemaDescriptor, name: string): FileDescriptor {
  const file = maybeFindFile(schema, name);
  if (file !== undefined) return file;
  throw new Error(`File ${JSON.stringify(name)} is not present in the compiled schema.`);
}

function maybeFindFile(schema: SchemaDescriptor, name: string): FileDescriptor | undefined {
  const normalized = normalizeFileName(name);
  const direct = schema.files.get(normalized);
  if (direct !== undefined) return direct;
  for (const file of schema.files.values()) if (normalizeFileName(file.name) === normalized) return file;
  return undefined;
}

function localTypeName(file: FileDescriptor, fullName: string): string {
  const prefix = file.packageName === undefined ? "" : `${file.packageName}.`;
  if (prefix !== "" && !fullName.startsWith(prefix)) throw new Error(`Type ${fullName} does not belong to ${file.name}.`);
  return safeTypeName(prefix === "" ? fullName : fullName.slice(prefix.length));
}

function extensionConstantName(fullName: string): string {
  return `extension_${safeTypeName(fullName)}`;
}

function allocateDescriptorExportNames(used: Set<string>): { readonly file: string; readonly schema: string } {
  const fileName = allocateExportName("protobufFileDescriptor", used);
  const schemaName = allocateExportName("protobufSchema", used);
  return { file: fileName, schema: schemaName };
}

function allocateExportName(base: string, used: Set<string>): string {
  let name = base;
  let suffix = 2;
  while (used.has(name)) name = `${base}_${suffix++}`;
  used.add(name);
  return name;
}

function safeTypeName(name: string): string {
  return name.split(".").map((part) => {
    const identifier = part.replace(/[^A-Za-z0-9_$]/g, "_");
    return typescriptReservedIdentifiers.has(identifier) ? `$${identifier}` : identifier;
  }).join("_");
}

function toPropertyName(name: string): string {
  return name.replace(/_([a-zA-Z0-9])/g, (_, character: string) => character.toUpperCase());
}

function capitalize(value: string): string {
  return value.length === 0 ? value : value[0]!.toUpperCase() + value.slice(1);
}

function lowerCamel(value: string): string {
  return value.length === 0 ? value : value[0]!.toLowerCase() + value.slice(1);
}

function generatedFileName(protoFile: string, suffix: string): string {
  return protoFile.endsWith(".proto") ? `${protoFile.slice(0, -".proto".length)}${suffix}` : `${protoFile}${suffix}`;
}

function moduleSpecifier(fromProto: string, toProto: string, suffix: string): string {
  const fromOutput = generatedFileName(fromProto, suffix);
  const toSourceOutput = generatedFileName(toProto, suffix);
  validateGeneratedFileName(fromOutput);
  validateGeneratedFileName(toSourceOutput);
  const toOutput = toSourceOutput.replace(/\.ts$/, ".js");
  const fromDirectory = fromOutput.split("/").slice(0, -1);
  const targetParts = toOutput.split("/");
  while (fromDirectory.length > 0 && targetParts.length > 0 && fromDirectory[0] === targetParts[0]) {
    fromDirectory.shift();
    targetParts.shift();
  }
  const relative = [...fromDirectory.map(() => ".."), ...targetParts].join("/");
  return relative.startsWith(".") ? relative : `./${relative}`;
}

function validateOutputSuffix(suffix: string): void {
  if (!suffix.endsWith(".ts") || suffix.includes("/") || suffix.includes("\\") || suffix.includes("\0")) {
    throw new Error("The output suffix must be a file suffix such as _pb.ts.");
  }
}

function validateGeneratedFileName(name: string): void {
  const components = name.split("/");
  if (name === ""
    || name.startsWith("/")
    || /^[A-Za-z]:/.test(name)
    || name.includes("\\")
    || name.includes("\0")
    || components.some((component) => component === "" || component === "." || component === "..")) {
    throw new Error(`Generated file name ${JSON.stringify(name)} must be relative and cannot contain empty, ".", or ".." path components.`);
  }
}

function normalizeFileName(name: string): string {
  const parts: string[] = [];
  for (const part of name.replace(/\\/g, "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

function isWellKnown(name: string): boolean {
  return normalizeFileName(name).startsWith("google/protobuf/");
}


interface RetentionField {
  readonly name: string;
  readonly number: number;
  readonly type: FieldType;
  readonly group?: boolean;
  readonly sourceRetention: boolean;
}

interface SourceRetentionIndex {
  readonly fieldsByMessage: ReadonlyMap<string, ReadonlyMap<number, RetentionField>>;
  readonly fieldsByName: ReadonlyMap<string, ReadonlyMap<string, RetentionField>>;
}

function buildSourceRetentionIndex(schema: SchemaDescriptor): SourceRetentionIndex {
  const fieldsByMessage = new Map<string, Map<number, RetentionField>>();
  const fieldsByName = new Map<string, Map<string, RetentionField>>();
  const addField = (messageName: string, field: FieldDescriptor, extensionName?: string): void => {
    const key = normalizeProtoName(messageName);
    const byNumber = fieldsByMessage.get(key) ?? new Map<number, RetentionField>();
    const byName = fieldsByName.get(key) ?? new Map<string, RetentionField>();
    const retention: RetentionField = {
      name: field.name,
      number: field.number,
      type: field.type,
      ...(field.group === undefined ? {} : { group: field.group }),
      sourceRetention: hasSourceRetention(field.options),
    };
    byNumber.set(field.number, retention);
    byName.set(field.name, retention);
    if (extensionName !== undefined) byName.set(normalizeProtoName(extensionName), retention);
    fieldsByMessage.set(key, byNumber);
    fieldsByName.set(key, byName);
  };
  for (const message of schema.messages.values()) {
    for (const field of message.fields) addField(message.fullName, field);
  }
  for (const extension of schema.extensions.values()) {
    addField(extension.extendee, extension.field, extension.fullName);
  }
  return { fieldsByMessage, fieldsByName };
}

function hasSourceRetention(options: readonly import("../schema.js").ProtoOption[]): boolean {
  const retention = options.find((option) => option.name === "retention");
  if (retention === undefined) return false;
  if (retention.value === 2) return true;
  if (typeof retention.value === "string") return retention.value === "RETENTION_SOURCE";
  if (typeof retention.value === "object" && retention.value !== null && "identifier" in retention.value) {
    return retention.value.identifier === "RETENTION_SOURCE";
  }
  return false;
}

function normalizeProtoName(name: string): string {
  return name.startsWith(".") ? name.slice(1) : name;
}

function optionRootName(name: string): string | undefined {
  const open = name.indexOf("(");
  if (open < 0) return undefined;
  const close = name.indexOf(")", open + 1);
  return close < 0 ? undefined : normalizeProtoName(name.slice(open + 1, close));
}

function aggregateFieldName(name: string): string {
  const value = name.startsWith("[") && name.endsWith("]") ? name.slice(1, -1) : name;
  return normalizeProtoName(value);
}

function isProtoAggregate(value: ProtoConstant): value is ProtoAggregate {
  return typeof value === "object"
    && value !== null
    && !(value instanceof Uint8Array)
    && !Array.isArray(value)
    && "entries" in value;
}

function messageType(field: RetentionField | undefined): string | undefined {
  return field !== undefined && typeof field.type === "object" && "message" in field.type
    ? field.type.message
    : undefined;
}

function filterConstant(value: ProtoConstant, typeName: string, index: SourceRetentionIndex): ProtoConstant {
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return value.map((item) => filterConstant(item, typeName, index));
  if (!isProtoAggregate(value)) return value;
  const fields = index.fieldsByName.get(normalizeProtoName(typeName));
  const entries = value.entries.flatMap((entry) => {
    const field = fields?.get(aggregateFieldName(entry.name));
    if (field?.sourceRetention) return [];
    const nestedType = messageType(field);
    return [{
      ...entry,
      value: nestedType === undefined ? entry.value : filterConstant(entry.value, nestedType, index),
    }];
  });
  return { entries };
}

function filterRuntimeOptions(
  options: readonly import("../schema.js").ProtoOption[],
  typeName: string,
  index: SourceRetentionIndex,
): readonly import("../schema.js").ProtoOption[] {
  const fields = index.fieldsByName.get(normalizeProtoName(typeName));
  const result: import("../schema.js").ProtoOption[] = [];
  for (const option of options) {
    const rootName = optionRootName(option.name);
    const optionField = rootName === undefined ? undefined : fields?.get(rootName);
    if (optionField?.sourceRetention) continue;

    let value = option.value;
    const nestedType = messageType(optionField);
    if (rootName !== undefined && nestedType !== undefined) value = filterConstant(value, nestedType, index);

    let rawOptionsBytes = option.rawOptionsBytes;
    if (rawOptionsBytes !== undefined) {
      const filtered = filterOptionsWire(rawOptionsBytes, typeName, index);
      if (filtered.length === 0 && rawOptionsBytes.length > 0) continue;
      rawOptionsBytes = filtered;
    }

    let rawFeatureSet = option.rawFeatureSet;
    if (rawFeatureSet !== undefined) {
      const sourceBytes = hexToBytes(rawFeatureSet);
      const filtered = filterOptionsWire(sourceBytes, "google.protobuf.FeatureSet", index);
      if (filtered.length === 0 && sourceBytes.length > 0) continue;
      rawFeatureSet = bytesToHex(filtered);
    }

    result.push({
      ...option,
      value,
      ...(rawOptionsBytes === undefined ? {} : { rawOptionsBytes }),
      ...(rawFeatureSet === undefined ? {} : { rawFeatureSet }),
    });
  }
  return result;
}

function filterOptionsWire(bytes: Uint8Array, typeName: string, index: SourceRetentionIndex, depth = 0): Uint8Array {
  if (depth > 100) throw new Error("Option message nesting exceeds 100.");
  const fields = index.fieldsByMessage.get(normalizeProtoName(typeName));
  const state = { offset: 0 };
  const parts: Uint8Array[] = [];
  let changed = false;
  while (state.offset < bytes.length) {
    const start = state.offset;
    const tag = readWireVarint(bytes, state);
    const tagEnd = state.offset;
    const number = Number(tag >> 3n);
    const wireType = Number(tag & 7n);
    if (number < 1 || number > 536870911 || wireType > 5 || wireType === 4) {
      throw new Error("Option message contains an invalid field tag.");
    }
    const field = fields?.get(number);
    if (wireType === 0) {
      readWireVarint(bytes, state);
      if (field?.sourceRetention) changed = true;
      else parts.push(bytes.slice(start, state.offset));
      continue;
    }
    if (wireType === 1 || wireType === 5) {
      advanceWireBytes(bytes, state, wireType === 1 ? 8 : 4);
      if (field?.sourceRetention) changed = true;
      else parts.push(bytes.slice(start, state.offset));
      continue;
    }
    if (wireType === 2) {
      const length = readWireVarint(bytes, state);
      if (length > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Option message field is too large.");
      const valueStart = state.offset;
      const valueEnd = valueStart + Number(length);
      if (valueEnd > bytes.length) throw new Error("Option message contains a truncated field.");
      state.offset = valueEnd;
      if (field?.sourceRetention) {
        changed = true;
        continue;
      }
      const nestedType = messageType(field);
      if (nestedType !== undefined) {
        const nested = filterOptionsWire(bytes.subarray(valueStart, valueEnd), nestedType, index, depth + 1);
        if (nested !== bytes.subarray(valueStart, valueEnd) && !equalBytes(nested, bytes.subarray(valueStart, valueEnd))) {
          parts.push(bytes.slice(start, tagEnd), encodeWireVarint(BigInt(nested.length)), nested);
          changed = true;
          continue;
        }
      }
      parts.push(bytes.slice(start, state.offset));
      continue;
    }
    const valueStart = state.offset;
    const valueEnd = skipWireGroup(bytes, state, number, depth + 1);
    if (field?.sourceRetention) {
      changed = true;
      continue;
    }
    const nestedType = field?.group ? messageType(field) : undefined;
    if (nestedType !== undefined) {
      const nested = filterOptionsWire(bytes.subarray(valueStart, valueEnd), nestedType, index, depth + 1);
      const original = bytes.subarray(valueStart, valueEnd);
      if (!equalBytes(nested, original)) {
        parts.push(bytes.slice(start, valueStart), nested, bytes.slice(valueEnd, state.offset));
        changed = true;
        continue;
      }
    }
    parts.push(bytes.slice(start, state.offset));
  }
  return changed ? concatenateBytes(parts) : bytes;
}

function readWireVarint(bytes: Uint8Array, state: { offset: number }): bigint {
  let value = 0n;
  for (let index = 0; index < 9; index++) {
    if (state.offset >= bytes.length) throw new Error("Option message contains a truncated varint.");
    const byte = bytes[state.offset++]!;
    value |= BigInt(byte & 127) << BigInt(index * 7);
    if (byte < 128) return value;
  }
  if (state.offset >= bytes.length) throw new Error("Option message contains a truncated varint.");
  const finalByte = bytes[state.offset++]!;
  if (finalByte > 1) throw new Error("Option message varint exceeds 64 bits.");
  return value | (BigInt(finalByte) << 63n);
}

function advanceWireBytes(bytes: Uint8Array, state: { offset: number }, count: number): void {
  state.offset += count;
  if (state.offset > bytes.length) throw new Error("Option message contains a truncated field.");
}

function skipWireGroup(bytes: Uint8Array, state: { offset: number }, groupNumber: number, depth: number): number {
  if (depth > 100) throw new Error("Option group nesting exceeds 100.");
  while (state.offset < bytes.length) {
    const fieldStart = state.offset;
    const tag = readWireVarint(bytes, state);
    const number = Number(tag >> 3n);
    const wireType = Number(tag & 7n);
    if (number < 1 || number > 536870911 || wireType > 5) {
      throw new Error("Option group contains an invalid field tag.");
    }
    if (wireType === 4) {
      if (number !== groupNumber) throw new Error("Option group end tag does not match.");
      return fieldStart;
    }
    if (wireType === 0) readWireVarint(bytes, state);
    else if (wireType === 1) advanceWireBytes(bytes, state, 8);
    else if (wireType === 2) {
      const length = readWireVarint(bytes, state);
      if (length > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Option group field is too large.");
      advanceWireBytes(bytes, state, Number(length));
    } else if (wireType === 3) skipWireGroup(bytes, state, number, depth + 1);
    else if (wireType === 5) advanceWireBytes(bytes, state, 4);
  }
  throw new Error("Option group is unterminated.");
}

function encodeWireVarint(value: bigint): Uint8Array {
  const bytes: number[] = [];
  let remaining = value;
  while (remaining > 127n) {
    bytes.push(Number((remaining & 127n) | 128n));
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return Uint8Array.from(bytes);
}

function concatenateBytes(parts: readonly Uint8Array[]): Uint8Array {
  const output = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

function hexToBytes(value: string): Uint8Array {
  if (value.length % 2 !== 0 || /[^0-9a-f]/i.test(value)) throw new Error("Feature set has invalid hexadecimal data.");
  const bytes = new Uint8Array(value.length / 2);
  for (let index = 0; index < bytes.length; index++) bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

function bytesToHex(value: Uint8Array): string {
  return Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fileDescriptorLiteral(
  file: FileDescriptor,
  index: SourceRetentionIndex,
  includeSourceOptions: boolean,
): string {
  return sourceLiteral(includeSourceOptions ? file : projectRuntimeFileDescriptor(file, index));
}

function projectRuntimeFileDescriptor(file: FileDescriptor, index: SourceRetentionIndex): unknown {
  const messages = new Map<string, unknown>();
  for (const [name, message] of file.messages) messages.set(name, projectRuntimeMessage(message, index));
  const enums = new Map<string, unknown>();
  for (const [name, enumeration] of file.enums) enums.set(name, projectRuntimeEnum(enumeration, index));
  const services = new Map<string, unknown>();
  for (const [name, service] of file.services) services.set(name, {
    ...service,
    options: filterRuntimeOptions(service.options, "google.protobuf.ServiceOptions", index),
    methods: service.methods.map((method) => ({
      ...method,
      options: filterRuntimeOptions(method.options, "google.protobuf.MethodOptions", index),
    })),
  });
  const extensions = new Map<string, unknown>();
  for (const [name, extension] of file.extensions) {
    extensions.set(name, { ...extension, field: projectRuntimeField(extension.field, index) });
  }
  return {
    ...file,
    options: filterRuntimeOptions(file.options, "google.protobuf.FileOptions", index),
    messages,
    enums,
    services,
    extensions,
  };
}

function projectRuntimeMessage(message: import("../schema.js").MessageDescriptor, index: SourceRetentionIndex): unknown {
  const fieldsByNumber = new Map<number, FieldDescriptor>();
  const projectField = (field: FieldDescriptor): FieldDescriptor => {
    const existing = fieldsByNumber.get(field.number);
    if (existing !== undefined) return existing;
    const projected: FieldDescriptor = {
      ...field,
      options: filterRuntimeOptions(field.options, "google.protobuf.FieldOptions", index),
    };
    fieldsByNumber.set(field.number, projected);
    return projected;
  };
  const fields = message.fields.map(projectField);
  const fieldsByName = new Map([...message.fieldsByName].map(([name, field]) => [name, projectField(field)]));
  const fieldsByPropertyName = new Map([...message.fieldsByPropertyName].map(([name, field]) => [name, projectField(field)]));
  const fieldsByNumberMap = new Map([...message.fieldsByNumber].map(([number, field]) => [number, projectField(field)]));
  const oneofs = new Map([...message.oneofs].map(([name, values]) => [name, values.map(projectField)]));
  const oneofOptions = new Map([...message.oneofOptions].map(([name, options]) => [
    name,
    filterRuntimeOptions(options, "google.protobuf.OneofOptions", index),
  ]));
  const extensionRanges = message.extensionRanges.map((range) => {
    const projected: Record<string, unknown> = {
      ...range,
      options: filterRuntimeOptions(range.options, "google.protobuf.ExtensionRangeOptions", index),
    };
    delete projected.verification;
    delete projected.declarations;
    return projected;
  });
  return {
    ...message,
    fields,
    fieldsByName,
    fieldsByPropertyName,
    fieldsByNumber: fieldsByNumberMap,
    oneofs,
    oneofOptions,
    extensionRanges,
    options: filterRuntimeOptions(message.options, "google.protobuf.MessageOptions", index),
  };
}

function projectRuntimeField(field: FieldDescriptor, index: SourceRetentionIndex): FieldDescriptor {
  return {
    ...field,
    options: filterRuntimeOptions(field.options, "google.protobuf.FieldOptions", index),
  };
}

function projectRuntimeEnum(enumeration: EnumDescriptor, index: SourceRetentionIndex): unknown {
  const valueOptions = new Map([...enumeration.valueOptions].map(([name, options]) => [
    name,
    filterRuntimeOptions(options, "google.protobuf.EnumValueOptions", index),
  ]));
  return {
    ...enumeration,
    options: filterRuntimeOptions(enumeration.options, "google.protobuf.EnumOptions", index),
    valueOptions,
  };
}

function sourceLiteral(value: unknown): string {
  const references = new WeakMap<object, number>();
  const count = (item: unknown): void => {
    if (item === null || typeof item !== "object") return;
    const previous = references.get(item) ?? 0;
    references.set(item, previous + 1);
    if (previous > 0 || item instanceof Uint8Array) return;
    if (item instanceof Map) {
      for (const [key, entry] of item) { count(key); count(entry); }
    } else if (Array.isArray(item)) {
      for (const entry of item) count(entry);
    } else {
      for (const entry of Object.values(item)) count(entry);
    }
  };
  count(value);

  const names = new WeakMap<object, string>();
  const building = new WeakSet<object>();
  const declarations: string[] = [];
  let nextName = 0;
  const render = (item: unknown, depth: number, expand = false, compact = false): string => {
    if (item !== null && typeof item === "object" && (references.get(item) ?? 0) > 1 && !expand) {
      if (building.has(item)) throw new Error("Cannot emit a cyclic TypeScript descriptor.");
      const existing = names.get(item);
      if (existing !== undefined) return existing;
      const name = `$descriptor${nextName++}`;
      names.set(item, name);
      building.add(item);
      const literal = render(item, 0, true, true);
      building.delete(item);
      declarations.push(`  const ${name} = ${literal};`);
      return name;
    }
    const indent = "  ".repeat(depth);
    if (item === null) return "null";
    if (item === undefined) return "undefined";
    if (typeof item === "string") return JSON.stringify(item);
    if (item instanceof Uint8Array) return `new globalThis.Uint8Array([${Array.from(item).join(", ")}])`;
    if (typeof item === "boolean") return item ? "true" : "false";
    if (typeof item === "bigint") return `${item}n`;
    if (typeof item === "number") {
      if (Number.isNaN(item)) return "globalThis.Number.NaN";
      if (item === Infinity) return "globalThis.Number.POSITIVE_INFINITY";
      if (item === -Infinity) return "globalThis.Number.NEGATIVE_INFINITY";
      return Object.is(item, -0) ? "-0" : String(item);
    }
    if (item instanceof Map) return `new globalThis.Map<unknown, unknown>(${render([...item.entries()], depth, false, compact)})`;
    if (Array.isArray(item)) {
      if (item.length === 0) return "[]";
      if (compact) return `[${item.map((entry) => render(entry, depth, false, true)).join(", ")}]`;
      return `[\n${item.map((entry) => `${indent}  ${render(entry, depth + 1)}`).join(",\n")}\n${indent}]`;
    }
    if (typeof item === "object") {
      const entries = Object.entries(item as Record<string, unknown>);
      if (entries.length === 0) return "{}";
      if (compact) return `{ ${entries.map(([key, entry]) => `${JSON.stringify(key)}: ${render(entry, depth, false, true)}`).join(", ")} }`;
      return `{\n${entries.map(([key, entry]) => `${indent}  ${JSON.stringify(key)}: ${render(entry, depth + 1)}`).join(",\n")}\n${indent}}`;
    }
    throw new Error(`Cannot emit a TypeScript literal for ${typeof item}.`);
  };
  const literal = render(value, 0);
  return declarations.length === 0 ? literal : `(() => {\n${declarations.join("\n")}\n  return ${literal};\n})()`;
}
