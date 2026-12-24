import type {
  ProtoAggregate,
  ProtoConstant,
  ProtoDeclaration,
  ProtoEnum,
  ProtoEnumValue,
  ProtoField,
  ProtoFile,
  ProtoIdentifier,
  ProtoMessage,
  ProtoOption,
  SourceLocation,
} from "../schema.js";
import { isClosedEnum, joinName, normalizeFileName, parentScope, scalarTypes, SymbolTable, type SymbolEntry } from "./symbols.js";
import { parseProto } from "./parser.js";
import { standardProtoSources } from "./standard-protos.js";

type OptionTarget = "file" | "extension range" | "message" | "field" | "oneof" | "enum" | "enum entry" | "service" | "method";

export type OptionReporter = (
  file: ProtoFile,
  message: string,
  location: SourceLocation,
  severity?: "error" | "warning",
) => void;

const optionsMessages: Readonly<Record<OptionTarget, string>> = {
  file: "google.protobuf.FileOptions",
  "extension range": "google.protobuf.ExtensionRangeOptions",
  message: "google.protobuf.MessageOptions",
  field: "google.protobuf.FieldOptions",
  oneof: "google.protobuf.OneofOptions",
  enum: "google.protobuf.EnumOptions",
  "enum entry": "google.protobuf.EnumValueOptions",
  service: "google.protobuf.ServiceOptions",
  method: "google.protobuf.MethodOptions",
};

const integerRanges: ReadonlyMap<string, readonly [bigint, bigint]> = new Map([
  ...["int32", "sint32", "sfixed32"].map((type) => [type, [-(1n << 31n), (1n << 31n) - 1n]] as const),
  ...["int64", "sint64", "sfixed64"].map((type) => [type, [-(1n << 63n), (1n << 63n) - 1n]] as const),
  ...["uint32", "fixed32"].map((type) => [type, [0n, (1n << 32n) - 1n]] as const),
  ...["uint64", "fixed64"].map((type) => [type, [0n, (1n << 64n) - 1n]] as const),
]);

/** A field together with the table and scope that resolve its type. */
interface FieldRef {
  readonly field: ProtoField;
  readonly fullName: string;
  readonly scope: string;
  readonly file: ProtoFile;
  readonly symbols: SymbolTable;
}

interface MessageRef {
  readonly entry: SymbolEntry;
  readonly symbols: SymbolTable;
}

/** The option fields that are set so far. A leaf without content is `null`. */
type OptionTree = Map<string, OptionTree | null>;

/** A message option that `option (a).b = ...` statements fill step by step. */
interface PartialMessage {
  readonly name: string;
  readonly message: MessageRef;
  readonly option: ProtoOption;
}

interface OptionHolder {
  readonly file: ProtoFile;
  readonly target: OptionTarget;
  /** Extension names are searched from here outwards. */
  readonly scope: string;
  readonly location: SourceLocation;
}

let standardSymbols: SymbolTable | undefined;

/** The descriptor.proto that applies when the compiled files do not have one. */
function standardDescriptorSymbols(): SymbolTable {
  if (standardSymbols === undefined) {
    const name = "google/protobuf/descriptor.proto";
    const file = parseProto(standardProtoSources.get(name)!, name);
    standardSymbols = new SymbolTable();
    standardSymbols.filesByName.set(name, file);
    const add = (declarations: readonly ProtoDeclaration[], parentName: string): void => {
      for (const declaration of declarations) {
        if (declaration.kind === "extend") continue;
        const fullName = joinName(parentName, declaration.name);
        standardSymbols!.set(fullName, { kind: declaration.kind, fullName, file, declaration, parentName });
        if (declaration.kind === "message") add([...declaration.messages, ...declaration.enums], fullName);
      }
    };
    add(file.declarations, file.packageName!);
    for (const [fullName, entry] of standardSymbols) standardSymbols.names.set(fullName, entry);
  }
  return standardSymbols;
}

/** Checks the options of all files against the option messages, as protoc does. */
export function validateOptions(files: Iterable<ProtoFile>, symbols: SymbolTable, report: OptionReporter): void {
  for (const file of files) {
    if (file.isFromDescriptor === true || standardProtoSources.has(normalizeFileName(file.sourceName))) continue;
    new OptionChecker(file, symbols, report).checkFile();
  }
}

