import type {
  ProtoDeclaration,
  ProtoEnum,
  ProtoExtend,
  ProtoField,
  ProtoFile,
  ProtoMessage,
  ProtoService,
  ScalarType,
  SourceLocation,
} from "../schema.js";

export const scalarTypes: ReadonlySet<string> = new Set<ScalarType>([
  "double", "float", "int32", "int64", "uint32", "uint64", "sint32", "sint64",
  "fixed32", "fixed64", "sfixed32", "sfixed64", "bool", "string", "bytes",
]);

/** A type declared in a file. */
export interface SymbolEntry {
  readonly kind: "message" | "enum" | "service";
  readonly fullName: string;
  readonly file: ProtoFile;
  readonly declaration: ProtoMessage | ProtoEnum | ProtoService;
  readonly parentName: string;
}

export interface ExtensionEntry {
  readonly kind: "extension";
  readonly fullName: string;
  readonly file: ProtoFile;
  readonly field: ProtoField;
  readonly extendee: string;
  readonly scope: string;
}

interface MemberEntry {
  readonly kind: "enum value" | "field" | "oneof" | "method";
  readonly fullName: string;
  readonly file: ProtoFile;
}

export type NameEntry = SymbolEntry | ExtensionEntry | MemberEntry;

export interface NameConflict {
  readonly fullName: string;
  readonly file: ProtoFile;
  readonly location: SourceLocation;
  readonly previous: ProtoFile;
  readonly isPackage: boolean;
}

interface Visibility {
  readonly files: ReadonlySet<ProtoFile>;
  readonly optionFiles: ReadonlySet<ProtoFile>;
  readonly packages: ReadonlySet<string>;
}

/**
 * Every name of a set of files, with the lookup rules of protoc: a name is
 * searched from the innermost scope outwards, only the first part of a dotted
 * name selects the scope, and names from files that are not imported are
 * invisible.
 */
export class SymbolTable extends Map<string, SymbolEntry> {
  readonly names = new Map<string, NameEntry>();
  readonly filesByName = new Map<string, ProtoFile>();
  readonly conflicts: NameConflict[] = [];
  private readonly visibility = new Map<ProtoFile, Visibility>();
  private allPackages: ReadonlySet<string> | undefined;

  /** Adds the names of `file` that are not types. The types must be present. */
  addMembers(file: ProtoFile): void {
    const add = (entry: NameEntry, location: SourceLocation): void => {
      const previous = this.names.get(entry.fullName) ?? this.get(entry.fullName);
      if (previous === undefined) this.names.set(entry.fullName, entry);
      // Conflicts between other kinds of names have their own checks.
      else if (entry.kind === "enum value" || previous.kind === "enum value") {
        this.conflicts.push({ fullName: entry.fullName, file, location, previous: previous.file, isPackage: false });
      }
    };
    const addEnum = (declaration: ProtoEnum, scope: string): void => {
      const own = new Set<string>();
      for (const value of declaration.values) {
        if (own.has(value.name)) continue;
        own.add(value.name);
        // The values of an enum are its siblings, not its children.
        add({ kind: "enum value", fullName: joinName(scope, value.name), file }, value.span.start);
      }
    };
    const addExtend = (extension: ProtoExtend, scope: string): void => {
      for (const field of extension.fields) {
        add({
          kind: "extension", fullName: joinName(scope, field.name), file, field, extendee: extension.extendee, scope,
        }, field.span.start);
      }
      for (const group of extension.groups ?? []) addMessage(group, scope);
    };
    const addMessage = (declaration: ProtoMessage, parent: string): void => {
      const scope = joinName(parent, declaration.name);
      for (const field of declaration.fields) add({ kind: "field", fullName: joinName(scope, field.name), file }, field.span.start);
      for (const oneof of declaration.oneofs) add({ kind: "oneof", fullName: joinName(scope, oneof.name), file }, oneof.span.start);
      for (const nested of declaration.messages) addMessage(nested, scope);
      for (const nested of declaration.enums) addEnum(nested, scope);
      for (const extension of declaration.extends) addExtend(extension, scope);
    };
    const scope = file.packageName ?? "";
    for (const declaration of file.declarations) {
      if (declaration.kind === "message") addMessage(declaration, scope);
      else if (declaration.kind === "enum") addEnum(declaration, scope);
      else if (declaration.kind === "extend") addExtend(declaration, scope);
      else {
        for (const method of declaration.methods) {
          add({ kind: "method", fullName: joinName(joinName(scope, declaration.name), method.name), file }, method.span.start);
        }
      }
    }
  }

  /** Reports packages that have the name of something else. */
  checkPackages(files: Iterable<ProtoFile>): void {
    for (const file of files) {
      if (file.packageName === undefined) continue;
      for (const name of packagePrefixes(file.packageName)) {
        const previous = this.names.get(name) ?? this.get(name);
        if (previous === undefined) continue;
        this.conflicts.push({ fullName: name, file, location: file.span.start, previous: previous.file, isPackage: true });
      }
    }
  }

