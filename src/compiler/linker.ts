import { ProtoDiagnostic } from "./diagnostic.js";
import { validateOptions } from "./options.js";
import { isClosedEnum, joinName, normalizeFileName, scalarTypes, SymbolTable, visitExtends, type SymbolEntry } from "./symbols.js";
import { includeWellKnownImports } from "./well-known.js";
import type {
  EnumDescriptor,
  FieldDescriptor,
  FieldType,
  FileDescriptor,
  MessageDescriptor,
  ProtoConstant,
  ProtoEnum,
  ProtoExtend,
  ProtoFile,
  ProtoMessage,
  ProtoOption,
  ProtoField,
  ProtoService,
  ScalarType,
  SchemaDescriptor,
  ServiceDescriptor,
  SourceSpan,
  ExtensionDescriptor,
} from "../schema.js";

const packableTypes: ReadonlySet<string> = new Set<ScalarType>([
  "double", "float", "int32", "int64", "uint32", "uint64", "sint32", "sint64",
  "fixed32", "fixed64", "sfixed32", "sfixed64", "bool",
]);

const maxFieldNumber = 536_870_911;
const maxMessageSetExtensionNumber = 2_147_483_646;
const firstForbiddenFieldNumber = 19_000;
const lastForbiddenFieldNumber = 19_999;

const descriptorOptionMessages = new Set([
  "google.protobuf.FileOptions", "google.protobuf.MessageOptions", "google.protobuf.FieldOptions",
  "google.protobuf.OneofOptions", "google.protobuf.EnumOptions", "google.protobuf.EnumValueOptions",
  "google.protobuf.ServiceOptions", "google.protobuf.MethodOptions", "google.protobuf.ExtensionRangeOptions",
]);

export class ProtoCompileError extends Error {
  readonly name = "ProtoCompileError";

  constructor(readonly diagnostics: readonly ProtoDiagnostic[]) {
    super(diagnostics.map((diagnostic) => diagnostic.message).join("\n"));
  }
}

export function compileProtoFiles(files: readonly ProtoFile[]): SchemaDescriptor {
  return compileProtoFilesWithDiagnostics(files).schema;
}

export interface ProtoCompileResult {
  readonly schema: SchemaDescriptor;
  readonly warnings: readonly ProtoDiagnostic[];
}

export function compileProtoFilesWithDiagnostics(files: readonly ProtoFile[]): ProtoCompileResult {
  const sourceFiles = includeWellKnownImports(files);
  const diagnostics: ProtoDiagnostic[] = [];
  const symbols = new SymbolTable();
  const { filesByName } = symbols;

  for (const file of sourceFiles) {
    const normalizedName = normalizeFileName(file.sourceName);
    const previous = filesByName.get(normalizedName);
    if (previous !== undefined) {
      diagnostics.push(issue(file, "duplicate-symbol", `File ${JSON.stringify(file.sourceName)} was provided more than once.`));
      continue;
    }
    filesByName.set(normalizedName, file);
    collectFileSymbols(file, symbols, diagnostics);
  }
  for (const file of filesByName.values()) symbols.addMembers(file);
  symbols.checkPackages(filesByName.values());
  for (const conflict of symbols.conflicts) {
    const where = conflict.previous === conflict.file ? "" : ` in file ${JSON.stringify(conflict.previous.sourceName)}`;
    diagnostics.push(issue(
      conflict.file,
      "duplicate-symbol",
      conflict.isPackage
        ? `${JSON.stringify(conflict.fullName)} is already defined (as something other than a package)${where}.`
        : `${JSON.stringify(conflict.fullName)} is already defined${where}. Enum values are siblings of their type, not children of it.`,
      conflict.location,
    ));
  }
  validateImportCycles(filesByName, diagnostics);

  for (const entry of symbols.values()) {
    if (entry.kind === "message") {
      validateMessage(entry.declaration as ProtoMessage, entry, symbols, diagnostics);
    } else if (entry.kind === "enum") {
      validateEnum(entry.declaration as ProtoEnum, entry, symbols, diagnostics);
    } else {
      validateService(entry.declaration as ProtoService, entry, symbols, diagnostics);
    }
  }

  const extensionNames = new Map<string, string>();
  const extensionNumbers = new Map<string, string>();
  for (const file of sourceFiles) {
    validateFile(file, filesByName, diagnostics);
    validateExtensions(file, symbols, diagnostics, extensionNames, extensionNumbers);
  }
  const reported = new Set(diagnostics.filter((item) => item.severity === "error").map(locationKey));
  validateOptions(filesByName.values(), symbols, (file, message, location, severity) => {
    const diagnostic = issue(file, "invalid-option", message, location, severity);
    if (severity === "warning" || !reported.has(locationKey(diagnostic))) diagnostics.push(diagnostic);
  });
  const errors = diagnostics.filter((diagnostic) => diagnostic.severity === "error");
  if (errors.length > 0) throw new ProtoCompileError(errors);

  const messages = new Map<string, MessageDescriptor>();
  const enums = new Map<string, EnumDescriptor>();
  const services = new Map<string, ServiceDescriptor>();
  const descriptorsByFile = new Map<string, {
    messages: Map<string, MessageDescriptor>;
    enums: Map<string, EnumDescriptor>;
    services: Map<string, ServiceDescriptor>;
    extensions: Map<string, ExtensionDescriptor>;
  }>();

  for (const [fullName, entry] of symbols) {
    if (entry.kind === "message") {
      const descriptor = describeMessage(entry.declaration as ProtoMessage, entry, symbols);
      messages.set(fullName, descriptor);
      const fileEntry = getFileDescriptors(descriptorsByFile, entry.file.sourceName);
      fileEntry.messages.set(fullName, descriptor);
    } else if (entry.kind === "enum") {
      const descriptor = describeEnum(entry.declaration as ProtoEnum, entry);
      enums.set(fullName, descriptor);
      const fileEntry = getFileDescriptors(descriptorsByFile, entry.file.sourceName);
      fileEntry.enums.set(fullName, descriptor);
    } else {
      const descriptor = describeService(entry.declaration as ProtoService, entry, symbols);
      services.set(fullName, descriptor);
      const fileEntry = getFileDescriptors(descriptorsByFile, entry.file.sourceName);
      fileEntry.services.set(fullName, descriptor);
    }
  }

  const extensions = new Map<string, ExtensionDescriptor>();
  for (const file of sourceFiles) {
    visitExtends(file.declarations, file.packageName ?? "", (extension, scope) => {
      const target = symbols.resolveType(extension.extendee, scope, file)!;
      const fileDescriptors = getFileDescriptors(descriptorsByFile, file.sourceName);
      for (const field of extension.fields) {
        const fullName = joinName(scope, field.name);
        const descriptor: ExtensionDescriptor = {
          fullName,
          extendee: target.fullName,
          field: describeField(field, file, scope, symbols),
          fileName: file.sourceName,
        };
        extensions.set(fullName, descriptor);
        fileDescriptors.extensions.set(fullName, descriptor);
      }
    });
  }

  const fileDescriptors = new Map<string, FileDescriptor>();
  for (const file of sourceFiles) {
    const contents = getFileDescriptors(descriptorsByFile, file.sourceName);
    fileDescriptors.set(file.sourceName, {
      name: file.sourceName,
      ...(file.packageName === undefined ? {} : { packageName: file.packageName }),
      syntax: file.syntax,
      ...(file.edition === undefined ? {} : { edition: file.edition }),
      imports: file.imports,
      options: file.options,
      span: file.span,
      messages: contents.messages,
      enums: contents.enums,
      services: contents.services,
      extensions: contents.extensions,
    });
  }

  return {
    schema: { files: fileDescriptors, messages, enums, services, extensions },
    warnings: diagnostics.filter((diagnostic) => diagnostic.severity === "warning"),
  };
}

function collectFileSymbols(
  file: ProtoFile,
  symbols: SymbolTable,
  diagnostics: ProtoDiagnostic[],
): void {
  const packageName = file.packageName ?? "";
  const add = (
    declaration: ProtoMessage | ProtoEnum | ProtoService,
    kind: SymbolEntry["kind"],
    parentName: string,
  ): void => {
    const fullName = joinName(parentName, declaration.name);
    const previous = symbols.get(fullName);
    if (previous !== undefined) {
      diagnostics.push(issue(file, "duplicate-symbol", `Symbol ${JSON.stringify(fullName)} is declared more than once.`, declaration.span.start));
      return;
    }
    symbols.set(fullName, { kind, fullName, file, declaration, parentName });
    if (kind === "message") {
      const message = declaration as ProtoMessage;
      for (const nested of message.messages) add(nested, "message", fullName);
      for (const nested of message.enums) add(nested, "enum", fullName);
      for (const extension of message.extends) {
        for (const group of extension.groups ?? []) add(group, "message", fullName);
      }
    }
  };

  for (const declaration of file.declarations) {
    if (declaration.kind === "message" || declaration.kind === "enum" || declaration.kind === "service") {
      add(declaration, declaration.kind, packageName);
    } else if (declaration.kind === "extend") {
      for (const group of declaration.groups ?? []) add(group, "message", packageName);
    }
  }
}

