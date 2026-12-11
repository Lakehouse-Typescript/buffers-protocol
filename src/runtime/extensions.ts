import type { ExtensionDescriptor } from "../schema.js";

export class ExtensionSet<Extendee extends string = string> implements Iterable<readonly [ExtensionDescriptor<Extendee>, unknown]> {
  private readonly values = new Map<string, { extension: ExtensionDescriptor<Extendee>; value: unknown }>();

  constructor(readonly extendee: Extendee) {}

  get<Value>(extension: ExtensionDescriptor<Extendee, Value>): Value | undefined {
    this.assertExtendee(extension);
    return this.values.get(extension.fullName)?.value as Value | undefined;
  }

  has(extension: ExtensionDescriptor<Extendee>): boolean {
    this.assertExtendee(extension);
    return this.values.has(extension.fullName);
  }

  set<Value>(extension: ExtensionDescriptor<Extendee, Value>, value: Value): this {
    this.assertExtendee(extension);
    const current = this.values.get(extension.fullName);
    if (current !== undefined && current.extension.extendee !== extension.extendee) {
      throw new TypeError(`Extension ${extension.fullName} is already registered for a different message.`);
    }
    this.values.set(extension.fullName, { extension, value });
    return this;
  }

  delete(extension: ExtensionDescriptor<Extendee>): boolean {
    this.assertExtendee(extension);
    return this.values.delete(extension.fullName);
  }

  clear(): void {
    this.values.clear();
  }

  get size(): number {
    return this.values.size;
  }

  *entries(): IterableIterator<readonly [ExtensionDescriptor<Extendee>, unknown]> {
    for (const { extension, value } of this.values.values()) yield [extension, value] as const;
  }

  [Symbol.iterator](): IterableIterator<readonly [ExtensionDescriptor<Extendee>, unknown]> {
    return this.entries();
  }

  private assertExtendee(extension: ExtensionDescriptor<string>): void {
    if (extension.extendee !== this.extendee) {
      throw new TypeError(`Extension ${extension.fullName} extends ${extension.extendee}, not ${this.extendee}.`);
    }
  }
}
