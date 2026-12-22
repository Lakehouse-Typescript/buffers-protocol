export { defaultRegistry, SchemaRegistry, registerFileDescriptor, registerSchemaDescriptor, resolveExtensionDescriptor, resolveMessageDescriptor } from "./registry.js";
export { ExtensionSet } from "./extensions.js";
export { fromJson, parseMessageJson, stringifyMessage, toJson } from "./json.js";
export type { JsonOptions, JsonValue } from "./json.js";
export { parseMessageText, stringifyMessageText } from "./text.js";
export type { TextFormatParseOptions, TextFormatPrintOptions } from "./text.js";
export { assertInitialized, assertKnownFields, assertMapValue, assertOneofSelections, BinaryReader, BinaryWriter, clearField, DEFAULT_MAX_MESSAGE_BYTES, MAX_MESSAGE_RECURSION, WireFormatError, cloneMessage, createMessage, decodeMessage, encodeMessage, encodeMessageAtDepth, getExtensionValue, getFieldValue, hasField, isInitialized, unknownFieldsSymbol, writeBinaryMessageTail } from "./wire.js";
export type { DecodeOptions, EncodeOptions, MessageValue, MessageWithExtensions, MessageWithUnknownFields } from "./wire.js";