function validateFile(file: ProtoFile, filesByName: ReadonlyMap<string, ProtoFile>, diagnostics: ProtoDiagnostic[]): void {
  validateFeatureOptionScopes(file.options, "file", file, file.span.start, diagnostics);
  if (file.packageName !== undefined && namingStyle(file, []) !== "STYLE_LEGACY") {
    const problem = /[^a-z0-9_.]/.test(file.packageName) ? "should be lower_snake_case"
      : !/^[a-z]/.test(file.packageName) ? "should begin with a lower case letter"
        : /_(?:_|\d|\.|$)/.test(file.packageName) ? "contains style violating underscores"
          : undefined;
    if (problem !== undefined) {
      diagnostics.push(issue(file, "invalid-declaration", `Package name ${file.packageName} ${problem} (features.enforce_naming_style = STYLE_LEGACY can be used to opt out of this check).`));
    }
  }
  if (file.syntax === "editions") {
    if (findFeature(file.options, "field_presence") === "LEGACY_REQUIRED") {
      diagnostics.push(issue(file, "invalid-option", "Required presence can't be specified by default."));
    }
    const javaUtf8 = lastOption(file.options, "java_string_check_utf8");
    if (javaUtf8?.value === true) {
      diagnostics.push(issue(file, "invalid-option", "File option java_string_check_utf8 is not allowed under editions. Use the (pb.java).utf8_validation feature to control this behavior.", javaUtf8.span.start));
    }
  }
  if (!isLiteFile(file)) {
    const lite = file.imports.find((item) => {
      const target = filesByName.get(normalizeFileName(item.path));
      return target !== undefined && isLiteFile(target);
    });
    if (lite !== undefined) {
      diagnostics.push(issue(file, "invalid-declaration", `Files that do not use optimize_for = LITE_RUNTIME cannot import files which do use this option. This file is not lite, but it imports ${JSON.stringify(lite.path)} which is.`, lite.span.start));
    }
  }
  const importedPaths = new Set<string>();
  for (const imported of file.imports) {
    if (importedPaths.has(imported.path)) diagnostics.push(issue(file, "invalid-declaration", `Import ${JSON.stringify(imported.path)} was listed twice.`, imported.span.start));
    importedPaths.add(imported.path);
  }
  const optionImports = file.imports.filter((item) => item.modifier === "option");
  let sawOptionImport = false;
  for (const item of file.imports) {
    if (item.modifier === "option") sawOptionImport = true;
    else if (sawOptionImport) {
      diagnostics.push(issue(file, "invalid-declaration", "`import option` declarations follow regular imports.", item.span.start));
    }
  }
  if (optionImports.length > 0 && (file.edition ?? 0) < 2024) {
    diagnostics.push(issue(file, "invalid-declaration", "`import option` requires Edition 2024 or later.", optionImports[0]!.span.start));
  }
  for (const imported of file.imports) {
    if (imported.modifier === "option") continue;
    const importedFile = filesByName.get(normalizeFileName(imported.path));
    if (importedFile === undefined && imported.modifier !== "weak") {
      diagnostics.push(issue(file, "invalid-declaration", `Imported file ${JSON.stringify(imported.path)} was not provided.`, imported.span.start));
    }
  }
}

function validateMessage(
  message: ProtoMessage,
  entry: SymbolEntry,
  symbols: SymbolTable,
  diagnostics: ProtoDiagnostic[],
): void {
  const fieldNames = new Set<string>();
  const fieldNumbers = new Set<number>();
  const declaredNames = new Set<string>();
  const addName = (name: string, location: typeof message.span.start, description: string): void => {
    if (declaredNames.has(name)) {
      diagnostics.push(issue(entry.file, "duplicate-symbol", `${description} ${JSON.stringify(name)} conflicts with another declaration in ${entry.fullName}.`, location));
    } else {
      declaredNames.add(name);
    }
  };

  for (const nested of [...message.messages, ...message.enums]) {
    addName(nested.name, nested.span.start, "Nested type");
  }
  validateFeatureOptionScopes(message.options, "message", entry.file, message.span.start, diagnostics);
  const inheritedOptions = ancestorMessageOptions(entry, symbols);
  const messageNameStyle = namingStyle(entry.file, [...inheritedOptions, message.options]);
  validateStyleName(message.name, "message", messageNameStyle, entry.file, message.span.start, diagnostics);
  const messageSetOption = lastOption(message.options, "message_set_wire_format");
  const usesMessageSet = messageSetOption?.value === true;
  if (messageSetOption !== undefined && !isBooleanConstant(messageSetOption.value)) {
    diagnostics.push(issue(entry.file, "invalid-option", "Option message_set_wire_format must be a boolean.", messageSetOption.span.start));
  }
  if (usesMessageSet && entry.file.syntax === "proto3") {
    diagnostics.push(issue(entry.file, "invalid-option", "MessageSet is not supported in Proto3 syntax.", messageSetOption!.span.start));
  }
  if (usesMessageSet && message.fields.length > 0) {
    diagnostics.push(issue(entry.file, "invalid-declaration", `MessageSet ${entry.fullName} cannot have fields, only extensions.`, message.span.start));
  }
  const mapEntry = lastOption(message.options, "map_entry");
  if (mapEntry?.value === true) {
    diagnostics.push(issue(entry.file, "invalid-option", "map_entry should not be set explicitly. Use map<KeyType, ValueType> instead.", mapEntry.span.start));
  }
  for (const oneof of message.oneofs) {
    addName(oneof.name, oneof.span.start, "Oneof");
    validateStyleName(oneof.name, "field", namingStyle(entry.file, [...inheritedOptions, message.options, oneof.options]), entry.file, oneof.span.start, diagnostics);
  }
  for (const oneof of message.oneofs) {
    validateFeatureOptionScopes(oneof.options, "oneof", entry.file, oneof.span.start, diagnostics);
  }
  for (const range of message.extensionRanges) {
    validateFeatureOptionScopes(range.options, "extension range", entry.file, range.span.start, diagnostics);
  }
  for (const field of message.fields) {
    validateFeatureOptionScopes(field.options, "field", entry.file, field.span.start, diagnostics);
    const oneofOptions = field.oneof === undefined ? [] : message.oneofs.find((oneof) => oneof.name === field.oneof)?.options ?? [];
    const fieldNameStyle = namingStyle(entry.file, [...inheritedOptions, message.options, oneofOptions, field.options]);
    validateStyleName(field.name, "field", fieldNameStyle, entry.file, field.span.start, diagnostics);
    addName(field.name, field.span.start, "Field");
    fieldNames.add(field.name);
    if (fieldNumbers.has(field.number)) {
      diagnostics.push(issue(entry.file, "invalid-field-number", `Field number ${field.number} is used more than once in ${entry.fullName}.`, field.span.start));
    }
    fieldNumbers.add(field.number);
    if (field.number < 1 || field.number > maxFieldNumber || (field.number >= firstForbiddenFieldNumber && field.number <= lastForbiddenFieldNumber)) {
      diagnostics.push(issue(entry.file, "invalid-field-number", `Field number ${field.number} is outside the permitted range.`, field.span.start));
    }
    if (!field.labelSpecified && entry.file.syntax === "proto2" && field.mapKeyType === undefined && field.oneof === undefined) {
      diagnostics.push(issue(entry.file, "invalid-declaration", `Proto2 field ${field.name} requires a cardinality label.`, field.span.start));
    }
    if (field.label === "required" && entry.file.syntax !== "proto2") {
      diagnostics.push(issue(entry.file, "invalid-declaration", `Required field ${field.name} is available in Proto2 syntax.`, field.span.start));
    }
    if (entry.file.syntax === "editions" && field.labelSpecified && field.label === "optional") {
      diagnostics.push(issue(entry.file, "invalid-declaration", `Edition fields use implicit singular cardinality; remove the optional label from ${field.name}.`, field.span.start));
    }
    if (field.group !== undefined && entry.file.syntax !== "proto2") {
      diagnostics.push(issue(entry.file, "invalid-declaration", `Group field ${field.name} is available in Proto2 syntax.`, field.span.start));
    }
    const reserved = message.reservedRanges.find((range) => field.number >= range.start && field.number <= range.end);
    if (reserved !== undefined) {
      diagnostics.push(issue(entry.file, "invalid-field-number", `Field ${field.name} uses reserved number ${field.number}.`, field.span.start));
    }
    if (message.reservedNames.includes(field.name)) {
      diagnostics.push(issue(entry.file, "invalid-declaration", `Field name ${JSON.stringify(field.name)} is reserved.`, field.span.start));
    }
    if (message.extensionRanges.some((range) => field.number >= range.start && field.number <= range.end)) {
      diagnostics.push(issue(entry.file, "invalid-field-number", `Field ${field.name} uses a number reserved for extensions.`, field.span.start));
    }
    validateJsonNameOption(field, entry.file, diagnostics);
    if (field.oneof !== undefined && (field.label !== "optional" || field.mapKeyType !== undefined)) {
      diagnostics.push(issue(entry.file, "invalid-declaration", `Oneof member ${field.name} must be a singular field.`, field.span.start));
    }
    const resolved = symbols.resolveType(field.type, entry.fullName, entry.file);
    if (!scalarTypes.has(field.type)) {
      if (resolved === undefined) {
        diagnostics.push(issue(entry.file, "unresolved-type", `Unknown field type ${JSON.stringify(field.type)} for ${entry.fullName}.${field.name}.`, field.span.start));
      } else if (resolved.kind === "service") {
        diagnostics.push(issue(entry.file, "unresolved-type", `Field ${field.name} cannot use service ${field.type} as its type.`, field.span.start));
      } else {
        validateSymbolAccess(resolved, entry.file, field.span.start, symbols, diagnostics);
      }
    }
    validateFieldDefaults(field, entry.file, resolved, diagnostics);
    validateFieldFeatureApplicability(field, entry.file, resolved, false, diagnostics);
    validateFieldOptions(field, entry.file, resolved, false, diagnostics);
    if (resolved?.kind === "enum" && isClosedEnum(resolved)) {
      if (entry.file.syntax === "proto3") {
        diagnostics.push(issue(entry.file, "unresolved-type", `Enum type ${JSON.stringify(resolved.fullName)} is not an open enum, but is used in ${JSON.stringify(entry.fullName)} which is a proto3 message type.`, field.span.start));
      } else if (field.mapKeyType === undefined && resolvePresence(field, entry.file, { enum: resolved.fullName }) === "implicit" && field.label !== "repeated") {
        diagnostics.push(issue(entry.file, "invalid-option", "Implicit presence enum fields must always be open.", field.span.start));
      }
    }
    const packedOption = field.options.find((option) => option.name === "packed");
    if (packedOption !== undefined && !isBooleanConstant(packedOption.value)) {
      diagnostics.push(issue(entry.file, "invalid-option", `Field option packed on ${field.name} must be a boolean.`, packedOption.span.start));
    }
    if (packedOption !== undefined && entry.file.syntax === "editions") {
      diagnostics.push(issue(entry.file, "invalid-option", "Editions use features.repeated_field_encoding instead of packed.", packedOption.span.start));
    }
    if (packedOption !== undefined && entry.file.syntax !== "editions") {
      // protoc accepts packed=false on any field.
      if (packedOption.value === true && !isPackable(field, resolved)) {
        diagnostics.push(issue(entry.file, "invalid-option", "The packed option can only be specified for repeated primitive or enum fields.", packedOption.span.start));
      }
    }
    const repeatedEncodingOption = field.options.find((option) => option.name === "features.repeated_field_encoding");
    if (repeatedEncodingOption !== undefined && !["PACKED", "EXPANDED"].includes(identifierValue(repeatedEncodingOption.value) ?? "")) {
      diagnostics.push(issue(entry.file, "invalid-option", "Unknown repeated field encoding feature value.", repeatedEncodingOption.span.start));
    }
    const presenceOption = field.options.find((option) => option.name === "features.field_presence");
    if (presenceOption !== undefined && !["EXPLICIT", "IMPLICIT", "LEGACY_REQUIRED"].includes(identifierValue(presenceOption.value) ?? "")) {
      diagnostics.push(issue(entry.file, "invalid-option", "Unknown field presence feature value.", presenceOption.span.start));
    }
    const messageEncodingOption = field.options.find((option) => option.name === "features.message_encoding");
    if (messageEncodingOption !== undefined && !["LENGTH_PREFIXED", "DELIMITED"].includes(identifierValue(messageEncodingOption.value) ?? "")) {
      diagnostics.push(issue(entry.file, "invalid-option", "Unknown message encoding feature value.", messageEncodingOption.span.start));
    }
  }
  validateJsonFieldNames(message, entry, inheritedOptions, diagnostics);

  for (const range of message.reservedRanges) {
    if (range.start < 1 || range.end < range.start || range.end > maxFieldNumber) {
      diagnostics.push(issue(entry.file, "invalid-field-number", `Invalid reserved field range ${range.start} to ${range.end}.`, range.span?.start ?? message.span.start));
    }
  }
  if (entry.file.syntax === "proto3" && message.extensionRanges.length > 0) {
    diagnostics.push(issue(entry.file, "invalid-declaration", `Extension ranges are available in Proto2 syntax and Editions.`, message.extensionRanges[0]!.span.start));
  }
  const declarationNumbers = new Map<number, string>();
  const declarationNames = new Set<string>();
  for (let index = 0; index < message.extensionRanges.length; index++) {
    const range = message.extensionRanges[index]!;
    if (range.start < 1 || range.end < range.start || range.end > (usesMessageSet ? maxMessageSetExtensionNumber : maxFieldNumber)) {
      diagnostics.push(issue(entry.file, "invalid-field-number", `Invalid extension range ${range.start} to ${range.end}.`, range.span.start));
    }
    if (message.extensionRanges.slice(index + 1).some((other) => range.start <= other.end && other.start <= range.end)) {
      diagnostics.push(issue(entry.file, "invalid-field-number", `Extension range ${range.start} to ${range.end} overlaps another extension range.`, range.span.start));
    }
    if (message.reservedRanges.some((reserved) => range.start <= reserved.end && reserved.start <= range.end)) {
      diagnostics.push(issue(entry.file, "invalid-field-number", `Extension range ${range.start} to ${range.end} overlaps a reserved field range.`, range.span.start));
    }
    for (const declaration of range.declarations) {
      const declarationLocation = declaration.span?.start ?? range.span.start;
      if (declaration.number < range.start || declaration.number > range.end) {
        diagnostics.push(issue(entry.file, "invalid-field-number", `Extension declaration ${declaration.fullName} uses number ${declaration.number} outside its range.`, declarationLocation));
      }
      const previousNumber = declarationNumbers.get(declaration.number);
      if (previousNumber !== undefined) diagnostics.push(issue(entry.file, "invalid-field-number", `Extension declaration ${declaration.fullName} reuses number ${declaration.number} already declared by ${previousNumber}.`, declarationLocation));
      else declarationNumbers.set(declaration.number, declaration.fullName);
      // A reserved declaration may leave out both the name and the type.
      const isDescribed = !declaration.reserved || declaration.fullName !== "" || declaration.type !== "";
      if (isDescribed && declarationNames.has(declaration.fullName)) diagnostics.push(issue(entry.file, "duplicate-symbol", `Extension declaration ${declaration.fullName} appears more than once.`, declarationLocation));
      else declarationNames.add(declaration.fullName);
      if (isDescribed && !isQualifiedProtoName(declaration.fullName)) diagnostics.push(issue(entry.file, "invalid-option", `Extension declaration full_name ${JSON.stringify(declaration.fullName)} must be a fully-qualified name with a leading dot.`, declarationLocation));
      if (isDescribed && !scalarTypes.has(declaration.type) && !isQualifiedProtoName(declaration.type)) {
        diagnostics.push(issue(entry.file, "invalid-option", `Extension declaration type ${JSON.stringify(declaration.type)} must be a scalar or fully-qualified type name.`, declarationLocation));
      }
      if (fieldNumbers.has(declaration.number)) diagnostics.push(issue(entry.file, "invalid-field-number", `Extension declaration ${declaration.fullName} uses field number ${declaration.number}, already used by ${entry.fullName}.`, declarationLocation));
      if (message.reservedRanges.some((reserved) => declaration.number >= reserved.start && declaration.number <= reserved.end)) {
        diagnostics.push(issue(entry.file, "invalid-field-number", `Extension declaration ${declaration.fullName} uses reserved number ${declaration.number}.`, declarationLocation));
      }
    }
  }
  for (const oneof of message.oneofs) {
    const oneofNames = new Set<string>();
    for (const field of oneof.fields) {
      if (oneofNames.has(field.name)) diagnostics.push(issue(entry.file, "duplicate-symbol", `Oneof ${oneof.name} declares ${field.name} more than once.`, field.span.start));
      oneofNames.add(field.name);
    }
  }
  validateStyleCollisions(message, entry.file, inheritedOptions, diagnostics);

  const defaultVisibility = fileVisibilityMode(entry.file);
  if (defaultVisibility === "STRICT") {
    for (const nested of [...message.messages, ...message.enums]) {
      if (nested.visibility !== undefined) {
        const carveOut = message.visibility === "local"
          && nested.kind === "enum"
          && nested.visibility === "export"
          && message.fields.length === 0
          && message.reservedRanges.some((range) => range.start === 1 && range.end === maxFieldNumber);
        if (!carveOut) {
          diagnostics.push(issue(entry.file, "invalid-declaration", "Edition 2026 visibility modifiers are limited to top-level message and enum declarations.", nested.span.start));
        }
      }
    }
  }

  if ((entry.file.edition ?? 0) >= 2026 && limitSetting(message.options) !== "LEGACY_NO_EXPLICIT_LIMITS") {
    if (message.fields.length > 1500) diagnostics.push(issue(entry.file, "invalid-declaration", `Message ${entry.fullName} exceeds the Edition 2026 limit of 1500 fields.`, message.span.start));
    if (message.oneofs.length > 1000) diagnostics.push(issue(entry.file, "invalid-declaration", `Message ${entry.fullName} exceeds the Edition 2026 limit of 1000 oneofs.`, message.span.start));
    for (const oneof of message.oneofs) {
      if (oneof.fields.length > 1200 && limitSetting(oneof.options) !== "LEGACY_NO_EXPLICIT_LIMITS") {
        diagnostics.push(issue(entry.file, "invalid-declaration", `Oneof ${oneof.name} exceeds the Edition 2026 limit of 1200 fields.`, oneof.span.start));
      }
    }
  }
}

