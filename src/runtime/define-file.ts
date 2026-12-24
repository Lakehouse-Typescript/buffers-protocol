import type {
  EnumDescriptor,
  ExtensionRange,
  FieldDescriptor,
  FileDescriptor,
  MessageDescriptor,
  MethodDescriptor,
  ProtoImport,
  ProtoOption,
  SourceSpan,
} from "../schema.js";
import { defaultRegistry } from "./registry.js";

type Loose<T, Defaulted extends keyof T> = Omit<T, Defaulted | "span"> & Partial<Pick<T, Defaulted>>;
type Positionless<T> = Omit<T, "span">;
type WithOptions<T> = Omit<T, "options"> & { readonly options?: readonly CompactOption[] };

export type CompactOption = Positionless<ProtoOption>;
export type CompactField = WithOptions<
  Loose<FieldDescriptor, "propertyName" | "jsonName" | "label" | "presence" | "packed">
>;
export type CompactExtensionRange = WithOptions<Positionless<Omit<ExtensionRange, "verification" | "declarations">>>;

export interface CompactMessage {
  readonly fullName: string;
  readonly fields?: readonly CompactField[];
  readonly reservedNames?: readonly string[];
  readonly oneofs?: readonly (readonly [name: string, options?: readonly CompactOption[]])[];
  readonly extensionRanges?: readonly CompactExtensionRange[];
  readonly options?: readonly CompactOption[];
}

export interface CompactEnum {
  readonly fullName: string;
  readonly values: readonly (readonly [name: string, number: number, options?: readonly CompactOption[]])[];
  /** All JSON names, if some differ from the value names. A later number wins. */
  readonly jsonNames?: readonly (readonly [jsonName: string, number: number])[];
  readonly allowAlias?: boolean;
  readonly open?: boolean;
  readonly options?: readonly CompactOption[];
}

/**
 * A file descriptor as the generator writes it: without source positions and
 * comments, and without what can be derived from the rest.
 */
export interface CompactFile extends Omit<FileDescriptor, "imports" | "options" | "span" | "messages" | "enums" | "services" | "extensions"> {
  readonly imports?: readonly (string | Positionless<ProtoImport>)[];
  readonly options?: readonly CompactOption[];
  readonly messages?: readonly CompactMessage[];
  readonly enums?: readonly CompactEnum[];
  readonly services?: readonly {
    readonly fullName: string;
    readonly methods: readonly WithOptions<Loose<MethodDescriptor, "clientStreaming" | "serverStreaming">>[];
    readonly options?: readonly CompactOption[];
  }[];
  readonly extensions?: readonly { readonly fullName: string; readonly extendee: string; readonly field: CompactField }[];
}

function camelCase(name: string): string {
  return name.replace(/_([a-zA-Z0-9])/g, (_, character: string) => character.toUpperCase());
}

