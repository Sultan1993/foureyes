import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './build-stage-spec.mjs';

test('build-stage-spec exports its contract names', () => {
  for (const n of ["specPhase"]) assert.ok(n in m, n);
});
