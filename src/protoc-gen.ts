#!/usr/bin/env node
import { createRequire } from "node:module";
import { processCodeGeneratorRequest } from "./plugin/index.js";

async function main(): Promise<void> {
  if (process.argv.length === 3 && process.argv[2] === "--version") {
    const { version } = createRequire(import.meta.url)("../package.json") as { version: string };
    console.log(`protoc-gen-protobuf-typescript ${version}`);
    return;
  }
  if (process.argv.length > 2) {
    const command = "protoc-gen-protobuf-typescript";
    if (process.argv.length === 3 && (process.argv[2] === "--help" || process.argv[2] === "-h")) {
      console.log(`Usage: ${command} [--help | --version]

The plugin reads a CodeGeneratorRequest from stdin and writes a CodeGeneratorResponse to stdout.

Options:
  -h, --help  Show this help
  --version   Print the installed version

Example:
  protoc --protobuf-typescript_out=generated orders.proto`);
      return;
    }
    throw new Error(`${command}: Unknown argument ${process.argv[2]}. Run ${command} --help for usage.`);
  }
  const chunks: Uint8Array[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const input = concatenate(chunks);
  const output = processCodeGeneratorRequest(input);
  process.stdout.write(output);
}

function concatenate(chunks: readonly Uint8Array[]): Uint8Array {
  const length = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const output = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.length; }
  return output;
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