function validateEnum(
  enumType: ProtoEnum,
  entry: SymbolEntry,
  symbols: SymbolTable,
  diagnostics: ProtoDiagnostic[],
): void {
  validateFeatureOptionScopes(enumType.options, "enum", entry.file, enumType.span.start, diagnostics);
  for (const value of enumType.values) validateFeatureOptionScopes(value.options, "enum value", entry.file, value.span.start, diagnostics);
  const inheritedOptions = ancestorMessageOptions(entry, symbols);
  validateStyleName(enumType.name, "enum", namingStyle(entry.file, [...inheritedOptions, enumType.options]), entry.file, enumType.span.start, diagnostics);
  const names = new Set<string>();
  const numbers = new Set<number>();
  const allowAlias = enumType.options.some((option) => option.name === "allow_alias" && option.value === true);
  const isOpen = !isClosedEnum(entry);
  const allowAliasOption = enumType.options.find((option) => option.name === "allow_alias");
  if (allowAliasOption !== undefined && typeof allowAliasOption.value !== "boolean") {
    diagnostics.push(issue(entry.file, "invalid-option", "The allow_alias option must be a boolean.", allowAliasOption.span.start));
  }

  if (enumType.values.length === 0) {
    diagnostics.push(issue(entry.file, "invalid-declaration", `Enum ${entry.fullName} must declare at least one value.`, enumType.span.start));
  }
  if (isOpen && enumType.values[0]?.number !== 0) {
    diagnostics.push(issue(entry.file, "invalid-declaration", `Open enum ${entry.fullName} must begin with a zero value.`, enumType.values[0]?.span.start ?? enumType.span.start));
  }
  for (const value of enumType.values) {
    validateStyleName(value.name, "enum value", namingStyle(entry.file, [...inheritedOptions, enumType.options, value.options]), entry.file, value.span.start, diagnostics);
    if (names.has(value.name)) diagnostics.push(issue(entry.file, "duplicate-symbol", `Enum value ${JSON.stringify(value.name)} is declared more than once in ${entry.fullName}.`, value.span.start));
    names.add(value.name);
    if (value.number < -2_147_483_648 || value.number > 2_147_483_647) {
      diagnostics.push(issue(entry.file, "invalid-field-number", `Enum value ${value.name} is outside the int32 range.`, value.span.start));
    }
    if (numbers.has(value.number) && !allowAlias) {
      diagnostics.push(issue(entry.file, "duplicate-symbol", `Enum number ${value.number} is repeated without allow_alias in ${entry.fullName}.`, value.span.start));
    }
    numbers.add(value.number);
    if (enumType.reservedNames.includes(value.name)) {
      diagnostics.push(issue(entry.file, "invalid-declaration", `Enum value name ${JSON.stringify(value.name)} is reserved.`, value.span.start));
    }
    if (enumType.reservedRanges.some((range) => value.number >= range.start && value.number <= range.end)) {
      diagnostics.push(issue(entry.file, "invalid-field-number", `Enum value ${value.name} uses a reserved number.`, value.span.start));
    }
  }
  if (entry.file.isFromDescriptor !== true) {
    if (allowAliasOption?.value === false) {
      diagnostics.push(issue(entry.file, "invalid-option", `${JSON.stringify(enumType.name)} declares 'option allow_alias = false;' which has no effect. Please remove the declaration.`, allowAliasOption.span.start));
    } else if (allowAlias && numbers.size === enumType.values.length) {
      diagnostics.push(issue(entry.file, "invalid-option", `${JSON.stringify(enumType.name)} declares support for enum aliases but no enum values share field numbers. Please remove the unnecessary 'option allow_alias = true;' declaration.`, allowAliasOption!.span.start));
    }
    validateEnumPrefixes(enumType, entry.file, diagnostics);
  }
  for (const range of enumType.reservedRanges) {
    if (range.end < range.start || range.start < -2_147_483_648 || range.end > 2_147_483_647) {
      diagnostics.push(issue(entry.file, "invalid-field-number", `Invalid reserved enum range ${range.start} to ${range.end}.`, range.span?.start ?? enumType.span.start));
    }
  }
  if ((entry.file.edition ?? 0) >= 2026 && limitSetting(enumType.options) !== "LEGACY_NO_EXPLICIT_LIMITS" && enumType.values.length > 1700) {
    diagnostics.push(issue(entry.file, "invalid-declaration", `Enum ${entry.fullName} exceeds the Edition 2026 limit of 1700 values.`, enumType.span.start));
  }
}

