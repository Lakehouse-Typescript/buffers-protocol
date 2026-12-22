import { compileProtoFiles } from "../compiler/linker.js";
import { generateTypeScript } from "../codegen/index.js";
import type { ProtoFile, SchemaDescriptor } from "../schema.js";
import { fileDescriptorToProto } from "./descriptors.js";
import {
  encodeMessageField,
  encodeStringField,
  encodeVarintField,
  getRepeatedBytes,
  getRepeatedStrings,
  getString,
  parseWireFields,
  PluginWireError,
} from "./wire.js";

export interface CodeGeneratorRequest {
  readonly filesToGenerate: readonly string[];
  readonly parameter?: string;
  readonly protoFiles: readonly { readonly name: string; readonly bytes: Uint8Array }[];
  readonly sourceFileDescriptors: readonly { readonly name: string; readonly bytes: Uint8Array }[];
}

export interface PluginOutputFile {
  readonly name: string;
  readonly content: string;
}

const editions = new Map([[1000, 2023], [1001, 2024], [1002, 2026]]);

export function decodeCodeGeneratorRequest(bytes: Uint8Array): CodeGeneratorRequest {
  const fields = parseWireFields(bytes);
  const protoFiles = getRepeatedBytes(fields, 15).map((value) => ({ name: descriptorName(value), bytes: value }));
  const sourceFileDescriptors = getRepeatedBytes(fields, 17).map((value) => ({ name: descriptorName(value), bytes: value }));
  const parameter = getString(fields, 2);
  return {
    filesToGenerate: getRepeatedStrings(fields, 1),
    ...(parameter === undefined ? {} : { parameter }),
    protoFiles,
    sourceFileDescriptors,
  };
}

export function generateFromCodeGeneratorRequest(request: CodeGeneratorRequest): readonly PluginOutputFile[] {
  if (request.filesToGenerate.length === 0) throw new Error("The request has no files to generate.");
  const sourceOverrides = new Map(request.sourceFileDescriptors.map((file) => [file.name, file]));
  const descriptors = new Map<string, { name: string; bytes: Uint8Array }>();
  for (const file of request.protoFiles) descriptors.set(file.name, sourceOverrides.get(file.name) ?? file);
  for (const file of request.sourceFileDescriptors) if (!descriptors.has(file.name)) descriptors.set(file.name, file);
  for (const name of request.filesToGenerate) {
    if (!descriptors.has(name)) throw new Error(`No FileDescriptorProto was provided for ${JSON.stringify(name)}.`);
  }

  const files: ProtoFile[] = [...descriptors.values()].map((descriptor) => fileDescriptorToProto(descriptor));
  const schema = compileProtoFiles(files);
  const parameters = parseParameters(request.parameter ?? "");
  const options = {
    files: request.filesToGenerate,
    ...(parameters.runtime_module === undefined ? {} : { runtimeModule: parameters.runtime_module }),
    ...(parameters.schema_module === undefined ? {} : { schemaModule: parameters.schema_module }),
    ...(parameters.suffix === undefined ? {} : { outputSuffix: parameters.suffix }),
    includeSourceOptions: parameters.include_source_options === "true",
    fastBinary: parameters.fast_binary !== "false",
  };
  const outputs = generateTypeScript(schema, options);
  return outputs;
}

export function processCodeGeneratorRequest(bytes: Uint8Array): Uint8Array {
  const request = decodeCodeGeneratorRequest(bytes);
  try {
    const files = generateFromCodeGeneratorRequest(request);
    return encodeResponse({ files });
  } catch (error) {
    return encodeResponse({ error: error instanceof Error ? error.message : String(error) });
  }
}

export function encodeCodeGeneratorResponse(files: readonly PluginOutputFile[], error?: string): Uint8Array {
  return encodeResponse({ files, ...(error === undefined ? {} : { error }) });
}

function encodeResponse(response: { readonly files?: readonly PluginOutputFile[]; readonly error?: string }): Uint8Array {
  const fields: Uint8Array[] = [];
  if (response.error !== undefined) fields.push(encodeStringField(1, response.error));
  fields.push(encodeVarintField(2, 3n));
  fields.push(encodeVarintField(3, 1000));
  fields.push(encodeVarintField(4, 1002));
  for (const file of response.files ?? []) {
    validateResponseFileName(file.name);
    const fileFields = [encodeStringField(1, file.name), encodeStringField(15, file.content)];
    fields.push(encodeMessageField(15, fileFields));
  }
  return concatenate(fields);
}

function validateResponseFileName(name: string): void {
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

function descriptorName(bytes: Uint8Array): string {
  const name = getString(parseWireFields(bytes), 1);
  if (name === undefined) throw new PluginWireError("FileDescriptorProto is missing its name.");
  return name;
}

function parseParameters(value: string): Record<string, string> {
  const result: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const item of splitParameters(value)) {
    if (item === "") continue;
    const separator = item.indexOf("=");
    const key = separator < 0 ? item : item.slice(0, separator);
    const optionValue = separator < 0 ? "" : item.slice(separator + 1);
    if (key !== "runtime_module" && key !== "schema_module" && key !== "suffix" && key !== "include_source_options" && key !== "fast_binary") {
      throw new Error(`Unsupported plugin parameter ${JSON.stringify(key)}.`);
    }
    if (Object.hasOwn(result, key)) throw new Error(`Plugin parameter ${JSON.stringify(key)} was provided more than once.`);
    result[key] = optionValue;
  }
  if (result.include_source_options !== undefined && result.include_source_options !== "true" && result.include_source_options !== "false") {
    throw new Error("The include_source_options parameter must be true or false.");
  }
  if (result.fast_binary !== undefined && result.fast_binary !== "true" && result.fast_binary !== "false") {
    throw new Error("The fast_binary parameter must be true or false.");
  }
  if (result.suffix !== undefined && (!result.suffix.endsWith(".ts") || result.suffix.includes("/") || result.suffix.includes("\\"))) {
    throw new Error("The suffix parameter must be a file suffix such as _pb.ts.");
  }
  return result;
}

function splitParameters(value: string): string[] {
  const result: string[] = [];
  let current = "";
  let escaped = false;
  for (const character of value) {
    if (escaped) {
      current += character;
      escaped = false;
    } else if (character === "\\") escaped = true;
    else if (character === ",") { result.push(current); current = ""; }
    else current += character;
  }
  if (escaped) current += "\\";
  result.push(current);
  return result;
}

function concatenate(parts: readonly Uint8Array[]): Uint8Array {
  const length = parts.reduce((total, part) => total + part.length, 0);
  const output = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) { output.set(part, offset); offset += part.length; }
  return output;
}

export { fileDescriptorToProto } from "./descriptors.js";
export { PluginWireError } from "./wire.js";
export type { SchemaDescriptor };

export const supportedEditionValues = [...editions.keys()] as const;
