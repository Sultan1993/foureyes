import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './build-stage-exec.mjs';

test('build-stage-exec exports its contract names', () => {
  for (const n of ["execPhase", "repair", "verifyAll"]) assert.ok(n in m, n);
});