/** Values must stay distinct when a generator removes the enum name from them. */
function validateEnumPrefixes(enumType: ProtoEnum, file: ProtoFile, diagnostics: ProtoDiagnostic[]): void {
  const prefix = enumType.name.replaceAll("_", "").toLowerCase();
  const values = new Map<string, ProtoEnum["values"][number]>();
  const isWarning = file.syntax === "proto2" && allowsLegacyJsonConflicts(enumType.options);
  for (const value of enumType.values) {
    let index = 0;
    let matched = 0;
    for (; index < value.name.length && matched < prefix.length; index++) {
      if (value.name[index] === "_") continue;
      if (value.name[index]!.toLowerCase() !== prefix[matched]) break;
      matched++;
    }
    const rest = matched === prefix.length ? value.name.slice(index).replace(/^_+/, "") : "";
    const key = (rest === "" ? value.name : rest).split("_").map((part) => part.slice(0, 1).toUpperCase() + part.slice(1).toLowerCase()).join("");
    const previous = values.get(key);
    if (previous === undefined) values.set(key, value);
    else if (previous.name !== value.name && previous.number !== value.number) {
      diagnostics.push(issue(file, "duplicate-symbol", `Enum name ${value.name} has the same name as ${previous.name} if you ignore case and strip out the enum name prefix (if any). (If you are using allow_alias, please assign the same number to each enum value name.)`, value.span.start, isWarning ? "warning" : "error"));
    }
  }
}

function allowsLegacyJsonConflicts(options: readonly ProtoOption[]): boolean {
  return lastOption(options, "deprecated_legacy_json_field_conflicts")?.value === true;
}

function validateImportCycles(filesByName: ReadonlyMap<string, ProtoFile>, diagnostics: ProtoDiagnostic[]): void {
  const done = new Set<ProtoFile>();
  for (const root of filesByName.values()) {
    const path: { readonly file: ProtoFile; next: number }[] = done.has(root) ? [] : [{ file: root, next: 0 }];
    const active = new Set([root]);
    while (path.length > 0) {
      const current = path.at(-1)!;
      const imported = current.file.imports[current.next++];
      if (imported === undefined) {
        path.pop();
        active.delete(current.file);
        done.add(current.file);
        continue;
      }
      const target = filesByName.get(normalizeFileName(imported.path));
      if (target === undefined || done.has(target)) continue;
      if (active.has(target)) {
        const names = path.slice(path.findIndex((item) => item.file === target)).map((item) => item.file.sourceName);
        diagnostics.push(issue(current.file, "invalid-declaration", `File recursively imports itself: ${[...names, target.sourceName].join(" -> ")}`, imported.span.start));
        continue;
      }
      active.add(target);
      path.push({ file: target, next: 0 });
    }
  }
}

function validateService(
  service: ProtoService,
  entry: SymbolEntry,
  symbols: SymbolTable,
  diagnostics: ProtoDiagnostic[],
): void {
  validateFeatureOptionScopes(service.options, "service", entry.file, service.span.start, diagnostics);
  validateStyleName(service.name, "service", namingStyle(entry.file, [service.options]), entry.file, service.span.start, diagnostics);
  const methodNames = new Set<string>();
  for (const method of service.methods) {
    validateFeatureOptionScopes(method.options, "method", entry.file, method.span.start, diagnostics);
    validateStyleName(method.name, "method", namingStyle(entry.file, [service.options, method.options]), entry.file, method.span.start, diagnostics);
    if (methodNames.has(method.name)) diagnostics.push(issue(entry.file, "duplicate-symbol", `RPC method ${JSON.stringify(method.name)} is declared more than once in ${entry.fullName}.`, method.span.start));
    methodNames.add(method.name);
    for (const type of [method.inputType, method.outputType]) {
      const resolved = symbols.resolveType(type, entry.parentName, entry.file);
      if (resolved === undefined || resolved.kind !== "message") {
        diagnostics.push(issue(entry.file, "unresolved-type", `RPC ${method.name} references unknown message type ${JSON.stringify(type)}.`, method.span.start));
      } else {
        validateSymbolAccess(resolved, entry.file, method.span.start, symbols, diagnostics);
      }
    }
  }
}

function describeMessage(
  message: ProtoMessage,
  entry: SymbolEntry,
  symbols: SymbolTable,
): MessageDescriptor {
  const describedFields = message.fields.map((field) => describeField(field, entry.file, entry.fullName, symbols));
  const propertyNames = resolveMessagePropertyNames(describedFields, message.oneofs.map((oneof) => oneof.name));
  const fields: FieldDescriptor[] = describedFields.map((field) => ({
    ...field,
    propertyName: propertyNames.fields.get(field.name)!,
    ...(field.oneof === undefined ? {} : { oneofPropertyName: propertyNames.oneofs.get(field.oneof)! }),
  }));
  const fieldsByName = new Map(fields.map((field) => [field.name, field]));
  const fieldsByPropertyName = new Map(fields.map((field) => [field.propertyName, field]));
  const fieldsByNumber = new Map(fields.map((field) => [field.number, field]));
  const oneofs = new Map<string, readonly FieldDescriptor[]>();
  const oneofOptions = new Map<string, readonly ProtoOption[]>();
  const oneofSpans = new Map<string, SourceSpan>();
  for (const oneof of message.oneofs) {
    oneofs.set(oneof.name, fields.filter((field) => field.oneof === oneof.name));
    oneofOptions.set(oneof.name, oneof.options);
    oneofSpans.set(oneof.name, oneof.span);
  }
  return {
    fullName: entry.fullName,
    fields,
    ...(message.reservedNames.length === 0 ? {} : { reservedNames: message.reservedNames }),
    fieldsByName,
    fieldsByPropertyName,
    fieldsByNumber,
    oneofs,
    oneofOptions,
    oneofSpans,
    extensionRanges: message.extensionRanges,
    syntax: entry.file.syntax,
    ...(entry.file.edition === undefined ? {} : { edition: entry.file.edition }),
    options: message.options,
    span: message.span,
  };
}

function resolveMessagePropertyNames(
  fields: readonly FieldDescriptor[],
  oneofNames: readonly string[],
): { readonly fields: ReadonlyMap<string, string>; readonly oneofs: ReadonlyMap<string, string> } {
  const claims = [
    ...fields.map((field) => ({ kind: "field" as const, sourceName: field.name, preferredName: field.propertyName })),
    ...oneofNames.map((name) => ({ kind: "oneof" as const, sourceName: name, preferredName: toJsonName(name) })),
  ];
  const preferredCounts = new Map<string, number>();
  for (const claim of claims) preferredCounts.set(claim.preferredName, (preferredCounts.get(claim.preferredName) ?? 0) + 1);
  const candidates = claims.map((claim) => preferredCounts.get(claim.preferredName) === 1 ? claim.preferredName : claim.sourceName);
  const candidateCounts = new Map<string, number>();
  for (const candidate of candidates) candidateCounts.set(candidate, (candidateCounts.get(candidate) ?? 0) + 1);
  const resolved = claims.map((claim, index) => candidateCounts.get(candidates[index]!) === 1
    ? candidates[index]!
    : `$${claim.kind}_${claim.sourceName}`);
  if (new Set(resolved).size !== resolved.length) throw new Error("Could not assign unique runtime property names to a message.");

  const fieldNames = new Map<string, string>();
  const oneofNamesBySource = new Map<string, string>();
  claims.forEach((claim, index) => {
    const propertyName = resolved[index]!;
    if (claim.kind === "field") fieldNames.set(claim.sourceName, propertyName);
    else oneofNamesBySource.set(claim.sourceName, propertyName);
  });
  return { fields: fieldNames, oneofs: oneofNamesBySource };
}