class OptionError extends Error {}

class OptionChecker {
  constructor(
    private readonly file: ProtoFile,
    private readonly symbols: SymbolTable,
    private readonly report: OptionReporter,
  ) {}

  checkFile(): void {
    const { file } = this;
    const scope = file.packageName ?? "";
    this.checkOptions(file.options, "file", scope, file.span.start);
    this.checkOptionImports();
    this.checkDeclarations(file.declarations, scope);
  }

  private checkDeclarations(declarations: readonly ProtoDeclaration[], scope: string): void {
    for (const declaration of declarations) {
      if (declaration.kind === "message") this.checkMessage(declaration, scope);
      else if (declaration.kind === "enum") this.checkEnum(declaration, scope);
      else if (declaration.kind === "extend") {
        for (const field of declaration.fields) this.checkField(field, scope);
        this.checkDeclarations(declaration.groups ?? [], scope);
      } else {
        this.checkOptions(declaration.options, "service", scope, declaration.span.start);
        const serviceScope = joinName(scope, declaration.name);
        for (const method of declaration.methods) this.checkOptions(method.options, "method", serviceScope, method.span.start);
      }
    }
  }

  private checkMessage(message: ProtoMessage, scope: string): void {
    const messageScope = joinName(scope, message.name);
    this.checkOptions(message.options, "message", scope, message.span.start);
    for (const field of message.fields) this.checkField(field, messageScope);
    for (const oneof of message.oneofs) this.checkOptions(oneof.options, "oneof", messageScope, oneof.span.start);
    for (const range of message.extensionRanges) this.checkOptions(range.options, "extension range", scope, range.span.start);
    this.checkDeclarations([...message.messages, ...message.enums, ...message.extends], messageScope);
  }

  private checkEnum(declaration: ProtoEnum, scope: string): void {
    this.checkOptions(declaration.options, "enum", scope, declaration.span.start);
    for (const value of declaration.values) {
      this.checkOptions(value.options, "enum entry", scope, value.span.start);
      this.checkFeatureSupport(value, joinName(scope, value.name));
    }
  }

  private checkField(field: ProtoField, scope: string): void {
    if (field.options.length === 0) return;
    // These two look like options, but they are parts of the field descriptor.
    const options = field.options.filter((option) => option.name !== "default" && option.name !== "json_name");
    this.checkOptions(options, "field", scope, field.span.start);
    this.checkFeatureSupport(field, joinName(scope, field.name));
  }

  private checkOptions(options: readonly ProtoOption[], target: OptionTarget, scope: string, location: SourceLocation): void {
    if (options.length === 0) return;
    const holder: OptionHolder = { file: this.file, target, scope, location };
    const tree: OptionTree = new Map();
    const partial = new Map<OptionTree, PartialMessage>();
    for (const option of options) {
      // The linker checks the standard features.
      if (option.name === "features" || (option.name.startsWith("features.") && !option.name.includes("("))) continue;
      try {
        this.interpret(option, holder, tree, partial);
      } catch (error) {
        if (!(error instanceof OptionError)) throw error;
        this.report(this.file, error.message, option.span.start);
      }
    }
    for (const [fields, { name, message, option }] of partial) {
      const missing = missingFields(message, fields);
      if (missing.length > 0) this.report(this.file, `Option ${JSON.stringify(name)} is missing required fields: ${missing.join(", ")}`, option.span.start);
    }
  }

