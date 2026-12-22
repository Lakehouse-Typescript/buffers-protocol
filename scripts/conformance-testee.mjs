#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  compileProtoFiles, decodeMessage, encodeMessage, parseMessageJson, parseMessageText,
  parseProto, stringifyMessage, stringifyMessageText,
} from '../dist/index.js';

const root = process.env.PROTOBUF_SOURCE_DIR;
if (!root) throw new Error('Set PROTOBUF_SOURCE_DIR to the protobuf source directory.');

const sources = [
  ['conformance/conformance.proto', 'conformance/conformance.proto'],
  ['src/google/protobuf/test_messages_proto2.proto', 'google/protobuf/test_messages_proto2.proto'],
  ['src/google/protobuf/test_messages_proto3.proto', 'google/protobuf/test_messages_proto3.proto'],
  ['conformance/test_protos/test_messages_edition2023.proto', 'conformance/test_protos/test_messages_edition2023.proto'],
  ['editions/golden/test_messages_proto2_editions.proto', 'editions/golden/test_messages_proto2_editions.proto'],
  ['editions/golden/test_messages_proto3_editions.proto', 'editions/golden/test_messages_proto3_editions.proto'],
];
const schema = compileProtoFiles(sources.map(([path, name]) => parseProto(readFileSync(join(root, path), 'utf8'), name)));
const supported = new Set([
  'protobuf_test_messages.proto2.TestAllTypesProto2',
  'protobuf_test_messages.proto3.TestAllTypesProto3',
  'protobuf_test_messages.editions.TestAllTypesEdition2023',
  'protobuf_test_messages.editions.proto2.TestAllTypesProto2',
  'protobuf_test_messages.editions.proto3.TestAllTypesProto3',
]);

function respond(request) {
  const result = (name, value) => encodeMessage(schema, 'conformance.ConformanceResponse', { result: { case: name, value } });
  if (request.messageType === 'conformance.FailureSet') return result('protobufPayload', new Uint8Array());
  if (request.messageType === 'protobuf_test_messages.edition_unstable.TestAllTypesEditionUnstable') {
    return result('skipped', 'The upstream UNSTABLE edition is experimental.');
  }
  if (!supported.has(request.messageType)) return result('runtimeError', `Unexpected message type ${request.messageType}.`);
  const type = request.messageType;
  const input = request.payload;
  let message;
  try {
    switch (input?.case) {
      case 'protobufPayload': message = decodeMessage(schema, type, input.value); break;
      case 'jsonPayload': message = parseMessageJson(schema, type, input.value, {
        ignoreUnknownFields: request.testCategory === 3, rejectDuplicateFields: true,
      }); break;
      case 'textPayload': message = parseMessageText(schema, type, input.value); break;
      case 'jspbPayload': return result('skipped', 'JSPB is internal to Google.');
      default: return result('runtimeError', 'Unexpected input format.');
    }
  } catch (error) {
    return result('parseError', String(error.message ?? error));
  }
  try {
    switch (request.requestedOutputFormat) {
      case 1: return result('protobufPayload', encodeMessage(schema, type, message));
      case 2: return result('jsonPayload', stringifyMessage(schema, type, message));
      case 3: return result('skipped', 'JSPB is internal to Google.');
      case 4: return result('textPayload', stringifyMessageText(schema, type, message, { printUnknownFields: request.printUnknownFields }));
      default: return result('runtimeError', 'Unexpected output format.');
    }
  } catch (error) {
    return result('serializeError', String(error.message ?? error));
  }
}

const input = process.stdin[Symbol.asyncIterator]();
let chunk = Buffer.alloc(0);
let offset = 0;
async function readExactly(length, allowEof = false) {
  const result = Buffer.allocUnsafe(length);
  let written = 0;
  while (written < length) {
    if (offset === chunk.length) {
      const next = await input.next();
      if (next.done) {
        if (allowEof && written === 0) return undefined;
        throw new Error('Truncated conformance request.');
      }
      chunk = next.value;
      offset = 0;
    }
    const count = Math.min(length - written, chunk.length - offset);
    chunk.copy(result, written, offset, offset + count);
    written += count;
    offset += count;
  }
  return result;
}

while (true) {
  const header = await readExactly(4, true);
  if (header === undefined) break;
  const length = header.readUInt32LE();
  if (length > 64 * 1024 * 1024) throw new Error('Conformance request exceeds the size limit.');
  const payload = await readExactly(length);
  const request = decodeMessage(schema, 'conformance.ConformanceRequest', payload);
  const response = respond(request);
  const responseHeader = Buffer.allocUnsafe(4);
  responseHeader.writeUInt32LE(response.length);
  await new Promise((resolve, reject) => process.stdout.write(Buffer.concat([responseHeader, response]), (error) => error ? reject(error) : resolve()));
}