function describeField(
  field: ProtoField,
  file: ProtoFile,
  scope: string,
  symbols: SymbolTable,
): FieldDescriptor {
  const target = scalarTypes.has(field.type)
    ? field.type as ScalarType
    : symbols.resolveType(field.type, scope, file)!;
  const type: FieldType = typeof target === "string"
    ? target as ScalarType
    : target.kind === "enum"
      ? { enum: target.fullName }
      : { message: target.fullName };
  const oneof = field.oneof;
  const oneofPropertyName = oneof === undefined ? undefined : toJsonName(oneof);
  const presence = resolvePresence(field, file, type);
  const jsonNameOption = lastOption(field.options, "json_name")?.value;
  const jsonName = typeof jsonNameOption === "string" ? jsonNameOption : toJsonName(field.name);
  const packedOption = field.options.find((option) => option.name === "packed")?.value;
  const repeatedEncoding = getFeatureValue(file, field, "repeated_field_encoding");
  const packable = field.mapKeyType === undefined
    && (typeof type === "string" ? packableTypes.has(type) : "enum" in type);
  const packed = field.label === "repeated" && packable
    ? typeof packedOption === "boolean"
      ? packedOption
      : repeatedEncoding !== undefined
        ? repeatedEncoding === "PACKED"
        : file.syntax !== "proto2"
    : false;
  const defaultOption = field.options.find((option) => option.name === "default");
  const mapKeyType = field.mapKeyType as FieldDescriptor["mapKeyType"];
  const messageEncodingFeature = getFeatureValue(file, field, "message_encoding");
  const utf8ValidationFeature = getFeatureValue(file, field, "utf8_validation");
  const utf8Validation = utf8ValidationFeature === undefined
    ? file.syntax === "proto2" ? "none" as const : "verify" as const
    : utf8ValidationFeature === "NONE" ? "none" as const : "verify" as const;
  const isMessage = typeof type !== "string" && "message" in type;
  const messageEncoding = isMessage
    ? field.mapKeyType === undefined && (field.group !== undefined || messageEncodingFeature === "DELIMITED")
      ? "delimited" as const
      : "length-delimited" as const
    : undefined;
  return {
    name: field.name,
    propertyName: toJsonName(field.name),
    jsonName,
    number: field.number,
    type,
    label: field.label,
    presence,
    packed,
    utf8Validation,
    ...(oneof === undefined ? {} : { oneof }),
    ...(oneofPropertyName === undefined ? {} : { oneofPropertyName }),
    ...(mapKeyType === undefined ? {} : { mapKeyType }),
    ...(messageEncoding === undefined ? {} : { messageEncoding }),
    ...(field.group === undefined ? {} : { group: true }),
    ...(defaultOption === undefined ? {} : { defaultValue: fieldDefaultValue(field, defaultOption, target) }),
    options: field.options,
    span: field.span,
  };
}

function describeEnum(enumType: ProtoEnum, entry: SymbolEntry): EnumDescriptor {
  const values = new Map(enumType.values.map((value) => [value.name, value.number]));
  const numberLists = new Map<number, string[]>();
  for (const value of enumType.values) {
    const list = numberLists.get(value.number) ?? [];
    list.push(value.name);
    numberLists.set(value.number, list);
  }
  const namesByNumber = new Map([...numberLists].map(([number, names]) => [number, names as readonly string[]]));
  const jsonNameByNumber = new Map<number, string>();
  const numberByJsonName = new Map<string, number>();
  for (const value of enumType.values) {
    const customName = value.options.find((option) => option.name.endsWith(".json).string"))
      ?? value.options.find((option) => option.name.endsWith("json.string"));
    const jsonName = typeof customName?.value === "string" ? customName.value : value.name;
    if (!jsonNameByNumber.has(value.number)) jsonNameByNumber.set(value.number, jsonName);
    numberByJsonName.set(jsonName, value.number);
  }
  return {
    fullName: entry.fullName,
    values,
    options: enumType.options,
    valueOptions: new Map(enumType.values.map((value) => [value.name, value.options])),
    span: enumType.span,
    valueSpans: new Map(enumType.values.map((value) => [value.name, value.span])),
    namesByNumber,
    jsonNameByNumber,
    numberByJsonName,
    allowAlias: enumType.options.some((option) => option.name === "allow_alias" && option.value === true),
    open: !isClosedEnum(entry),
  };
}

function describeService(
  service: ProtoService,
  entry: SymbolEntry,
  symbols: SymbolTable,
): ServiceDescriptor {
  return {
    fullName: entry.fullName,
    methods: service.methods.map((method) => ({
      name: method.name,
      inputType: symbols.resolveType(method.inputType, entry.parentName, entry.file)!.fullName,
      outputType: symbols.resolveType(method.outputType, entry.parentName, entry.file)!.fullName,
      clientStreaming: method.clientStreaming,
      serverStreaming: method.serverStreaming,
      options: method.options,
      span: method.span,
    })),
    options: service.options,
    span: service.span,
  };
}

function resolvePresence(
  field: ProtoMessage["fields"][number],
  file: ProtoFile,
  type: FieldType,
): FieldDescriptor["presence"] {
  if (field.label === "repeated" || field.mapKeyType !== undefined) return "implicit";
  if (field.oneof !== undefined) return "explicit";
  if (file.syntax === "proto2") return field.label === "required" ? "required" : "explicit";
  if (file.syntax === "proto3") {
    if (field.labelSpecified) return "explicit";
    if (typeof type !== "string" && "message" in type) return "explicit";
    return "implicit";
  }
  const feature = getFeatureValue(file, field, "field_presence");
  if (feature === "LEGACY_REQUIRED") return "required";
  if (typeof type !== "string" && "message" in type) return "explicit";
  if (feature === "IMPLICIT") return "implicit";
  return "explicit";
}

function getFeatureValue(
  file: ProtoFile,
  field: ProtoMessage["fields"][number],
  feature: string,
): string | undefined {
  const values = [...file.options, ...field.options];
  const name = `features.${feature}`;
  const option = lastOption(values, name);
  return identifierValue(option?.value);
}

function validateFeatureOptionScopes(
  options: readonly ProtoOption[],
  scope: "file" | "extension range" | "message" | "oneof" | "field" | "enum" | "enum value" | "service" | "method",
  file: ProtoFile,
  location: typeof file.span.start,
  diagnostics: ProtoDiagnostic[],
): void {
  const allowedScopes: Record<string, readonly string[]> = {
    "default_symbol_visibility": ["file"],
    "enforce_naming_style": ["file", "extension range", "message", "field", "oneof", "enum", "enum value", "service", "method"],
    "enforce_proto_limits": ["message", "oneof", "enum", "field"],
    "enum_type": ["file", "enum"],
    "field_presence": ["file", "field"],
    "json_format": ["file", "message", "enum"],
    "message_encoding": ["file", "field"],
    "repeated_field_encoding": ["file", "field"],
    "utf8_validation": ["file", "field"],
  };
  const allowedValues: Record<string, readonly string[]> = {
    "default_symbol_visibility": ["EXPORT_ALL", "EXPORT_TOP_LEVEL", "LOCAL_ALL", "STRICT"],
    "enforce_naming_style": ["STYLE2024", "STYLE_LEGACY", "STYLE2026"],
    "enforce_proto_limits": ["LEGACY_NO_EXPLICIT_LIMITS", "PROTO_LIMITS2026"],
    "enum_type": ["OPEN", "CLOSED"],
    "field_presence": ["EXPLICIT", "IMPLICIT", "LEGACY_REQUIRED"],
    "json_format": ["ALLOW", "LEGACY_BEST_EFFORT"],
    "message_encoding": ["LENGTH_PREFIXED", "DELIMITED"],
    "repeated_field_encoding": ["PACKED", "EXPANDED"],
    "utf8_validation": ["VERIFY", "NONE"],
  };
  const seenFeatures = new Set<string>();
  for (const option of options) {
    if (option.name === "features") {
      if (file.syntax !== "editions") {
        diagnostics.push(issue(file, "invalid-option", "Features are only valid under Editions.", option.span.start));
      } else if (typeof option.value !== "object" || option.value === null || !("entries" in option.value) || !Array.isArray(option.value.entries)) {
        diagnostics.push(issue(file, "invalid-option", "Features must be specified as an aggregate or individual fields.", option.span.start));
      }
      continue;
    }
    if (!option.name.startsWith("features.")) continue;
    const feature = option.name.slice("features.".length);
    if (file.syntax !== "editions") {
      diagnostics.push(issue(file, "invalid-option", "Features are only valid under Editions.", option.span.start ?? location));
      continue;
    }
    const introduced = feature === "enforce_naming_style" || feature === "default_symbol_visibility" ? 2024
      : feature === "enforce_proto_limits" ? 2026
        : 2023;
    if ((file.edition ?? 0) < introduced) {
      diagnostics.push(issue(file, "invalid-option", `Feature ${feature} is available in Edition ${introduced} and later.`, option.span.start ?? location));
    }
    const allowed = allowedScopes[feature];
    if (allowed === undefined) {
      if (!isCustomFeatureName(feature)) {
        diagnostics.push(issue(file, "invalid-option", `Unknown Edition feature ${JSON.stringify(feature)}.`, option.span.start ?? location));
      }
      continue;
    }
    if (seenFeatures.has(feature)) {
      diagnostics.push(issue(file, "invalid-option", `Feature ${feature} was specified more than once.`, option.span.start));
    }
    seenFeatures.add(feature);
    if (!allowed.includes(scope)) {
      diagnostics.push(issue(file, "invalid-option", `Feature ${feature} is not available on ${scope} declarations.`, option.span.start ?? location));
    }
    const allowedFeatureValues = allowedValues[feature];
    if (allowedFeatureValues !== undefined && !allowedFeatureValues.includes(identifierValue(option.value) ?? "")) {
      diagnostics.push(issue(file, "invalid-option", `Unknown value for feature ${feature}.`, option.span.start ?? location));
    }
  }
}

