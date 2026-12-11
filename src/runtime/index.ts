export { defaultRegistry, SchemaRegistry, registerFileDescriptor, registerSchemaDescriptor, resolveExtensionDescriptor, resolveMessageDescriptor } from "./registry.js";
export { ExtensionSet } from "./extensions.js";
export { fromJson, parseMessageJson, stringifyMessage, toJson } from "./json.js";
export type { JsonOptions, JsonValue } from "./json.js";
export { assertInitialized, clearField, WireFormatError, cloneMessage, createMessage, decodeMessage, encodeMessage, getExtensionValue, getFieldValue, hasField, isInitialized, unknownFieldsSymbol } from "./wire.js";
export type { DecodeOptions, EncodeOptions, MessageValue, MessageWithExtensions, MessageWithUnknownFields } from "./wire.js";
