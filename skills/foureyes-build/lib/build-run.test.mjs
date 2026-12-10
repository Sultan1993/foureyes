import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './build-run.mjs';

test('build-run exports its contract names', () => {
  for (const n of ["runBuild", "resumeBuild", "waitRun"]) assert.ok(n in m, n);
});