function validateFieldFeatureApplicability(
  field: ProtoField,
  file: ProtoFile,
  resolved: SymbolEntry | undefined,
  isExtension: boolean,
  diagnostics: ProtoDiagnostic[],
): void {
  const fieldPresence = lastOption(field.options, "features.field_presence");
  if (fieldPresence !== undefined) {
    if (field.label === "repeated") {
      diagnostics.push(issue(file, "invalid-option", "Repeated fields can't specify field presence.", fieldPresence.span.start));
    } else if (field.oneof !== undefined) {
      diagnostics.push(issue(file, "invalid-option", "Oneof fields can't specify field presence.", fieldPresence.span.start));
    } else if (identifierValue(fieldPresence.value) === "IMPLICIT" && field.mapKeyType === undefined && resolved?.kind === "message") {
      diagnostics.push(issue(file, "invalid-option", "Message fields can't specify implicit presence.", fieldPresence.span.start));
    } else if (isExtension && identifierValue(fieldPresence.value) !== "LEGACY_REQUIRED") {
      diagnostics.push(issue(file, "invalid-option", "Extensions can't specify field presence.", fieldPresence.span.start));
    }
  }

  const repeatedEncoding = lastOption(field.options, "features.repeated_field_encoding");
  if (repeatedEncoding !== undefined && field.label !== "repeated") {
    diagnostics.push(issue(file, "invalid-option", "Only repeated fields can specify repeated field encoding.", repeatedEncoding.span.start));
  } else if (identifierValue(repeatedEncoding?.value) === "PACKED" && !isPackable(field, resolved)) {
    diagnostics.push(issue(file, "invalid-option", "Only repeated primitive fields can specify PACKED repeated field encoding.", repeatedEncoding!.span.start));
  }

  const messageEncoding = lastOption(field.options, "features.message_encoding");
  const isMessageField = field.mapKeyType === undefined && (field.group !== undefined || resolved?.kind === "message");
  if (messageEncoding !== undefined && !isMessageField) {
    diagnostics.push(issue(file, "invalid-option", "Only message fields can specify message encoding.", messageEncoding.span.start));
  }

  const utf8Validation = lastOption(field.options, "features.utf8_validation");
  if (utf8Validation !== undefined && field.type !== "string" && field.mapKeyType !== "string") {
    diagnostics.push(issue(file, "invalid-option", "Only string fields can specify UTF-8 validation.", utf8Validation.span.start));
  }
}

function isPackable(field: ProtoField, resolved: SymbolEntry | undefined): boolean {
  return field.mapKeyType === undefined && field.label === "repeated" && (packableTypes.has(field.type) || resolved?.kind === "enum");
}

const wideIntegerTypes: ReadonlySet<string> = new Set(["int64", "uint64", "sint64", "fixed64", "sfixed64"]);

function validateFieldOptions(
  field: ProtoField,
  file: ProtoFile,
  resolved: SymbolEntry | undefined,
  isExtension: boolean,
  diagnostics: ProtoDiagnostic[],
): void {
  for (const option of field.options) {
    let message: string | undefined;
    if ((option.name === "lazy" || option.name === "unverified_lazy") && option.value === true) {
      if (field.mapKeyType !== undefined || field.group !== undefined || resolved?.kind !== "message") message = "[lazy = true] can only be specified for submessage fields.";
      else if (isExtension && option.name === "unverified_lazy") message = "Extensions cannot be marked as unverified_lazy.";
    } else if (option.name === "jstype" && identifierValue(option.value) !== "JS_NORMAL" && (field.mapKeyType !== undefined || !wideIntegerTypes.has(field.type))) {
      message = "jstype is only allowed on int64, uint64, sint64, fixed64 or sfixed64 fields.";
    } else if (option.name === "ctype" && (file.edition ?? 0) >= 2024) {
      message = "ctype option is not allowed under edition 2024 and beyond. Use the feature string_type = VIEW|CORD|STRING|... instead.";
    }
    if (message !== undefined) diagnostics.push(issue(file, "invalid-option", message, option.span.start));
  }
}

function isLiteFile(file: ProtoFile): boolean {
  return identifierValue(lastOption(file.options, "optimize_for")?.value) === "LITE_RUNTIME";
}

function validateJsonNameOption(field: ProtoField, file: ProtoFile, diagnostics: ProtoDiagnostic[]): void {
  const options = field.options.filter((option) => option.name === "json_name");
  if (options.length > 1) {
    diagnostics.push(issue(file, "invalid-option", `Field ${field.name} declares json_name more than once.`, options[1]!.span.start));
  }
  const option = options.at(-1);
  if (option !== undefined && typeof option.value !== "string") {
    diagnostics.push(issue(file, "invalid-option", "Expected string for JSON name.", option.span.start));
  } else if (option !== undefined && typeof option.value === "string" && option.value.includes("\0")) {
    diagnostics.push(issue(file, "invalid-option", "json_name cannot have embedded null characters.", option.span.start));
  }
}

function validateJsonFieldNames(
  message: ProtoMessage,
  entry: SymbolEntry,
  inheritedOptions: readonly (readonly ProtoOption[])[],
  diagnostics: ProtoDiagnostic[],
): void {
  const scopes = [entry.file.options, ...inheritedOptions, message.options];
  let jsonFormat = entry.file.syntax === "proto2" ? "LEGACY_BEST_EFFORT" : "ALLOW";
  for (const options of scopes) {
    const configured = identifierValue(lastOption(options, "features.json_format")?.value);
    if (configured !== undefined) jsonFormat = configured;
  }

  if (allowsLegacyJsonConflicts(message.options)) return;
  // Field masks use the default names, so these must be unique as well.
  for (const useCustomNames of [false, true]) {
    const names = new Map<string, { field: ProtoField; isCustom: boolean }>();
    for (const field of message.fields) {
      const defaultName = toJsonName(field.name);
      const customName = lastOption(field.options, "json_name")?.value;
      const isCustom = useCustomNames && typeof customName === "string" && customName !== defaultName;
      const jsonName = isCustom ? customName : defaultName;
      if (isCustom && jsonName.startsWith("[") && jsonName.endsWith("]")) {
        diagnostics.push(issue(entry.file, "invalid-option", `The custom JSON name of field ${JSON.stringify(field.name)} (${JSON.stringify(jsonName)}) is invalid: JSON names may not start with '[' and end with ']'.`, field.span.start));
        continue;
      }
      const previous = names.get(jsonName);
      if (previous === undefined) {
        names.set(jsonName, { field, isCustom });
        continue;
      }
      if (useCustomNames && !isCustom && !previous.isCustom) continue;
      diagnostics.push(issue(
        entry.file,
        "invalid-option",
        `The ${isCustom ? "custom" : "default"} JSON name of field ${JSON.stringify(field.name)} (${JSON.stringify(jsonName)}) conflicts with the ${previous.isCustom ? "custom" : "default"} JSON name of field ${JSON.stringify(previous.field.name)}.`,
        field.span.start,
        jsonFormat === "ALLOW" || (isCustom && previous.isCustom) ? "error" : "warning",
      ));
    }
  }
}