/** Rebuilds the full descriptor of a generated file. Generated code calls this. */
export function defineFile(file: CompactFile): FileDescriptor {
  const position = { source: file.name, line: 0, column: 0 };
  const span: SourceSpan = { start: position, end: position };
  const options = (list: readonly CompactOption[] = []): ProtoOption[] => list.map((option) => ({ ...option, span }));
  const field = (compact: CompactField): FieldDescriptor => {
    const propertyName = compact.propertyName ?? camelCase(compact.name);
    return {
      ...compact,
      propertyName,
      jsonName: compact.jsonName ?? propertyName,
      label: compact.label ?? "optional",
      presence: compact.presence ?? "implicit",
      packed: compact.packed ?? false,
      utf8Validation: compact.utf8Validation ?? "verify",
      ...(typeof compact.type === "string" || "enum" in compact.type ? {} : { messageEncoding: compact.messageEncoding ?? "length-delimited" }),
      ...(compact.oneof === undefined ? {} : { oneofPropertyName: compact.oneofPropertyName ?? camelCase(compact.oneof) }),
      options: options(compact.options),
      span,
    };
  };
  const message = (compact: CompactMessage): MessageDescriptor => {
    const fields = (compact.fields ?? []).map(field);
    const oneofs = compact.oneofs ?? [];
    return {
      fullName: compact.fullName,
      fields,
      ...(compact.reservedNames === undefined ? {} : { reservedNames: compact.reservedNames }),
      fieldsByName: new Map(fields.map((item) => [item.name, item])),
      fieldsByPropertyName: new Map(fields.map((item) => [item.propertyName, item])),
      fieldsByNumber: new Map(fields.map((item) => [item.number, item])),
      oneofs: new Map(oneofs.map(([name]) => [name, fields.filter((item) => item.oneof === name)])),
      oneofOptions: new Map(oneofs.map(([name, list]) => [name, options(list)])),
      oneofSpans: new Map(oneofs.map(([name]) => [name, span])),
      extensionRanges: (compact.extensionRanges ?? []).map((range): ExtensionRange => (
        { ...range, verification: "unverified", declarations: [], options: options(range.options), span }
      )),
      syntax: file.syntax,
      ...(file.edition === undefined ? {} : { edition: file.edition }),
      options: options(compact.options),
      span,
    };
  };
  const byFullName = <Item extends { readonly fullName: string }>(items: readonly Item[]): Map<string, Item> =>
    new Map(items.map((item) => [item.fullName, item]));
  return {
    name: file.name,
    ...(file.packageName === undefined ? {} : { packageName: file.packageName }),
    syntax: file.syntax,
    ...(file.edition === undefined ? {} : { edition: file.edition }),
    imports: (file.imports ?? []).map((item) => (
      typeof item === "string" ? { path: item, modifier: "normal", span } : { ...item, span }
    )),
    options: options(file.options),
    span,
    messages: byFullName((file.messages ?? []).map(message)),
    enums: byFullName((file.enums ?? []).map((compact) => defineEnum(compact, options, span))),
    services: byFullName((file.services ?? []).map((service) => ({
      fullName: service.fullName,
      methods: service.methods.map((method) => ({
        ...method,
        clientStreaming: method.clientStreaming ?? false,
        serverStreaming: method.serverStreaming ?? false,
        options: options(method.options),
        span,
      })),
      options: options(service.options),
      span,
    }))),
    extensions: byFullName((file.extensions ?? []).map((extension) => (
      { ...extension, field: field(extension.field), fileName: file.name }
    ))),
  };
}

function defineEnum(
  compact: CompactEnum,
  options: (list?: readonly CompactOption[]) => ProtoOption[],
  span: SourceSpan,
): EnumDescriptor {
  const namesByNumber = new Map<number, string[]>();
  const jsonNameByNumber = new Map<number, string>();
  const numberByJsonName = new Map<string, number>();
  for (const [name, number] of compact.values) {
    namesByNumber.set(number, [...(namesByNumber.get(number) ?? []), name]);
  }
  for (const [jsonName, number] of compact.jsonNames ?? compact.values) {
    if (!jsonNameByNumber.has(number)) jsonNameByNumber.set(number, jsonName);
    numberByJsonName.set(jsonName, number);
  }
  return {
    fullName: compact.fullName,
    values: new Map(compact.values.map(([name, number]) => [name, number])),
    options: options(compact.options),
    valueOptions: new Map(compact.values.map(([name, , list]) => [name, options(list)])),
    span,
    valueSpans: new Map(compact.values.map(([name]) => [name, span])),
    namesByNumber,
    jsonNameByNumber,
    numberByJsonName,
    allowAlias: compact.allowAlias ?? false,
    open: compact.open ?? true,
  };
}

const compactSources = new WeakMap<FileDescriptor, string>();

/**
 * Registers a generated file. Each generated file also carries the files it
 * imports, so an equal copy keeps the descriptors that are registered already.
 */
export function registerCompactFile(compact: CompactFile): FileDescriptor {
  const source = JSON.stringify(compact, (_key, item: unknown) => {
    if (typeof item === "bigint") return `${item}n`;
    if (item instanceof Uint8Array) return Array.from(item);
    return typeof item === "number" && (!Number.isFinite(item) || Object.is(item, -0)) ? `number ${Object.is(item, -0) ? "-0" : item}` : item;
  });
  const registered = defaultRegistry.files.get(compact.name);
  const isSame = registered !== undefined && compactSources.get(registered) === source;
  const file = isSame ? registered : defineFile(compact);
  if (!isSame) compactSources.set(file, source);
  defaultRegistry.registerFile(file);
  return file;
}