  private interpret(option: ProtoOption, holder: OptionHolder, root: OptionTree, partial: Map<OptionTree, PartialMessage>): void {
    const parts = option.name.match(/\([^)]*\)|[^.()]+/g) ?? [];
    if (parts[0] === "uninterpreted_option") throw new OptionError('Option must not use reserved name "uninterpreted_option".');
    let message = this.optionsMessage(optionsMessages[holder.target]);
    let tree = root;
    for (const [index, part] of parts.entries()) {
      const name = parts.slice(0, index + 1).join(".");
      const ref = part.startsWith("(")
        ? this.extensionField(part.slice(1, -1), holder.scope, message)
        : this.messageField(message, part);
      if (ref === undefined) {
        throw new OptionError(`Option ${JSON.stringify(name)} unknown. Ensure that your proto definition file imports the proto which defines the option.`);
      }
      if (parts[0] === "features" && ref.file === this.file) {
        throw new OptionError(`Feature ${JSON.stringify(name)} can't be used in the same file it's defined in.`);
      }
      this.checkUse(ref, holder, option.span.start);
      if (index === parts.length - 1) {
        const previous = tree.get(ref.fullName);
        if (previous !== undefined && !isRepeated(ref.field)) throw new OptionError(`Option ${JSON.stringify(name)} was already set.`);
        tree.set(ref.fullName, this.checkOptionValue(ref, option, name, holder));
        return;
      }
      const type = this.fieldType(ref);
      if (type?.kind !== "message" || ref.field.mapKeyType !== undefined) throw new OptionError(`Option ${JSON.stringify(name)} is an atomic type, not a message.`);
      if (isRepeated(ref.field)) {
        throw new OptionError(`Option field ${JSON.stringify(name)} is a repeated message. Repeated message options must be initialized using an aggregate value.`);
      }
      message = { entry: type, symbols: ref.symbols };
      let next = tree.get(ref.fullName);
      if (next === undefined || next === null) tree.set(ref.fullName, next = new Map());
      partial.set(next, { name, message, option });
      tree = next;
    }
  }

  private optionsMessage(fullName: string): MessageRef {
    const entry = this.symbols.get(fullName);
    if (entry?.kind === "message") return { entry, symbols: this.symbols };
    const symbols = standardDescriptorSymbols();
    return { entry: symbols.get(fullName)!, symbols };
  }

  private messageField(message: MessageRef, name: string): FieldRef | undefined {
    const field = (message.entry.declaration as ProtoMessage).fields.find((item) => item.name === name);
    if (field !== undefined) return fieldRef(message, field);
    // A project may have an older copy of descriptor.proto.
    const standard = standardDescriptorSymbols();
    const entry = message.symbols === standard ? undefined : standard.get(message.entry.fullName);
    return entry?.kind === "message" ? this.messageField({ entry, symbols: standard }, name) : undefined;
  }

  private extensionField(name: string, scope: string, message: MessageRef): FieldRef | undefined {
    const entry = this.symbols.resolveExtension(name, scope, this.file);
    if (entry === undefined) return undefined;
    const extendee = this.symbols.resolveType(entry.extendee, entry.scope, entry.file);
    if (extendee?.fullName !== message.entry.fullName) {
      throw new OptionError(`Option field "(${name})" is not a field or extension of message ${JSON.stringify((message.entry.declaration as ProtoMessage).name)}.`);
    }
    return { field: entry.field, fullName: entry.fullName, scope: entry.scope, file: entry.file, symbols: this.symbols };
  }

  private fieldType(ref: FieldRef): SymbolEntry | undefined {
    return scalarTypes.has(ref.field.type) ? undefined : ref.symbols.resolveType(ref.field.type, ref.scope, ref.file);
  }

  private checkOptionValue(ref: FieldRef, option: ProtoOption, name: string, holder: OptionHolder): OptionTree | null {
    const { value } = option;
    const { type } = ref.field;
    const describe = `option ${JSON.stringify(ref.fullName)}`;
    const typeEntry = this.fieldType(ref);
    if (typeEntry?.kind === "message") {
      if (!isAggregate(value)) {
        throw new OptionError(`Option ${JSON.stringify(name)} is a message. To set the entire message, use syntax like "${name} = { <proto text format> }". To set fields within it, use syntax like "${name}.foo = value".`);
      }
      try {
        return ref.field.mapKeyType === undefined
          ? this.checkAggregate({ entry: typeEntry, symbols: ref.symbols }, value, holder, option.span.start)
          : this.checkMapEntry(ref, value, holder, option.span.start);
      } catch (error) {
        if (error instanceof OptionError) throw new OptionError(`Error while parsing option value for ${JSON.stringify(name)}: ${error.message}`);
        throw error;
      }
    }
    if (typeEntry?.kind === "enum") {
      const valueName = identifierText(value);
      if (valueName === undefined) throw new OptionError(`Value must be identifier for enum-valued ${describe}.`);
      const enumValue = (typeEntry.declaration as ProtoEnum).values.find((item) => item.name === valueName);
      if (enumValue === undefined) {
        throw new OptionError(`Enum type ${JSON.stringify(typeEntry.fullName)} has no value named ${JSON.stringify(valueName)} for ${describe}.`);
      }
      this.checkLifetime(enumValue.options, joinName(typeEntry.parentName, valueName), option.span.start);
      return null;
    }
    const range = integerRanges.get(type);
    if (range !== undefined) {
      const integer = option.numericValueKind === "number" ? undefined : integerValue(value);
      if (integer === undefined || (range[0] === 0n && (integer < 0n || option.numericValueSign === "negative"))) {
        throw new OptionError(`Value must be integer, from ${range[0]} to ${range[1]}, for ${type} ${describe}.`);
      }
      if (integer < range[0] || integer > range[1]) {
        throw new OptionError(`Value out of range, ${range[0]} to ${range[1]}, for ${type} ${describe}.`);
      }
    } else if (type === "bool") {
      if (typeof value !== "boolean") {
        throw new OptionError(identifierText(value) === undefined
          ? `Value must be identifier for boolean ${describe}.`
          : `Value must be "true" or "false" for boolean ${describe}.`);
      }
    } else if (type === "float" || type === "double") {
      if (typeof value !== "number" && typeof value !== "bigint") throw new OptionError(`Value must be number for ${type} ${describe}.`);
    } else if (typeof value !== "string" && !(value instanceof Uint8Array)) {
      throw new OptionError(`Value must be quoted string for ${type} ${describe}.`);
    }
    return null;
  }

  /** Checks a value in braces by the rules of the text format. */
  private checkAggregate(message: MessageRef, value: ProtoAggregate, holder: OptionHolder, location: SourceLocation): OptionTree {
    const declaration = message.entry.declaration as ProtoMessage;
    const tree: OptionTree = new Map();
    const oneofs = new Map<string, string>();
    for (const entry of value.entries) {
      const isBracketed = entry.name.startsWith("[");
      const name = isBracketed ? entry.name.slice(1, -1) : entry.name;
      if (isBracketed && name.includes("/")) {
        this.checkAny(message, name, entry.value, holder, location);
        continue;
      }
      const ref = isBracketed
        ? this.aggregateExtension(message, name)
        : this.messageField(message, name) ?? groupField(message, name);
      if (ref === undefined) {
        if (!isBracketed && declaration.reservedNames.includes(name)) continue;
        throw new OptionError(isBracketed
          ? `Extension ${JSON.stringify(name)} is not defined or is not an extension of ${JSON.stringify(message.entry.fullName)}.`
          : `Message type ${JSON.stringify(message.entry.fullName)} has no field named ${JSON.stringify(name)}.`);
      }
      const repeated = isRepeated(ref.field);
      if (!repeated && tree.has(ref.fullName)) throw new OptionError(`Non-repeated field ${JSON.stringify(name)} is specified multiple times.`);
      if (ref.field.oneof !== undefined) {
        const other = oneofs.get(ref.field.oneof);
        if (other !== undefined) {
          throw new OptionError(`Field ${JSON.stringify(name)} is specified along with field ${JSON.stringify(other)}, another member of oneof ${JSON.stringify(ref.field.oneof)}.`);
        }
        oneofs.set(ref.field.oneof, name);
      }
      this.checkUse(ref, holder, location);
      if (!repeated) tree.set(ref.fullName, this.checkAggregateValue(ref, name, entry.value, holder, location));
      else {
        tree.set(ref.fullName, null);
        for (const item of isList(entry.value) ? entry.value : [entry.value]) this.checkAggregateValue(ref, name, item, holder, location);
      }
    }
    const missing = missingFields(message, tree);
    if (missing.length > 0) throw new OptionError(`Message missing required fields: ${missing.join(", ")}`);
    return tree;
  }

  private checkAny(message: MessageRef, url: string, value: ProtoConstant, holder: OptionHolder, location: SourceLocation): void {
    if (message.entry.fullName !== "google.protobuf.Any") {
      throw new OptionError(`Message type ${JSON.stringify(message.entry.fullName)} has no field named ${JSON.stringify(url)}.`);
    }
    const typeName = url.slice(url.lastIndexOf("/") + 1);
    const type = this.symbols.get(typeName);
    if (type?.kind !== "message") throw new OptionError(`Could not find type ${JSON.stringify(url)} stored in google.protobuf.Any.`);
    if (!isAggregate(value)) throw new OptionError(`Expected "{" for ${JSON.stringify(url)}.`);
    this.checkAggregate({ entry: type, symbols: this.symbols }, value, holder, location);
  }

  private aggregateExtension(message: MessageRef, name: string): FieldRef | undefined {
    const scope = parentScope(message.entry.fullName);
    const entry = this.symbols.resolveExtension(name, scope, this.file);
    if (entry !== undefined) {
      const extendee = this.symbols.resolveType(entry.extendee, entry.scope, entry.file);
      return extendee?.fullName === message.entry.fullName
        ? { field: entry.field, fullName: entry.fullName, scope: entry.scope, file: entry.file, symbols: this.symbols }
        : undefined;
    }
    // A MessageSet item may be named by its message type.
    const type = this.symbols.resolveType(name, scope, this.file);
    if (type?.kind !== "message") return undefined;
    for (const extension of (type.declaration as ProtoMessage).extends) {
      const extendee = this.symbols.resolveType(extension.extendee, type.fullName, type.file);
      if (extendee?.fullName !== message.entry.fullName) continue;
      const field = extension.fields.find((item) => this.symbols.resolveType(item.type, type.fullName, type.file) === type);
      if (field !== undefined) {
        return { field, fullName: joinName(type.fullName, field.name), scope: type.fullName, file: type.file, symbols: this.symbols };
      }
    }
    return undefined;
  }

  private checkMapEntry(ref: FieldRef, value: ProtoAggregate, holder: OptionHolder, location: SourceLocation): null {
    const seen = new Set<string>();
    for (const entry of value.entries) {
      if (entry.name !== "key" && entry.name !== "value") throw new OptionError(`Map entry of field ${JSON.stringify(ref.fullName)} has no field named ${JSON.stringify(entry.name)}.`);
      if (seen.has(entry.name)) throw new OptionError(`Non-repeated field ${JSON.stringify(entry.name)} is specified multiple times.`);
      seen.add(entry.name);
      const { mapKeyType, ...field } = ref.field;
      this.checkAggregateValue({
        ...ref,
        field: { ...field, label: "optional", type: entry.name === "key" ? mapKeyType! : field.type },
      }, entry.name, entry.value, holder, location);
    }
    return null;
  }

  private checkAggregateValue(
    ref: FieldRef,
    name: string,
    value: ProtoConstant,
    holder: OptionHolder,
    location: SourceLocation,
  ): OptionTree | null {
    const expected = (description: string): OptionError => new OptionError(`Expected ${description} for field ${JSON.stringify(name)}.`);
    const { type } = ref.field;
    const typeEntry = this.fieldType(ref);
    if (ref.field.mapKeyType !== undefined || typeEntry?.kind === "message") {
      if (!isAggregate(value)) throw expected('"{"');
      return ref.field.mapKeyType === undefined
        ? this.checkAggregate({ entry: typeEntry!, symbols: ref.symbols }, value, holder, location)
        : this.checkMapEntry(ref, value, holder, location);
    }
    if (typeEntry?.kind === "enum") {
      const enumType = typeEntry.declaration as ProtoEnum;
      const valueName = identifierText(value);
      const integer = integerValue(value);
      if (valueName === undefined && integer === undefined) throw expected("integer or identifier");
      const enumValue = enumType.values.find((item) => valueName === undefined ? BigInt(item.number) === integer : item.name === valueName);
      if (enumValue === undefined && (valueName !== undefined || isClosedEnum(typeEntry))) {
        throw new OptionError(`Unknown enumeration value of ${JSON.stringify(valueName ?? String(integer))} for field ${JSON.stringify(name)}.`);
      }
      if (enumValue !== undefined) this.checkLifetime(enumValue.options, joinName(typeEntry.parentName, enumValue.name), location);
      return null;
    }
    const range = integerRanges.get(type);
    if (range !== undefined) {
      const integer = integerValue(value);
      if (integer === undefined) throw expected("integer");
      if (integer < range[0] || integer > range[1]) throw new OptionError(`Integer out of range (${integer}) for field ${JSON.stringify(name)}.`);
    } else if (type === "bool") {
      const text = identifierText(value);
      if (value !== 0n && value !== 1n && !["true", "True", "t", "false", "False", "f"].includes(text ?? "")) throw expected("a boolean");
    } else if (type === "float" || type === "double") {
      if (typeof value !== "number" && typeof value !== "bigint" && !/^(?:inf|infinity|nan)$/i.test(identifierText(value) ?? "")) throw expected("a number");
    } else if (typeof value !== "string" && !(value instanceof Uint8Array)) {
      throw expected("a string");
    }
    return null;
  }

  private checkUse(ref: FieldRef, holder: OptionHolder, location: SourceLocation): void {
    if (ref.field.options.length === 0) return;
    const targets = optionIdentifiers(ref.field.options, "targets");
    if (targets.length > 0 && !targets.includes(`TARGET_TYPE_${holder.target.toUpperCase().replace(" ", "_")}`)) {
      throw new OptionError(`Option ${ref.fullName} cannot be set on an entity of type \`${holder.target}\`.`);
    }
    this.checkLifetime(ref.field.options, ref.fullName, location);
  }

  private checkLifetime(options: readonly ProtoOption[], fullName: string, location: SourceLocation): void {
    const support = featureSupport(options);
    if (support === undefined) return;
    const edition = fileEdition(this.file);
    const text = editionText(edition);
    if (support.introduced !== undefined && edition < support.introduced) {
      throw new OptionError(`${fullName} wasn't introduced until edition ${editionText(support.introduced)} and can't be used in edition ${text}`);
    }
    if (support.removed !== undefined && edition >= support.removed) {
      throw new OptionError(`${fullName} has been removed in edition ${editionText(support.removed)}${support.removalError === undefined ? "" : `: ${support.removalError}`}`);
    }
    if (support.deprecated !== undefined && edition >= support.deprecated) {
      this.report(this.file, `${fullName} has been deprecated in edition ${editionText(support.deprecated)}: ${support.warning ?? ""}`, location, "warning");
    }
  }

  /** Checks a `feature_support` option where it is declared. */
  private checkFeatureSupport(declaration: ProtoField | ProtoEnumValue, fullName: string): void {
    const support = featureSupport(declaration.options);
    if (support === undefined) return;
    const { introduced = 0, deprecated, removed, warning, removalError } = support;
    const message = deprecated !== undefined && deprecated < introduced ? "was deprecated before it was introduced."
      : deprecated !== undefined && warning === undefined ? "is deprecated but does not specify a deprecation warning."
        : deprecated === undefined && warning !== undefined ? "specifies a deprecation warning but is not marked deprecated in any edition."
          : removed !== undefined && (deprecated ?? 0) >= removed ? "was deprecated after it was removed."
            : removed !== undefined && removed < introduced ? "was removed before it was introduced."
              : removed !== undefined && removed !== introduced && removalError === undefined ? "has been removed but does not specify a removal error."
                : removed === undefined && removalError !== undefined ? "specifies a removal error but is not marked removed in any edition."
                  : undefined;
    if (message !== undefined) this.report(this.file, `${fullName} ${message}`, declaration.span.start);
  }

  /** `import option` files may not declare options that redact other fields. */
  private checkOptionImports(): void {
    for (const imported of this.file.imports) {
      if (imported.modifier !== "option") continue;
      const target = this.symbols.filesByName.get(normalizeFileName(imported.path));
      if (target === undefined) continue;
      for (const entry of this.symbols.names.values()) {
        if (entry.kind !== "extension" || entry.file !== target) continue;
        if (!this.redacts({ ...entry, symbols: this.symbols }, new Set())) continue;
        this.report(this.file, `Option dependency ${target.sourceName} contains a custom option ${entry.fullName} marked debug_redact, which is used to mark fields that need to be redacted in debug string APIs. Switch to a regular import or remove the debug_redact annotation to avoid potentially leaking sensitive data.`, imported.span.start);
        break;
      }
    }
  }

  private redacts(ref: FieldRef, visited: Set<SymbolEntry>): boolean {
    const type = this.fieldType(ref);
    if (type === undefined || visited.has(type)) return false;
    visited.add(type);
    return type.kind === "enum"
      ? (type.declaration as ProtoEnum).values.some((value) => value.options.some((option) => option.name === "debug_redact" && option.value === true))
      : type.kind === "message" && (type.declaration as ProtoMessage).fields.some((field) => this.redacts(fieldRef({ entry: type, symbols: ref.symbols }, field), visited));
  }
}

