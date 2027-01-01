#!/usr/bin/env node
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { compileProtoFilesWithDiagnostics } from "./compiler/linker.js";
import { parseProto } from "./compiler/parser.js";
import { getWellKnownProtoSource } from "./compiler/well-known.js";
import { generateTypeScript } from "./codegen/index.js";
import type { ProtoFile } from "./schema.js";

interface CliOptions {
  readonly inputs: readonly string[];
  readonly protoPaths: readonly string[];
  readonly outDir: string;
  readonly runtimeModule: string;
  readonly schemaModule: string;
  readonly suffix: string;
  readonly includeSourceOptions: boolean;
  readonly fastBinary: boolean;
}

interface LoadedInputs {
  readonly files: readonly ProtoFile[];
  readonly filesToGenerate: readonly string[];
}

async function main(args: readonly string[]): Promise<void> {
  const separator = args.indexOf("--");
  const flags = separator < 0 ? args : args.slice(0, separator);
  if (flags.includes("--help") || flags.includes("-h")) {
    process.stdout.write(helpText);
    return;
  }
  if (flags.includes("--version")) {
    const packageInfo = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    process.stdout.write(`buffers-protocol ${packageInfo.version}\n`);
    return;
  }
  const options = parseArguments(args);
  const roots = [...options.protoPaths, process.cwd()].map((path) => resolve(path));
  const loaded = await loadInputs(options.inputs, roots);
  const { schema, warnings } = compileProtoFilesWithDiagnostics(loaded.files);
  for (const warning of warnings) process.stderr.write(`warning: ${warning.message}\n`);
  const generated = generateTypeScript(schema, {
    files: loaded.filesToGenerate,
    runtimeModule: options.runtimeModule,
    schemaModule: options.schemaModule,
    outputSuffix: options.suffix,
    includeSourceOptions: options.includeSourceOptions,
    fastBinary: options.fastBinary,
  });
  const outputDirectory = resolve(options.outDir);
  for (const output of generated) {
    const target = resolve(outputDirectory, output.name);
    if (!isInside(outputDirectory, target)) throw new Error(`Generated path ${JSON.stringify(output.name)} leaves the output directory.`);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, output.content, "utf8");
  }
}

function parseArguments(args: readonly string[]): CliOptions {
  const inputs: string[] = [];
  const protoPaths: string[] = [];
  let outDir = process.cwd();
  let runtimeModule = "buffers-protocol/runtime";
  let schemaModule = "buffers-protocol";
  let suffix = "_pb.ts";
  let includeSourceOptions = false;
  let fastBinary = true;
  let readOptions = true;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!;
    if (readOptions && argument === "generate") continue;
    if (readOptions && argument === "--") { readOptions = false; continue; }
    if (!readOptions || !argument.startsWith("-")) { inputs.push(argument); continue; }
    const [flag, inlineValue] = splitFlag(argument);
    const nextValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      const value = args[++index];
      if (value === undefined || value.startsWith("-")) throw new Error(`Option ${flag} requires a value.`);
      return value;
    };
    if (flag === "--fast-binary") {
      if (inlineValue === undefined || inlineValue === "true") fastBinary = true;
      else if (inlineValue === "false") fastBinary = false;
      else throw new Error(`Option ${flag} expects true or false.`);
    } else if (flag === "--include-source-options") {
      if (inlineValue === undefined || inlineValue === "true") includeSourceOptions = true;
      else if (inlineValue === "false") includeSourceOptions = false;
      else throw new Error(`Option ${flag} expects true or false.`);
    } else if (flag === "-I" || flag === "--proto_path" || flag === "--proto-path") protoPaths.push(nextValue());
    else if (flag === "-o" || flag === "--out_dir" || flag === "--out-dir") outDir = nextValue();
    else if (flag === "--runtime-module") runtimeModule = nextValue();
    else if (flag === "--schema-module") schemaModule = nextValue();
    else if (flag === "--suffix") suffix = nextValue();
    else throw new Error(`Unknown option ${JSON.stringify(flag)}. Run buffers-protocol --help for usage.`);
  }
  if (inputs.length === 0) throw new Error("Provide at least one .proto file. Use --help to see the available options.");
  if (!suffix.endsWith(".ts") || suffix.includes("/") || suffix.includes("\\")) throw new Error("--suffix must be a file suffix such as _pb.ts.");
  return { inputs, protoPaths, outDir, runtimeModule, schemaModule, suffix, includeSourceOptions, fastBinary };
}

