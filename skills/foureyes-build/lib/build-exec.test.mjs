import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './build-exec.mjs';

test('build-exec exports its contract names', () => {
  for (const n of ["FIX_ROUNDS", "REVIEW_ROUNDS", "TIER", "resolveModel", "schedule", "composeBrief", "strayPaths", "stepsDone", "okImplementer", "okReview", "okGate", "okFix", "surfacePaths", "renderReport", "exitOf"]) assert.ok(n in m, n);
});
