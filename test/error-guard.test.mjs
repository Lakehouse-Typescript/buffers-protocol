import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ProtoDiagnostic, isProtoDiagnostic,
} from 'buffers-protocol/errors';
import { isProtoDiagnostic as fromRoot } from 'buffers-protocol';

test('isProtoDiagnostic matches the public class and code', () => {
  assert.equal(fromRoot, isProtoDiagnostic);
  const error = new ProtoDiagnostic(
    'invalid-syntax', 'Bad input', { line: 1, column: 1 },
  );
  assert.ok(isProtoDiagnostic(error));
  assert.ok(isProtoDiagnostic(error, 'invalid-syntax'));
  assert.ok(isProtoDiagnostic(error, 'different', 'invalid-syntax'));
  assert.equal(isProtoDiagnostic(error, 'different'), false);
  assert.equal(isProtoDiagnostic({ code: 'invalid-syntax' }), false);
  assert.equal(isProtoDiagnostic(null), false);
});
