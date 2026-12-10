import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './build-stage-close.mjs';

test('build-stage-close exports its contract names', () => {
  for (const n of ["closePhase"]) assert.ok(n in m, n);
});