  /**
   * Finds a type as protoc does. If no visible type matches, this returns the
   * match among all files, so the caller can name the missing import.
   */
  resolveType(name: string, scope: string, file: ProtoFile): SymbolEntry | undefined {
    const entry = this.lookup(name, scope, file, true) ?? this.lookup(name, scope, undefined, true);
    return entry !== undefined && isType(entry) ? entry : undefined;
  }

  /** Finds an extension for an option name or an aggregate field. */
  resolveExtension(name: string, scope: string, file: ProtoFile | undefined): ExtensionEntry | undefined {
    const entry = this.lookup(name, scope, file, false);
    return entry?.kind === "extension" ? entry : undefined;
  }

  isVisible(target: ProtoFile, from: ProtoFile): boolean {
    return target === from || this.visibilityOf(from).files.has(target);
  }

  private lookup(name: string, scope: string, file: ProtoFile | undefined, typesOnly: boolean): NameEntry | undefined {
    if (name.startsWith(".")) return this.find(name.slice(1), file);
    const separator = name.indexOf(".");
    const first = separator < 0 ? name : name.slice(0, separator);
    for (let current = scope; ; current = parentScope(current)) {
      const candidate = joinName(current, first);
      const found = this.find(candidate, file);
      if (separator >= 0) {
        if (found === undefined ? this.isPackage(candidate, file) : isType(found)) {
          return this.find(joinName(current, name), file);
        }
      } else if (found !== undefined && (!typesOnly || isType(found))) {
        return found;
      }
      if (current === "") return undefined;
    }
  }

  private find(fullName: string, file: ProtoFile | undefined): NameEntry | undefined {
    const entry = this.names.get(fullName) ?? this.get(fullName);
    if (entry === undefined || file === undefined || entry.file === file) return entry;
    const visibility = this.visibilityOf(file);
    return visibility.files.has(entry.file) || (entry.kind === "extension" && visibility.optionFiles.has(entry.file))
      ? entry
      : undefined;
  }

  private isPackage(name: string, file: ProtoFile | undefined): boolean {
    if (file !== undefined) return this.visibilityOf(file).packages.has(name);
    this.allPackages ??= packagesOf(this.filesByName.values());
    return this.allPackages.has(name);
  }

  private visibilityOf(file: ProtoFile): Visibility {
    let visibility = this.visibility.get(file);
    if (visibility === undefined) {
      const files = new Set<ProtoFile>();
      const optionFiles = new Set<ProtoFile>();
      for (const imported of file.imports) {
        const target = this.filesByName.get(normalizeFileName(imported.path));
        if (target !== undefined) this.addPublicImports(target, imported.modifier === "option" ? optionFiles : files);
      }
      visibility = { files, optionFiles, packages: packagesOf([file, ...files, ...optionFiles]) };
      this.visibility.set(file, visibility);
    }
    return visibility;
  }

  private addPublicImports(file: ProtoFile, result: Set<ProtoFile>): void {
    if (result.has(file)) return;
    result.add(file);
    for (const imported of file.imports) {
      const target = imported.modifier === "public" ? this.filesByName.get(normalizeFileName(imported.path)) : undefined;
      if (target !== undefined) this.addPublicImports(target, result);
    }
  }
}

export function isType(entry: NameEntry): entry is SymbolEntry {
  return entry.kind === "message" || entry.kind === "enum" || entry.kind === "service";
}

/** Closed enums keep unknown numbers out of the field. */
export function isClosedEnum({ file, declaration }: SymbolEntry): boolean {
  if (file.syntax !== "editions") return file.syntax === "proto2";
  const configured = [...file.options, ...declaration.options].filter((option) => option.name === "features.enum_type").at(-1)?.value;
  return typeof configured === "object" && "identifier" in configured && configured.identifier === "CLOSED";
}

export function joinName(scope: string, name: string): string {
  return scope === "" ? name : `${scope}.${name}`;
}

export function parentScope(scope: string): string {
  return scope.slice(0, Math.max(0, scope.lastIndexOf(".")));
}

export function normalizeFileName(name: string): string {
  const parts: string[] = [];
  for (const part of name.replaceAll("\\", "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

/** Calls `visit` for each `extend` block, including the ones inside groups. */
export function visitExtends(
  declarations: readonly ProtoDeclaration[],
  packageName: string,
  visit: (extension: ProtoExtend, scope: string) => void,
): void {
  const walk = (items: readonly ProtoDeclaration[], scope: string): void => {
    for (const declaration of items) {
      if (declaration.kind === "extend") {
        visit(declaration, scope);
        walk(declaration.groups ?? [], scope);
      } else if (declaration.kind === "message") {
        const messageScope = joinName(scope, declaration.name);
        walk(declaration.extends, messageScope);
        walk(declaration.messages, messageScope);
      }
    }
  };
  walk(declarations, packageName);
}

function packagePrefixes(packageName: string): string[] {
  const names: string[] = [];
  for (let name = packageName; name !== ""; name = parentScope(name)) names.push(name);
  return names;
}

function packagesOf(files: Iterable<ProtoFile>): Set<string> {
  const packages = new Set<string>();
  for (const file of files) for (const name of packagePrefixes(file.packageName ?? "")) packages.add(name);
  return packages;
}
