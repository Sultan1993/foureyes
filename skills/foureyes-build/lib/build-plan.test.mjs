import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './build-plan.mjs';

test('build-plan exports its contract names', () => {
  for (const n of ["TOPIC_RE", "parseProposal", "buildPool", "renderPool", "okArbiter", "renderDecisions", "buildQuestion", "okAnswer", "applyAnswer", "deriveTasks", "pathProblems", "specProblems", "parseVerdict", "okDispositions", "critiqueBlock", "upsertBlock"]) assert.ok(n in m, n);
});
