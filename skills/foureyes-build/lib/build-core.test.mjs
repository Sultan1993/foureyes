import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './build-core.mjs';

test('build-core exports its contract names', () => {
  for (const n of ["EXIT", "VERIFY_TIMEOUT_MS", "writerArgs", "parseEnvelope", "openRun", "loadRun", "prepareWorkspace", "ensureBranch", "checkPaths"]) assert.ok(n in m, n);
});