function isCustomFeatureName(feature: string): boolean {
  return /^\(\.?[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*\)(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(feature);
}

function ancestorMessageOptions(
  entry: SymbolEntry,
  symbols: SymbolTable,
): readonly (readonly ProtoOption[])[] {
  const parents: (readonly ProtoOption[])[] = [];
  let parentName = entry.parentName;
  while (parentName.length > 0) {
    const parent = symbols.get(parentName);
    if (parent === undefined || parent.kind !== "message") break;
    parents.unshift((parent.declaration as ProtoMessage).options);
    parentName = parent.parentName;
  }
  return parents;
}

function messageScopeOptions(scope: string, symbols: SymbolTable): readonly (readonly ProtoOption[])[] {
  const entry = symbols.get(scope);
  if (entry === undefined || entry.kind !== "message") return [];
  return [...ancestorMessageOptions(entry, symbols), (entry.declaration as ProtoMessage).options];
}

function namingStyle(file: ProtoFile, scopes: readonly (readonly ProtoOption[])[]): string {
  let style = (file.edition ?? 0) >= 2026 ? "STYLE2026"
    : (file.edition ?? 0) >= 2024 ? "STYLE2024"
      : "STYLE_LEGACY";
  for (const options of [file.options, ...scopes]) {
    const configured = identifierValue(lastOption(options, "features.enforce_naming_style")?.value);
    if (configured !== undefined) style = configured;
  }
  return style;
}

function validateStyleName(
  name: string,
  kind: "message" | "enum" | "service" | "method" | "field" | "enum value",
  style: string,
  file: ProtoFile,
  location: typeof file.span.start,
  diagnostics: ProtoDiagnostic[],
): void {
  if (style === "STYLE_LEGACY") return;
  const first = name[0] ?? "";
  let message: string | undefined;
  if (kind === "message" || kind === "enum" || kind === "service" || kind === "method") {
    if (!/[A-Z]/.test(first)) message = `${kind[0]!.toUpperCase()}${kind.slice(1)} name ${name} should begin with a capital letter`;
    else if (name.includes("_")) message = `${kind[0]!.toUpperCase()}${kind.slice(1)} name ${name} should be TitleCase`;
  } else if (kind === "field") {
    if (first === "_") message = `Field name ${name} should begin with a lower case letter`;
    else if (!/[a-z]/.test(first) || /[A-Z]/.test(name)) message = `Field name ${name} should be lower_snake_case`;
    else if (name.includes("__") || name.endsWith("_") || /_[0-9]/.test(name)) message = `Field name ${name} contains style violating underscores`;
  } else {
    if (first === "_") message = `Enum value name ${name} should begin with an upper case letter`;
    else if (!/[A-Z]/.test(first) || /[a-z]/.test(name)) message = `Enum value name ${name} should be UPPER_SNAKE_CASE`;
    else if (name.includes("__") || name.endsWith("_") || /_[0-9]/.test(name)) message = `Enum value name ${name} contains style violating underscores`;
  }
  if (message !== undefined) {
    diagnostics.push(issue(file, "invalid-declaration", `${message} (features.enforce_naming_style = STYLE_LEGACY can be used to opt out of this check).`, location));
  }
}

function validateStyleCollisions(
  message: ProtoMessage,
  file: ProtoFile,
  inheritedOptions: readonly (readonly ProtoOption[])[],
  diagnostics: ProtoDiagnostic[],
): void {
  const names = new Set(message.fields.map((field) => field.name));
  const prefixes = ["has_", "set_", "get_", "clear_"] as const;
  for (const field of message.fields) {
    const oneofOptions = field.oneof === undefined ? [] : message.oneofs.find((oneof) => oneof.name === field.oneof)?.options ?? [];
    const style = namingStyle(file, [...inheritedOptions, message.options, oneofOptions, field.options]);
    if (style !== "STYLE2026") continue;
    if (field.name === "descriptor") {
      diagnostics.push(issue(file, "invalid-declaration", "Field name descriptor should not be named descriptor. This can cause collisions in generated code. (features.enforce_naming_style = STYLE2024 can be used to opt out of this check).", field.span.start));
    }
    const prefix = prefixes.find((candidate) => field.name.startsWith(candidate));
    const baseName = prefix === undefined ? field.name.endsWith("_value") ? field.name.slice(0, -6) : undefined : field.name.slice(prefix.length);
    if (baseName !== undefined && names.has(baseName)) {
      const reason = prefix === undefined ? "should not end with _value" : `should not begin with ${prefix}`;
      diagnostics.push(issue(file, "invalid-declaration", `Field name ${field.name} ${reason} if a field named ${baseName} exists. This can cause collisions in generated code. (features.enforce_naming_style = STYLE2024 can be used to opt out of this check).`, field.span.start));
    }
  }
}

function limitSetting(options: readonly ProtoOption[]): string | undefined {
  return identifierValue(lastOption(options, "features.enforce_proto_limits")?.value);
}

function findFeature(options: readonly ProtoOption[], feature: string): string | undefined {
  const option = lastOption(options, `features.${feature}`);
  return identifierValue(option?.value);
}

function lastOption(options: readonly ProtoOption[], name: string): ProtoOption | undefined {
  for (let index = options.length - 1; index >= 0; index--) {
    const option = options[index]!;
    if (option.name === name) return option;
  }
  return undefined;
}

function identifierValue(value: ProtoConstant | undefined): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === "object" && value !== null && "identifier" in value ? value.identifier : undefined;
}

function isBooleanConstant(value: ProtoConstant): boolean {
  return typeof value === "boolean";
}

function validateFieldDefaults(
  field: ProtoField,
  file: ProtoFile,
  resolved: SymbolEntry | undefined,
  diagnostics: ProtoDiagnostic[],
): void {
  const defaults = field.options.filter((option) => option.name === "default");
  if (defaults.length > 1) {
    diagnostics.push(issue(file, "invalid-option", `Field ${field.name} declares a default value more than once.`, defaults[1]!.span.start));
  }

  for (const option of defaults) {
    const implicitPresence = file.syntax === "editions" && field.oneof === undefined
      && getFeatureValue(file, field, "field_presence") === "IMPLICIT";
    if ((file.syntax !== "proto2" && file.syntax !== "editions")
      || implicitPresence
      || field.label === "repeated"
      || field.mapKeyType !== undefined) {
      diagnostics.push(issue(file, "invalid-option", `Field ${field.name} cannot declare a default value in this context.`, option.span.start));
      continue;
    }

    if ((typeof option.value === "number" || typeof option.value === "bigint") && option.numericValueSign === "positive") {
      diagnostics.push(issue(file, "invalid-option", `Default value for field ${field.name} cannot have a leading plus sign.`, option.span.start));
      continue;
    }

    if (scalarTypes.has(field.type)) {
      const type = field.type as ScalarType;
      const value = option.value;
      if (type === "bool") {
        if (typeof value !== "boolean") {
          diagnostics.push(issue(file, "invalid-option", `Default value for ${type} field ${field.name} must be true or false.`, option.span.start));
        }
      } else if (type === "string") {
        if (typeof value !== "string") {
          diagnostics.push(issue(file, "invalid-option", `Default value for ${type} field ${field.name} must be a string.`, option.span.start));
        } else if (option.stringValueBytes === undefined
          ? !isValidUtf8String(value)
          : !isValidUtf8(option.stringValueBytes)) {
          diagnostics.push(issue(file, "invalid-option", `Default value for string field ${field.name} must contain valid UTF-8.`, option.span.start));
        }
      } else if (type === "bytes") {
        if (typeof value !== "string" && !(value instanceof Uint8Array)) {
          diagnostics.push(issue(file, "invalid-option", `Default value for bytes field ${field.name} must be a string or byte array.`, option.span.start));
        }
      } else if (type === "float" || type === "double") {
        if (typeof value !== "number" && typeof value !== "bigint") {
          diagnostics.push(issue(file, "invalid-option", `Default value for ${type} field ${field.name} must be a number.`, option.span.start));
        }
      } else {
        const integer = integerDefaultValue(option);
        // The parser turns integers beyond 64 bits into numbers.
        if (integer === undefined && typeof value === "number" && Number.isInteger(value) && Math.abs(value) >= 2 ** 63) {
          diagnostics.push(issue(file, "invalid-option", `Default value for ${type} field ${field.name} is outside the permitted range.`, option.span.start));
          continue;
        }
        if (integer === undefined) {
          diagnostics.push(issue(file, "invalid-option", `Default value for ${type} field ${field.name} must be an integer.`, option.span.start));
          continue;
        }
        const unsigned = type === "uint32" || type === "fixed32" || type === "uint64" || type === "fixed64";
        if (unsigned && (option.numericValueSign === "negative" || integer < 0n)) {
          diagnostics.push(issue(file, "invalid-option", `Unsigned field ${field.name} cannot have a negative default value.`, option.span.start));
          continue;
        }
        const [minimum, maximum] = integerDefaultRange(type);
        if (integer < minimum || integer > maximum) {
          diagnostics.push(issue(file, "invalid-option", `Default value for ${type} field ${field.name} is outside the permitted range.`, option.span.start));
        }
      }
      continue;
    }

    if (resolved?.kind === "enum") {
      const valueName = identifierValue(option.value);
      const enumType = resolved.declaration as ProtoEnum;
      if (valueName === undefined) {
        diagnostics.push(issue(file, "invalid-option", `Default value for enum field ${field.name} must name an enum value.`, option.span.start));
      } else if (!enumType.values.some((value) => value.name === valueName)) {
        diagnostics.push(issue(file, "invalid-option", `Enum type ${JSON.stringify(resolved.fullName)} has no value named ${JSON.stringify(valueName)}.`, option.span.start));
      }
      continue;
    }

    if (resolved?.kind === "message") {
      diagnostics.push(issue(file, "invalid-option", `Message field ${field.name} cannot have a default value.`, option.span.start));
    }
  }
}

function integerDefaultValue(option: ProtoOption): bigint | undefined {
  if (typeof option.value === "bigint") return option.numericValueKind === "number" ? undefined : option.value;
  if (typeof option.value === "number"
    && Number.isSafeInteger(option.value)
    && option.numericValueKind !== "number") {
    return BigInt(option.value);
  }
  return undefined;
}

function fieldDefaultValue(field: ProtoField, option: ProtoOption, resolved: string | SymbolEntry): ProtoConstant {
  if (typeof resolved !== "string" && resolved.kind === "enum") {
    const name = identifierValue(option.value);
    const value = (resolved.declaration as ProtoEnum).values.find((entry) => entry.name === name);
    if (value !== undefined) return value.number;
  }
  if (["int32", "uint32", "sint32", "fixed32", "sfixed32", "float", "double"].includes(field.type)
    && typeof option.value === "bigint") {
    return Number(option.value);
  }
  if (field.type === "bytes") {
    if (option.value instanceof Uint8Array) return new Uint8Array(option.value);
    if (option.stringValueBytes !== undefined) return new Uint8Array(option.stringValueBytes);
    if (typeof option.value === "string") return new TextEncoder().encode(option.value);
  }
  if (field.type === "string" && option.stringValueBytes !== undefined) {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(option.stringValueBytes);
  }
  return option.value;
}

function isValidUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function isValidUtf8String(value: string): boolean {
  const bytes = new TextEncoder().encode(value);
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) === value;
}

function integerDefaultRange(type: ScalarType): readonly [bigint, bigint] {
  switch (type) {
    case "int32":
    case "sint32":
    case "sfixed32": return [-(1n << 31n), (1n << 31n) - 1n];
    case "uint32":
    case "fixed32": return [0n, (1n << 32n) - 1n];
    case "int64":
    case "sint64":
    case "sfixed64": return [-(1n << 63n), (1n << 63n) - 1n];
    case "uint64":
    case "fixed64": return [0n, (1n << 64n) - 1n];
    default: throw new Error(`Field type ${type} is not an integer type.`);
  }
}

function isQualifiedProtoName(value: string): boolean {
  if (!value.startsWith(".")) return false;
  const parts = value.slice(1).split(".");
  return parts.length > 0 && parts.every((part) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(part));
}

/** The JSON name that protoc gives a field without a `json_name` option. */
export function toJsonName(name: string): string {
  let result = "";
  let uppercaseNext = false;
  for (const character of name) {
    if (character === "_") {
      uppercaseNext = true;
      continue;
    }
    result += uppercaseNext && character >= "a" && character <= "z" ? character.toUpperCase() : character;
    uppercaseNext = false;
  }
  return result;
}

function validateSymbolAccess(
  target: SymbolEntry,
  fromFile: ProtoFile,
  location: typeof fromFile.span.start,
  symbols: SymbolTable,
  diagnostics: ProtoDiagnostic[],
): void {
  if (target.file === fromFile) return;
  if (target.kind !== "service" && !isExported(target)) {
    diagnostics.push(issue(fromFile, "unresolved-type", `Symbol ${target.fullName} is local to ${target.file.sourceName}.`, location));
    return;
  }
  if (!symbols.isVisible(target.file, fromFile)) {
    diagnostics.push(issue(fromFile, "unresolved-type", `File ${target.file.sourceName} must be imported before using ${target.fullName}.`, location));
  }
}

function isExported(entry: SymbolEntry): boolean {
  if (entry.kind === "service") return true;
  const declaration = entry.declaration as ProtoMessage | ProtoEnum;
  if (declaration.visibility !== undefined) return declaration.visibility === "export";
  const mode = fileVisibilityMode(entry.file);
  const isTopLevel = entry.parentName === (entry.file.packageName ?? "");
  if (mode === "EXPORT_ALL") return true;
  if (mode === "EXPORT_TOP_LEVEL") return isTopLevel;
  return false;
}

function fileVisibilityMode(file: ProtoFile): string {
  const configured = identifierValue(lastOption(file.options, "features.default_symbol_visibility")?.value);
  if (configured !== undefined) return configured;
  if ((file.edition ?? 0) >= 2026) return "STRICT";
  if ((file.edition ?? 0) >= 2024) return "EXPORT_TOP_LEVEL";
  return "EXPORT_ALL";
}