function missingFields({ entry }: MessageRef, tree: OptionTree): string[] {
  return (entry.declaration as ProtoMessage).fields
    .filter((field) => field.label === "required" && !tree.has(joinName(entry.fullName, field.name)))
    .map((field) => field.name);
}

function fieldRef(message: MessageRef, field: ProtoField): FieldRef {
  const { entry, symbols } = message;
  return { field, fullName: joinName(entry.fullName, field.name), scope: entry.fullName, file: entry.file, symbols };
}

/** The text format names a group field by its type. */
function groupField(message: MessageRef, name: string): FieldRef | undefined {
  const field = (message.entry.declaration as ProtoMessage).fields.find((item) => item.group?.name === name);
  return field === undefined ? undefined : fieldRef(message, field);
}

function isRepeated(field: ProtoField): boolean {
  return field.label === "repeated" || field.mapKeyType !== undefined;
}

function isAggregate(value: ProtoConstant): value is ProtoAggregate {
  return typeof value === "object" && "entries" in value && !isList(value) && !(value instanceof Uint8Array);
}

function isList(value: ProtoConstant): value is readonly ProtoConstant[] {
  return Array.isArray(value);
}

function integerValue(value: ProtoConstant): bigint | undefined {
  if (typeof value === "bigint") return value;
  return typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value) : undefined;
}

