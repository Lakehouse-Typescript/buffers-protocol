import assert from 'node:assert/strict';
import test from 'node:test';
import { compileProtoFiles, parseProto, ProtoCompileError, tryCompileProtoFiles } from '../dist/compiler/index.js';

test('linking errors are available as a discriminated result', () => {
  const files = [parseProto('syntax = "proto3"; message Order { Missing item = 1; }', 'order.proto')];
  const result = tryCompileProtoFiles(files);
  assert.equal(result.ok, false);
  assert.throws(() => compileProtoFiles(files), (error) => {
    assert.ok(error instanceof ProtoCompileError);
    assert.deepEqual(result.diagnostics, error.diagnostics);
    return true;
  });
  const good = tryCompileProtoFiles([parseProto('syntax = "proto3"; message Item {}', 'item.proto')]);
  assert.equal(good.ok, true);
  assert.ok(good.schema);
});