function splitFlag(argument: string): [string, string | undefined] {
  if (argument.startsWith("-I") && argument.length > 2) return ["-I", argument.slice(2)];
  const separator = argument.indexOf("=");
  return separator < 0 ? [argument, undefined] : [argument.slice(0, separator), argument.slice(separator + 1)];
}

async function loadInputs(inputNames: readonly string[], initialRoots: readonly string[]): Promise<LoadedInputs> {
  const roots = [...initialRoots];
  const files = new Map<string, ProtoFile>();
  const physicalNames = new Map<string, string>();
  const pending: { readonly absolute: string; readonly sourceName: string; readonly generate: boolean }[] = [];
  const filesToGenerate = new Set<string>();

  for (const input of inputNames) {
    const absolute = await locateInput(input, roots);
    if (absolute === undefined) throw new Error(`Cannot find input file ${JSON.stringify(input)}.`);
    let root = roots.find((candidate) => isInside(candidate, absolute));
    if (root === undefined) {
      root = dirname(absolute);
      roots.push(root);
    }
    const sourceName = normalizeFileName(relative(root, absolute).split(sep).join("/"));
    pending.push({ absolute, sourceName, generate: true });
  }

  while (pending.length > 0) {
    const current = pending.pop()!;
    const sourceName = normalizeFileName(current.sourceName);
    if (current.generate) filesToGenerate.add(sourceName);
    if (files.has(sourceName)) continue;
    const priorName = physicalNames.get(current.absolute);
    if (priorName !== undefined && priorName !== sourceName) {
      throw new Error(`The same source file was reached as both ${JSON.stringify(priorName)} and ${JSON.stringify(sourceName)}.`);
    }
    physicalNames.set(current.absolute, sourceName);
    const source = await readFile(current.absolute, "utf8");
    const parsed = parseProto(source, sourceName);
    files.set(sourceName, parsed);
    for (const imported of parsed.imports) {
      if (getWellKnownProtoSource(imported.path) !== undefined) continue;
      const target = await locateImport(imported.path, current.absolute, roots);
      if (target === undefined) {
        if (imported.modifier === "weak") continue;
        throw new Error(`Cannot resolve import ${JSON.stringify(imported.path)} from ${JSON.stringify(sourceName)}.`);
      }
      pending.push({
        absolute: target,
        sourceName: imported.path,
        generate: current.generate && imported.modifier !== "option",
      });
    }
  }
  return { files: [...files.values()], filesToGenerate: [...filesToGenerate] };
}

async function locateImport(importName: string, importer: string, roots: readonly string[]): Promise<string | undefined> {
  const searchRoots = [...roots, dirname(importer)];
  for (const root of searchRoots) {
    const candidate = resolve(root, importName);
    if (!isInside(root, candidate)) continue;
    try {
      if (!(await stat(candidate)).isFile()) continue;
      return candidate;
    } catch (error) {
      if (isNotFound(error)) continue;
      throw error;
    }
  }
  return undefined;
}

async function locateInput(inputName: string, roots: readonly string[]): Promise<string | undefined> {
  if (isAbsolute(inputName)) {
    try {
      return (await stat(inputName)).isFile() ? inputName : undefined;
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }
  for (const root of roots) {
    const candidate = resolve(root, inputName);
    if (!isInside(root, candidate)) continue;
    try {
      if ((await stat(candidate)).isFile()) return candidate;
    } catch (error) {
      if (isNotFound(error)) continue;
      throw error;
    }
  }
  return undefined;
}

function isInside(root: string, target: string): boolean {
  const relativePath = relative(root, target);
  return relativePath === "" || (!relativePath.startsWith(`..${sep}`) && relativePath !== ".." && !isAbsolute(relativePath));
}

function normalizeFileName(value: string): string {
  const parts: string[] = [];
  for (const part of value.replace(/\\/g, "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}

const helpText = `buffers-protocol generates typed bindings from Protocol Buffers schemas.

Usage:
  buffers-protocol generate [options] <file.proto>...

Options:
  -I, --proto_path <path>    Add a directory for source files and imports
  -o, --out_dir <path>       Write generated files under this directory
      --runtime-module <id>  Runtime module import (default: buffers-protocol/runtime)
      --schema-module <id>   Type module import (default: buffers-protocol)
      --suffix <suffix>      Generated file suffix (default: _pb.ts)
      --include-source-options[=true|false]
                             Keep RETENTION_SOURCE options in generated descriptors
      --fast-binary[=true|false]
                             Generate specialized binary codecs (default: true)
  -h, --help                 Show this help
      --version              Print the installed version
  --                         Treat remaining arguments as file names

Example:
  buffers-protocol generate -I schemas -o generated schemas/orders.proto
`;

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