/** The text of an identifier value, also of one that the parser converted. */
function identifierText(value: ProtoConstant): string | undefined {
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number") return Number.isNaN(value) ? "nan" : value === Infinity ? "inf" : undefined;
  return typeof value === "object" && "identifier" in value ? (value as ProtoIdentifier).identifier : undefined;
}

function optionIdentifiers(options: readonly ProtoOption[], name: string): readonly string[] {
  return options
    .filter((option) => option.name === name)
    .flatMap((option) => isList(option.value) ? option.value : [option.value])
    .flatMap((value) => identifierText(value) ?? []);
}

interface FeatureSupport {
  readonly introduced: number | undefined;
  readonly deprecated: number | undefined;
  readonly warning: string | undefined;
  readonly removed: number | undefined;
  readonly removalError: string | undefined;
}

function featureSupport(options: readonly ProtoOption[]): FeatureSupport | undefined {
  const values = new Map<string, ProtoConstant>();
  for (const option of options) {
    if (option.name === "feature_support" && isAggregate(option.value)) {
      for (const entry of option.value.entries) values.set(entry.name, entry.value);
    } else if (option.name.startsWith("feature_support.")) {
      values.set(option.name.slice("feature_support.".length), option.value);
    }
  }
  if (values.size === 0) return undefined;
  const edition = (name: string): number | undefined => {
    const value = values.get(name);
    return value === undefined ? undefined : editionOrder(identifierText(value) ?? "");
  };
  const text = (name: string): string | undefined => {
    const value = values.get(name);
    return typeof value === "string" ? value : undefined;
  };
  return {
    introduced: edition("edition_introduced"),
    deprecated: edition("edition_deprecated"),
    warning: text("deprecation_warning"),
    removed: edition("edition_removed"),
    removalError: text("removal_error"),
  };
}

const namedEditions = new Map([
  ["EDITION_UNKNOWN", 0], ["EDITION_LEGACY", 900], ["EDITION_PROTO2", 998], ["EDITION_PROTO3", 999],
  ["EDITION_UNSTABLE", 9999], ["EDITION_MAX", Number.MAX_SAFE_INTEGER],
]);

function editionOrder(name: string): number | undefined {
  const digits = /^EDITION_(\d+)/.exec(name);
  return namedEditions.get(name) ?? (digits === null ? undefined : Number(digits[1]));
}

function fileEdition(file: ProtoFile): number {
  return file.edition ?? (file.syntax === "proto3" ? 999 : 998);
}

function editionText(edition: number): string {
  for (const [name, order] of namedEditions) if (order === edition) return name.slice("EDITION_".length);
  return String(edition);
}
