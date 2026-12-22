import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileProtoFiles, decodeMessage, encodeMessage, parseProto } from '../dist/index.js';

test('conformance testee exchanges framed binary, JSON and error responses', async () => {
  const root = await mkdtemp(join(tmpdir(), 'protobuf-conformance-'));
  const protocol = `syntax = "proto3"; package conformance;
    message ConformanceRequest {
      oneof payload { bytes protobuf_payload = 1; string json_payload = 2; string jspb_payload = 7; string text_payload = 8; }
      int32 requested_output_format = 3; string message_type = 4; int32 test_category = 5; bool print_unknown_fields = 9;
    }
    message ConformanceResponse {
      oneof result { string parse_error = 1; string runtime_error = 2; bytes protobuf_payload = 3;
        string json_payload = 4; string skipped = 5; string serialize_error = 6; string text_payload = 8; }
    }`;
  try {
    const files = new Map([
      ['conformance/conformance.proto', protocol],
      ['src/google/protobuf/test_messages_proto3.proto', `syntax = "proto3"; package protobuf_test_messages.proto3;
        message TestAllTypesProto3 { int32 optional_int32 = 1; }`],
      ['src/google/protobuf/test_messages_proto2.proto', 'syntax = "proto2";'],
      ['conformance/test_protos/test_messages_edition2023.proto', 'edition = "2023";'],
      ['editions/golden/test_messages_proto2_editions.proto', 'edition = "2023";'],
      ['editions/golden/test_messages_proto3_editions.proto', 'edition = "2023";'],
    ]);
    for (const [name, source] of files) {
      const path = join(root, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, source);
    }
    const schema = compileProtoFiles([parseProto(protocol, 'conformance.proto')]);
    const messageType = 'protobuf_test_messages.proto3.TestAllTypesProto3';
    const requests = [
      { messageType: 'conformance.FailureSet' },
      { messageType, requestedOutputFormat: 2, payload: { case: 'protobufPayload', value: Uint8Array.of(8, 42) } },
      { messageType, requestedOutputFormat: 1, payload: { case: 'jsonPayload', value: '{"optionalInt32":42}' } },
      { messageType, requestedOutputFormat: 1, payload: { case: 'jsonPayload', value: '{' } },
      { messageType: 'unknown.Message', requestedOutputFormat: 1 },
      { messageType: 'protobuf_test_messages.edition_unstable.TestAllTypesEditionUnstable' },
      { messageType, requestedOutputFormat: 1 },
      { messageType, requestedOutputFormat: 1, payload: { case: 'jspbPayload', value: '[]' } },
      { messageType, requestedOutputFormat: 3, payload: { case: 'protobufPayload', value: new Uint8Array() } },
      { messageType, payload: { case: 'protobufPayload', value: new Uint8Array() } },
    ];
    const frames = requests.map((request) => {
      const body = encodeMessage(schema, 'conformance.ConformanceRequest', request);
      const header = Buffer.alloc(4);
      header.writeUInt32LE(body.length);
      return Buffer.concat([header, body]);
    });
    const run = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/conformance-testee.mjs', import.meta.url))], {
      input: Buffer.concat(frames), env: { ...process.env, PROTOBUF_SOURCE_DIR: root },
    });
    assert.equal(run.status, 0, run.stderr.toString());
    const responses = [];
    for (let offset = 0; offset < run.stdout.length;) {
      const length = run.stdout.readUInt32LE(offset);
      offset += 4;
      responses.push(decodeMessage(schema, 'conformance.ConformanceResponse', run.stdout.subarray(offset, offset + length)).result);
      offset += length;
    }
    assert.equal(responses.length, requests.length);
    assert.deepEqual(responses[0], { case: 'protobufPayload', value: new Uint8Array() });
    assert.deepEqual(responses[1], { case: 'jsonPayload', value: '{"optionalInt32":42}' });
    assert.deepEqual(responses[2], { case: 'protobufPayload', value: Uint8Array.of(8, 42) });
    assert.equal(responses[3].case, 'parseError');
    assert.equal(responses[4].case, 'runtimeError');
    assert.equal(responses[5].case, 'skipped');
    assert.equal(responses[6].case, 'runtimeError');
    assert.equal(responses[7].case, 'skipped');
    assert.equal(responses[8].case, 'skipped');
    assert.equal(responses[9].case, 'runtimeError');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