function validateExtensions(
  file: ProtoFile,
  symbols: SymbolTable,
  diagnostics: ProtoDiagnostic[],
  extensionNames: Map<string, string>,
  extensionNumbers: Map<string, string>,
): void {
  const check = (extension: ProtoExtend, scope: string): void => {
    const target = symbols.resolveType(extension.extendee, scope, file);
    if (file.syntax === "proto3" && (target === undefined || !descriptorOptionMessages.has(target.fullName))) {
      diagnostics.push(issue(file, "invalid-declaration", "Proto3 extensions may only define custom options.", extension.span.start));
    }
    if (target === undefined || target.kind !== "message") {
      diagnostics.push(issue(file, "unresolved-type", `Unknown extension target ${JSON.stringify(extension.extendee)}.`, extension.span.start));
      return;
    }
    validateSymbolAccess(target, file, extension.span.start, symbols, diagnostics);
    if (isLiteFile(file) && !isLiteFile(target.file)) {
      diagnostics.push(issue(file, "invalid-declaration", "Extensions to non-lite types can only be declared in non-lite files.", extension.span.start));
    }
    const message = target.declaration as ProtoMessage;
    const usesMessageSet = messageSetWireFormat(message);
    const maxExtensionNumber = usesMessageSet ? maxMessageSetExtensionNumber : maxFieldNumber;
    const lexicalOptions = messageScopeOptions(scope, symbols);
    const usedNumbers = new Set<number>();
    for (const field of extension.fields) {
      if (field.group !== undefined && file.syntax !== "proto2") {
        diagnostics.push(issue(file, "invalid-declaration", "Groups are only available in Proto2.", field.span.start));
      }
      validateFeatureOptionScopes(field.options, "field", file, field.span.start, diagnostics);
      validateJsonNameOption(field, file, diagnostics);
      const jsonNameOption = lastOption(field.options, "json_name");
      if (file.isFromDescriptor !== true && jsonNameOption !== undefined) {
        diagnostics.push(issue(file, "invalid-option", "option json_name is not allowed on extension fields.", jsonNameOption.span.start));
      }
      const extensionRange = message.extensionRanges.find((range) => field.number >= range.start && field.number <= range.end);
      const fieldNameStyle = namingStyle(file, [...lexicalOptions, extensionRange?.options ?? [], field.options]);
      validateStyleName(field.name, "field", fieldNameStyle, file, field.span.start, diagnostics);
      const extensionValueType = scalarTypes.has(field.type)
        ? undefined
        : symbols.resolveType(field.type, scope, file);
      validateFieldDefaults(field, file, extensionValueType, diagnostics);
      validateFieldFeatureApplicability(field, file, extensionValueType, true, diagnostics);
      validateFieldOptions(field, file, extensionValueType, true, diagnostics);
      const packedOption = lastOption(field.options, "packed");
      if (packedOption !== undefined && file.syntax !== "editions") {
        if (packedOption.value === true && !isPackable(field, extensionValueType)) {
          diagnostics.push(issue(file, "invalid-option", "The packed option can only be specified for repeated primitive or enum fields.", packedOption.span.start));
        }
      }
      if (usesMessageSet) {
        if (field.label !== "optional" || field.group !== undefined || extensionValueType?.kind !== "message") {
          diagnostics.push(issue(file, "invalid-declaration", "Extensions of MessageSets must be optional messages.", field.span.start));
        }
      } else if (field.label === "required") {
        diagnostics.push(issue(file, "invalid-declaration", `Extension field ${field.name} cannot be required.`, field.span.start));
      }
      if (!field.labelSpecified && file.syntax === "proto2") diagnostics.push(issue(file, "invalid-declaration", `Proto2 extension field ${field.name} requires a cardinality label.`, field.span.start));
      if (field.mapKeyType !== undefined || field.oneof !== undefined) diagnostics.push(issue(file, "invalid-declaration", `Extension field ${field.name} cannot be a map or oneof member.`, field.span.start));
      if (field.number < 1 || field.number > maxExtensionNumber || (field.number >= firstForbiddenFieldNumber && field.number <= lastForbiddenFieldNumber)) {
        diagnostics.push(issue(file, "invalid-field-number", `Extension number ${field.number} is outside the permitted range.`, field.span.start));
      }
      const repeatedNumber = usedNumbers.has(field.number);
      if (repeatedNumber) diagnostics.push(issue(file, "invalid-field-number", `Extension number ${field.number} is repeated in the same declaration.`, field.span.start));
      usedNumbers.add(field.number);
      const extensionName = joinName(scope, field.name);
      const previousName = extensionNames.get(extensionName) ?? (symbols.has(extensionName) ? "a declared type" : undefined);
      if (previousName !== undefined) {
        diagnostics.push(issue(file, "duplicate-symbol", `Extension ${JSON.stringify(extensionName)} conflicts with ${previousName}.`, field.span.start));
      } else {
        extensionNames.set(extensionName, target.fullName);
      }
      const numberKey = `${target.fullName}\0${field.number}`;
      const previousNumber = extensionNumbers.get(numberKey);
      if (previousNumber !== undefined && !repeatedNumber) diagnostics.push(issue(file, "invalid-field-number", `Extension field ${field.name} reuses number ${field.number} already declared by ${previousNumber} for ${target.fullName}.`, field.span.start));
      else if (previousNumber === undefined) extensionNumbers.set(numberKey, extensionName);
      if (!message.extensionRanges.some((range) => field.number >= range.start && field.number <= range.end)) {
        diagnostics.push(issue(file, "invalid-field-number", `Extension field ${field.name} uses number ${field.number}, outside ${target.fullName}'s extension ranges.`, field.span.start));
      }
      if (message.reservedRanges.some((range) => field.number >= range.start && field.number <= range.end)) {
        diagnostics.push(issue(file, "invalid-field-number", `Extension field ${field.name} uses number ${field.number}, reserved by ${target.fullName}.`, field.span.start));
      }
      const declaration = extensionRange?.declarations.find((item) => item.number === field.number);
      const declarationRequired = extensionRange?.verification === "declaration"
        || (extensionRange?.declarations.length ?? 0) > 0;
      if (declarationRequired && declaration === undefined) {
        diagnostics.push(issue(file, "invalid-field-number", `Extension field ${field.name} requires a declaration in ${target.fullName}.`, field.span.start));
      }
      if (declaration !== undefined) {
        if (declaration.reserved) {
          diagnostics.push(issue(file, "invalid-field-number", `Extension field ${field.name} uses number ${field.number}, which is reserved by ${target.fullName}.`, field.span.start));
          continue;
        }
        if (declaration.fullName !== `.${extensionName}`) {
          diagnostics.push(issue(file, "invalid-declaration", `Extension ${extensionName} does not match declaration ${declaration.fullName} for number ${field.number}.`, field.span.start));
        }
        const extensionType = scalarTypes.has(field.type)
          ? field.type
          : symbols.resolveType(field.type, scope, file)?.fullName;
        if (extensionType !== undefined) {
          const declaredType = scalarTypes.has(declaration.type) ? declaration.type : declaration.type.slice(1);
          if (declaredType !== extensionType) diagnostics.push(issue(file, "invalid-declaration", `Extension ${extensionName} has type ${extensionType}, but its declaration specifies ${declaration.type}.`, field.span.start));
        }
        if (declaration.repeated !== (field.label === "repeated")) {
          diagnostics.push(issue(file, "invalid-declaration", `Extension ${extensionName} has different cardinality from its declaration.`, field.span.start));
        }
      }
      if (message.fields.some((candidate) => candidate.number === field.number)) {
        diagnostics.push(issue(file, "invalid-field-number", `Extension field ${field.name} reuses a number declared by ${target.fullName}.`, field.span.start));
      }
      if (!scalarTypes.has(field.type)) {
        const valueType = symbols.resolveType(field.type, scope, file);
        if (valueType === undefined || valueType.kind === "service") {
          diagnostics.push(issue(file, "unresolved-type", `Unknown extension field type ${JSON.stringify(field.type)}.`, field.span.start));
        } else {
          validateSymbolAccess(valueType, file, field.span.start, symbols, diagnostics);
        }
      }
    }
  };

  visitExtends(file.declarations, file.packageName ?? "", check);
}

function messageSetWireFormat(message: ProtoMessage): boolean {
  return lastOption(message.options, "message_set_wire_format")?.value === true;
}

function getFileDescriptors(
  files: Map<string, {
    messages: Map<string, MessageDescriptor>;
    enums: Map<string, EnumDescriptor>;
    services: Map<string, ServiceDescriptor>;
    extensions: Map<string, ExtensionDescriptor>;
  }>,
  fileName: string,
): {
  messages: Map<string, MessageDescriptor>;
  enums: Map<string, EnumDescriptor>;
  services: Map<string, ServiceDescriptor>;
  extensions: Map<string, ExtensionDescriptor>;
} {
  let descriptors = files.get(fileName);
  if (descriptors === undefined) {
    descriptors = { messages: new Map(), enums: new Map(), services: new Map(), extensions: new Map() };
    files.set(fileName, descriptors);
  }
  return descriptors;
}

function locationKey({ location }: ProtoDiagnostic): string {
  return `${location.source}:${location.line}:${location.column}`;
}

function issue(
  file: ProtoFile,
  code: ConstructorParameters<typeof ProtoDiagnostic>[0],
  message: string,
  location = file.span.start,
  severity: "error" | "warning" = "error",
): ProtoDiagnostic {
  return new ProtoDiagnostic(code, message, location, severity);
}

export type ProtoCompileOutcome =
  | ({ readonly ok: true } & ProtoCompileResult)
  | { readonly ok: false; readonly diagnostics: readonly ProtoDiagnostic[] };

/** Collect linking errors as data for tools that compile already parsed files. */
export function tryCompileProtoFiles(files: readonly ProtoFile[]): ProtoCompileOutcome {
  try {
    return { ok: true, ...compileProtoFilesWithDiagnostics(files) };
  } catch (error) {
    if (error instanceof ProtoCompileError) return { ok: false, diagnostics: error.diagnostics };
    throw error;
  }
}