/** The reverse of `defineFile`. The generator prints the result. */
export function compactFile(file: FileDescriptor): CompactFile {
  const list = <Item, Result>(items: Iterable<Item>, map: (item: Item) => Result): readonly Result[] | undefined => {
    const result = [...items].map(map);
    return result.length === 0 ? undefined : result;
  };
  const options = (items: readonly ProtoOption[] | undefined) => list(items ?? [], ({ span: _, ...option }) => option);
  const field = ({ span: _, ...item }: FieldDescriptor) => {
    const propertyName = camelCase(item.name);
    return clean({
      ...item,
      propertyName: unless(item.propertyName, propertyName),
      jsonName: unless(item.jsonName, item.propertyName),
      label: unless(item.label, "optional"),
      presence: unless(item.presence, "implicit"),
      packed: unless(item.packed, false),
      utf8Validation: unless(item.utf8Validation, "verify"),
      messageEncoding: unless(item.messageEncoding, "length-delimited"),
      oneofPropertyName: item.oneof === undefined ? undefined : unless(item.oneofPropertyName, camelCase(item.oneof)),
      options: options(item.options),
    });
  };
  return clean({
    name: file.name,
    packageName: file.packageName,
    syntax: file.syntax,
    edition: file.edition,
    imports: list(file.imports, ({ path, modifier }) => (modifier === "normal" ? path : { path, modifier })),
    options: options(file.options),
    messages: list(file.messages.values(), (message) => clean({
      fullName: message.fullName,
      fields: list(message.fields, field),
      reservedNames: message.reservedNames,
      oneofs: list(message.oneofs.keys(), (name) => pair(name, options(message.oneofOptions.get(name)))),
      extensionRanges: list(message.extensionRanges, ({ span: _, ...range }) => clean({ ...range, options: options(range.options) })),
      options: options(message.options),
    })),
    enums: list(file.enums.values(), (enumeration) => clean({
      fullName: enumeration.fullName,
      values: [...enumeration.values].map(([name, number]) => {
        const valueOptions = options(enumeration.valueOptions.get(name));
        return valueOptions === undefined ? [name, number] as const : [name, number, valueOptions] as const;
      }),
      jsonNames: customJsonNames(enumeration),
      allowAlias: unless(enumeration.allowAlias, false),
      open: unless(enumeration.open, true),
      options: options(enumeration.options),
    })),
    services: list(file.services.values(), (service) => clean({
      fullName: service.fullName,
      methods: service.methods.map(({ span: _, ...method }) => clean({
        ...method,
        clientStreaming: unless(method.clientStreaming, false),
        serverStreaming: unless(method.serverStreaming, false),
        options: options(method.options),
      })),
      options: options(service.options),
    })),
    extensions: list(file.extensions.values(), ({ fullName, extendee, field: item }) => ({ fullName, extendee, field: field(item) })),
  }) as CompactFile;
}

function customJsonNames({ values, namesByNumber, jsonNameByNumber, numberByJsonName }: EnumDescriptor) {
  const isUsual = numberByJsonName.size === values.size
    && [...numberByJsonName].every(([name, number]) => values.get(name) === number)
    && [...jsonNameByNumber].every(([number, name]) => namesByNumber.get(number)?.[0] === name);
  if (isUsual) return undefined;
  // The first name of a number is the one to write. Aliases can share or add names to read.
  const written = [...jsonNameByNumber].map(([number, name]) => [name, number] as const);
  const known = new Map(written);
  return [...written, ...[...numberByJsonName].filter(([name, number]) => known.get(name) !== number)];
}

function pair<Value>(name: string, value: Value | undefined): readonly [string] | readonly [string, Value] {
  return value === undefined ? [name] : [name, value];
}

function unless<Value>(value: Value, usual: Value): Value | undefined {
  return value === usual ? undefined : value;
}

function clean<Value extends object>(value: Value): Value {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as Value;
}
