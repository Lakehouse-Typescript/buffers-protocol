import type { ExtensionDescriptor, FileDescriptor, MessageDescriptor, SchemaDescriptor } from "../schema.js";

export class SchemaRegistry implements SchemaDescriptor {
  readonly files = new Map<string, FileDescriptor>();
  readonly messages = new Map<string, MessageDescriptor>();
  readonly enums = new Map<string, SchemaDescriptor["enums"] extends ReadonlyMap<string, infer E> ? E : never>();
  readonly services = new Map<string, SchemaDescriptor["services"] extends ReadonlyMap<string, infer S> ? S : never>();
  readonly extensions = new Map<string, ExtensionDescriptor>();
  private readonly extensionsByNumber = new Map<string, ExtensionDescriptor>();

  registerFile(file: FileDescriptor): this {
    this.files.set(file.name, file);
    for (const [name, descriptor] of file.messages) this.messages.set(name, descriptor);
    for (const [name, descriptor] of file.enums) this.enums.set(name, descriptor);
    for (const [name, descriptor] of file.services) this.services.set(name, descriptor);
    for (const [name, descriptor] of file.extensions) {
      const key = extensionNumberKey(descriptor.extendee, descriptor.field.number);
      const current = this.extensionsByNumber.get(key);
      if (current !== undefined && current.fullName !== descriptor.fullName) {
        throw new Error(`Extensions ${current.fullName} and ${descriptor.fullName} use the same field number on ${descriptor.extendee}.`);
      }
      this.extensions.set(name, descriptor);
      this.extensionsByNumber.set(key, descriptor);
    }
    return this;
  }

  registerSchema(schema: SchemaDescriptor): this {
    for (const file of schema.files.values()) this.registerFile(file);
    return this;
  }

  getMessage(name: string): MessageDescriptor {
    const message = this.messages.get(normalizeTypeName(name));
    if (message === undefined) throw new Error(`Message ${JSON.stringify(name)} is not registered.`);
    return message;
  }

  clear(): void {
    this.files.clear();
    this.messages.clear();
    this.enums.clear();
    this.services.clear();
    this.extensions.clear();
    this.extensionsByNumber.clear();
  }

  getExtension(extendee: string, fieldNumber: number): ExtensionDescriptor | undefined {
    return this.extensionsByNumber.get(extensionNumberKey(normalizeTypeName(extendee), fieldNumber));
  }

  get hasExtensions(): boolean {
    return this.extensionsByNumber.size !== 0;
  }
}

export const defaultRegistry = new SchemaRegistry();

export function registerFileDescriptor(file: FileDescriptor): FileDescriptor {
  defaultRegistry.registerFile(file);
  return file;
}

export function registerSchemaDescriptor(schema: SchemaDescriptor): SchemaRegistry {
  defaultRegistry.registerSchema(schema);
  return defaultRegistry;
}

export function resolveMessageDescriptor(
  schema: SchemaDescriptor,
  message: MessageDescriptor | string,
): MessageDescriptor {
  if (typeof message !== "string") return message;
  const descriptor = schema.messages.get(normalizeTypeName(message));
  if (descriptor === undefined) throw new Error(`Message ${JSON.stringify(message)} is not registered.`);
  return descriptor;
}

export function resolveExtensionDescriptor(
  schema: SchemaDescriptor,
  extendee: string,
  fieldNumber: number,
): ExtensionDescriptor | undefined {
  const normalizedExtendee = normalizeTypeName(extendee);
  if (schema instanceof SchemaRegistry) return schema.getExtension(normalizedExtendee, fieldNumber);
  for (const extension of schema.extensions.values()) {
    if (extension.extendee === normalizedExtendee && extension.field.number === fieldNumber) return extension;
  }
  return undefined;
}

export function normalizeTypeName(name: string): string {
  return name.startsWith(".") ? name.slice(1) : name;
}

function extensionNumberKey(extendee: string, fieldNumber: number): string {
  return `${normalizeTypeName(extendee)}\0${fieldNumber}`;
}
