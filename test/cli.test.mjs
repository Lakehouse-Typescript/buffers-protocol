import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

test("CLI resolves include paths and writes bindings for source and imported files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "protobuf-typescript-cli-"));
  try {
    await mkdir(join(directory, "proto", "shared"), { recursive: true });
    await writeFile(join(directory, "proto", "shared", "common.proto"), `
      syntax = "proto3";
      package shared;
      message Child { string label = 1; }
    `);
    await writeFile(join(directory, "proto", "api.proto"), `
      syntax = "proto3";
      package api;
      import "shared/common.proto";
      import "google/protobuf/timestamp.proto";
      message Record {
        shared.Child child = 1;
        google.protobuf.Timestamp created_at = 2;
      }
    `);

    const result = spawnSync(process.execPath, [cliPath, "generate", "-I", "proto", "-o", "generated", "api.proto"], {
      cwd: directory,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const api = await readFile(join(directory, "generated", "api_pb.ts"), "utf8");
    const common = await readFile(join(directory, "generated", "shared", "common_pb.ts"), "utf8");
    assert.match(api, /export interface Record/);
    assert.match(api, /_wkt_google_protobuf_Timestamp/);
    assert.match(common, /export interface Child/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("CLI bundles descriptor.proto and standard custom options", async () => {
  const directory = await mkdtemp(join(tmpdir(), "protobuf-typescript-cli-descriptor-"));
  try {
    await writeFile(join(directory, "options.proto"), `
      syntax = "proto2";
      import "google/protobuf/descriptor.proto";
      extend google.protobuf.MessageOptions { optional string note = 50001; }
      message Record {
        option (note) = "bundled";
        optional string name = 1;
      }
    `);
    const result = spawnSync(process.execPath, [cliPath, "generate", "-o", "generated", "options.proto"], {
      cwd: directory,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const generated = await readFile(join(directory, "generated", "options_pb.ts"), "utf8");
    assert.match(generated, /export interface Record/);
    assert.match(generated, /export const protobufFileDescriptor/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("CLI resolves option imports and filters source-retained options from generated descriptors", async () => {
  const directory = await mkdtemp(join(tmpdir(), "protobuf-typescript-cli-option-import-"));
  try {
    await mkdir(join(directory, "proto"), { recursive: true });
    await writeFile(join(directory, "proto", "options.proto"), [
      'edition = "2024";',
      "package opts;",
      'import "google/protobuf/descriptor.proto";',
      "message OptionDetails {",
      "  string source_detail = 1 [retention = RETENTION_SOURCE];",
      "  string runtime_detail = 2;",
      "}",
      "extend google.protobuf.FieldOptions {",
      "  string source_note = 50001 [retention = RETENTION_SOURCE];",
      "  string runtime_note = 50002;",
      "  OptionDetails settings = 50003;",
      "}",
      "message OptionOnlyMessage { string value = 1; }",
    ].join("\n"));
    await writeFile(join(directory, "proto", "main.proto"), [
      'edition = "2024";',
      "package sample;",
      'import option "options.proto";',
      "message Record {",
      "  string value = 1 [",
      '    (opts.source_note) = "source_value",',
      '    (opts.runtime_note) = "runtime_value",',
      '    (opts.settings) = { source_detail: "nested_source", runtime_detail: "nested_runtime" }',
      "  ];",
      "}",
    ].join("\n"));

    const result = spawnSync(process.execPath, [cliPath, "generate", "--proto-path", "proto", "--out-dir", "generated", "main.proto"], {
      cwd: directory,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const generated = await readFile(join(directory, "generated", "main_pb.ts"), "utf8");
    assert.match(generated, /runtime_value/);
    assert.match(generated, /nested_runtime/);
    assert.doesNotMatch(generated, /source_value|nested_source/);
    assert.equal(await readFile(join(directory, "generated", "options_pb.ts"), "utf8").catch(() => undefined), undefined);

    const sourceOptionsResult = spawnSync(process.execPath, [
      cliPath,
      "generate",
      "--proto-path",
      "proto",
      "--out-dir",
      "source-options",
      "--include-source-options",
      "main.proto",
    ], { cwd: directory, encoding: "utf8" });
    assert.equal(sourceOptionsResult.status, 0, sourceOptionsResult.stderr);
    const withSourceOptions = await readFile(join(directory, "source-options", "main_pb.ts"), "utf8");
    assert.match(withSourceOptions, /source_value/);
    assert.match(withSourceOptions, /nested_source/);

    const explicitTrueResult = spawnSync(process.execPath, [
      cliPath,
      "generate",
      "--proto-path",
      "proto",
      "--out-dir",
      "source-options-true",
      "--include-source-options=true",
      "main.proto",
    ], { cwd: directory, encoding: "utf8" });
    assert.equal(explicitTrueResult.status, 0, explicitTrueResult.stderr);
    const withExplicitTrue = await readFile(join(directory, "source-options-true", "main_pb.ts"), "utf8");
    assert.match(withExplicitTrue, /source_value/);
    assert.match(withExplicitTrue, /nested_source/);

    const explicitFalseResult = spawnSync(process.execPath, [
      cliPath,
      "generate",
      "--proto-path",
      "proto",
      "--out-dir",
      "source-options-false",
      "--include-source-options=false",
      "main.proto",
    ], { cwd: directory, encoding: "utf8" });
    assert.equal(explicitFalseResult.status, 0, explicitFalseResult.stderr);
    const withoutSourceOptions = await readFile(join(directory, "source-options-false", "main_pb.ts"), "utf8");
    assert.doesNotMatch(withoutSourceOptions, /source_value|nested_source/);

    const invalidOptionResult = spawnSync(process.execPath, [cliPath, "generate", "--include-source-options=maybe", "main.proto"], {
      cwd: directory,
      encoding: "utf8",
    });
    assert.notEqual(invalidOptionResult.status, 0);
    assert.match(invalidOptionResult.stderr, /expects true or false/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("CLI help describes generation options", () => {
  const result = spawnSync(process.execPath, [cliPath, "--help"], { encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /buffers-protocol generates typed bindings/);
  assert.match(result.stdout, /--proto_path/);
  assert.match(result.stdout, /--include-source-options\[=true\|false\]/);
});

test("CLI reports legacy ProtoJSON collisions as warnings", async () => {
  const directory = await mkdtemp(join(tmpdir(), "protobuf-typescript-cli-warning-"));
  try {
    await writeFile(join(directory, "legacy.proto"), `
      syntax = "proto2";
      message Legacy {
        optional string foo_bar = 1;
        optional string other = 2 [json_name = "fooBar"];
      }
    `);
    const result = spawnSync(process.execPath, [cliPath, "generate", "-o", "generated", "legacy.proto"], {
      cwd: directory,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /warning: .*custom JSON name of field "other".*conflicts with the default JSON name/);
    const generated = await readFile(join(directory, "generated", "legacy_pb.ts"), "utf8");
    assert.match(generated, /export interface Legacy/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("CLI reports its package version and validates option syntax", async () => {
  const version = spawnSync(process.execPath, [cliPath, "--version"], { encoding: "utf8" });
  assert.equal(version.status, 0);
  const packageInfo = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(version.stdout, `buffers-protocol ${packageInfo.version}\n`);

  const noInputs = spawnSync(process.execPath, [cliPath], { encoding: "utf8" });
  assert.notEqual(noInputs.status, 0);
  assert.match(noInputs.stderr, /Provide at least one \.proto file/);

  for (const [args, expected] of [
    [["--not-an-option", "input.proto"], /Unknown option/],
    [["--proto-path"], /requires a value/],
    [["--suffix", "bad.js", "input.proto"], /must be a file suffix/],
    [["--include-source-options=maybe", "input.proto"], /expects true or false/],
  ]) {
    const result = spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, expected);
  }
});

test("CLI accepts absolute inputs and option terminators, and reports import failures", async () => {
  const directory = await mkdtemp(join(tmpdir(), "protobuf-typescript-cli-inputs-"));
  try {
    const leadingDash = join(directory, "-leading.proto");
    await writeFile(leadingDash, 'syntax = "proto3"; message Leading {}');
    const absolute = spawnSync(process.execPath, [cliPath, "--out-dir", "absolute-out", leadingDash], {
      cwd: directory,
      encoding: "utf8",
    });
    assert.equal(absolute.status, 0, absolute.stderr);
    assert.match(await readFile(join(directory, "absolute-out", "-leading_pb.ts"), "utf8"), /interface Leading/);

    const terminated = spawnSync(process.execPath, [cliPath, "--", "-leading.proto"], {
      cwd: directory,
      encoding: "utf8",
    });
    assert.equal(terminated.status, 0, terminated.stderr);
    assert.match(await readFile(join(directory, "-leading_pb.ts"), "utf8"), /interface Leading/);

    for (const name of ["--help", "-h", "--version", "--", "generate"]) {
      const missingFile = spawnSync(process.execPath, [cliPath, "--", name], { cwd: directory, encoding: "utf8" });
      assert.equal(missingFile.status, 1);
      assert.equal(missingFile.stdout, "");
      assert.match(missingFile.stderr, /Cannot find input file/);
    }

    await mkdir(join(directory, "proto"), { recursive: true });
    await writeFile(join(directory, "proto", "weak.proto"), [
      'syntax = "proto3";',
      'import weak "missing.proto";',
      "message WeakImport {}",
    ].join("\n"));
    const weak = spawnSync(process.execPath, [cliPath, "--proto-path", "proto", "--out-dir", "weak-out", "weak.proto"], {
      cwd: directory,
      encoding: "utf8",
    });
    assert.equal(weak.status, 0, weak.stderr);

    await writeFile(join(directory, "proto", "required.proto"), [
      'syntax = "proto3";',
      'import "missing.proto";',
      "message RequiredImport {}",
    ].join("\n"));
    const missing = spawnSync(process.execPath, [cliPath, "--proto-path", "proto", "required.proto"], {
      cwd: directory,
      encoding: "utf8",
    });
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /Cannot resolve import/);

    const missingInput = spawnSync(process.execPath, [cliPath, join(directory, "does-not-exist.proto")], {
      cwd: directory,
      encoding: "utf8",
    });
    assert.notEqual(missingInput.status, 0);
    assert.match(missingInput.stderr, /Cannot find input file/);
    const directoryInput = spawnSync(process.execPath, [cliPath, directory], { cwd: directory, encoding: "utf8" });
    assert.notEqual(directoryInput.status, 0);
    assert.match(directoryInput.stderr, /Cannot find input file/);
    const escapedInput = spawnSync(process.execPath, [cliPath, "../outside.proto"], { cwd: directory, encoding: "utf8" });
    assert.notEqual(escapedInput.status, 0);
    assert.match(escapedInput.stderr, /Cannot find input file/);

    await writeFile(join(directory, "proto", "escape.proto"), [
      'syntax = "proto3";',
      'import "../outside.proto";',
      "message EscapedImport {}",
    ].join("\n"));
    const escaped = spawnSync(process.execPath, [cliPath, "--proto-path", "proto", "escape.proto"], {
      cwd: directory,
      encoding: "utf8",
    });
    assert.notEqual(escaped.status, 0);
    assert.match(escaped.stderr, /Cannot resolve import/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
