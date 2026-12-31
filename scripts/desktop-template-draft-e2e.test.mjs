import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EXPECTED_DRAFT, OLD_DRAFT, FIXTURE_TEMPLATE, GOLDEN_DRAFT_SHA256, SUCCESS_NOTICE, FAILURE_NOTICE,
  buildExpectedDraft, sha256, summarizeDraftTimeline, evaluateNoSideEffects, startLoopbackProviderStub,
} from './desktop-template-draft-e2e.mjs';

function sample(overrides = {}) {
  return {
    seq: 1, kind: 'frame', at: 1000, draft: OLD_DRAFT, managed: true, paragraphCount: 1,
    visible: true, active: true, dialog: true, library: true, success: false, failure: false,
    oldPresent: true, oldExact: true, intended: false,
    statusTexts: [], useButton: { disabled: false, busy: null, text: 'Use draft' },
    ...overrides,
  };
}
function intended(overrides = {}) {
  return sample({
    draft: EXPECTED_DRAFT, paragraphCount: 13, success: true, failure: false,
    oldPresent: false, oldExact: false, intended: true, dialog: false, library: false,
    statusTexts: [SUCCESS_NOTICE], useButton: null, ...overrides,
  });
}

test('independent saved-snapshot oracle is pinned to the t29 golden text', () => {
  assert.equal(EXPECTED_DRAFT.length, 779);
  assert.equal(EXPECTED_DRAFT.split('\n').length, 13);
  assert.equal(sha256(EXPECTED_DRAFT), GOLDEN_DRAFT_SHA256);
  assert.equal(sha256(buildExpectedDraft(FIXTURE_TEMPLATE)), GOLDEN_DRAFT_SHA256);
  assert.equal(EXPECTED_DRAFT.includes(OLD_DRAFT), false);
  assert.ok(EXPECTED_DRAFT.startsWith('/agent-teams Disposable real Desktop E2E team\n\nPlan an AgentTeams crew'));
  assert.ok(EXPECTED_DRAFT.endsWith('wait for my explicit approval.'));
});

test('positive timeline: old visible, intended text committed, then truthful success and stable final', () => {
  const result = summarizeDraftTimeline([
    sample({ seq: 2, kind: 'mutation', at: 1100 }),
    sample({ seq: 3, kind: 'frame', at: 1120, draft: 'Old draft', oldPresent: true, oldExact: false, useButton: { disabled: true, busy: 'true', text: 'Inserting...' } }),
    intended({ seq: 4, kind: 'mutation', at: 1140, success: false, statusTexts: [], dialog: true, library: true, useButton: { disabled: true, busy: 'true', text: 'Inserting...' } }),
    intended({ seq: 5, kind: 'frame', at: 1160 }),
    intended({ seq: 6, kind: 'frame', at: 2700 }),
  ], EXPECTED_DRAFT, OLD_DRAFT);
  assert.equal(result.ok, true);
  assert.equal(result.successWithoutVisibleIntended.length, 0);
  assert.equal(result.successSamples, 2);
  assert.equal(result.oldObservedBeforeSuccess, true);
  assert.equal(result.firstIntendedSample.seq, 4);
  assert.equal(result.firstSuccessSample.seq, 5);
  assert.equal(result.firstSuccessSample.truthfulSuccess, true);
  assert.equal(result.firstIntendedSample.at < result.firstSuccessSample.at, true);
  assert.equal(result.finalTruthful, true);
  assert.equal(result.transitions[0].draftClass, 'old');
  assert.ok(result.transitions.some((item) => item.draftClass === 'intended' && item.success === false && item.busy === 'true'));
  assert.deepEqual(result.successWithoutVisibleIntended, []);
});

test('negative: success while only the old prompt remains is rejected', () => {
  const result = summarizeDraftTimeline([
    sample({ seq: 1 }),
    sample({ seq: 2, success: true, statusTexts: [SUCCESS_NOTICE] }),
  ], EXPECTED_DRAFT, OLD_DRAFT);
  assert.equal(result.ok, false);
  assert.equal(result.firstIntendedSample, null);
  assert.equal(result.successSamples, 1);
  assert.deepEqual(result.successWithoutVisibleIntended.map((item) => item.draftClass), ['old']);
});

test('negative: any early success before the intended editable text is rejected even if later frames are correct', () => {
  const result = summarizeDraftTimeline([
    sample({ seq: 1 }),
    sample({ seq: 2, success: true, statusTexts: [SUCCESS_NOTICE] }),
    intended({ seq: 3 }),
    intended({ seq: 4 }),
  ], EXPECTED_DRAFT, OLD_DRAFT);
  assert.equal(result.ok, false);
  assert.equal(result.successWithoutVisibleIntended.length, 1);
  assert.equal(result.successWithoutVisibleIntended[0].seq, 2);
});

test('negative: intended text without success cannot pass as a reported insertion', () => {
  const result = summarizeDraftTimeline([
    sample({ seq: 1 }),
    intended({ seq: 2, success: false, statusTexts: [] }),
  ], EXPECTED_DRAFT, OLD_DRAFT);
  assert.equal(result.ok, false);
  assert.equal(result.successSamples, 0);
  assert.equal(result.firstSuccessSample, null);
});

test('negative: un-managed DOM projection, invisibility or partial text never counts as intended', () => {
  for (const [label, overrides] of [
    ['unmanaged', { managed: false }],
    ['invisible', { visible: false }],
    ['partial', { draft: EXPECTED_DRAFT.slice(0, 100), paragraphCount: 2 }],
    ['wrong-paragraphs', { paragraphCount: 12 }],
    ['still-old-flag', { oldPresent: true }],
  ]) {
    const result = summarizeDraftTimeline([sample({ seq: 1 }), intended({ seq: 2, ...overrides })], EXPECTED_DRAFT, OLD_DRAFT);
    assert.equal(result.ok, false, label);
    assert.equal(result.successWithoutVisibleIntended.length, 1, label);
  }
});

test('negative: success that later disappears or has a non-exact final draft is rejected', () => {
  const disappeared = summarizeDraftTimeline([
    sample({ seq: 1 }),
    intended({ seq: 2 }),
    intended({ seq: 3, success: false, statusTexts: [] }),
  ], EXPECTED_DRAFT, OLD_DRAFT);
  assert.equal(disappeared.ok, false);
  assert.equal(disappeared.finalTruthful, false);
  const failureShown = summarizeDraftTimeline([
    sample({ seq: 1 }),
    intended({ seq: 2, success: true, failure: true, statusTexts: [SUCCESS_NOTICE, FAILURE_NOTICE] }),
  ], EXPECTED_DRAFT, OLD_DRAFT);
  assert.equal(failureShown.ok, false, 'truthful success must carry no failure status');
  const oldAgain = summarizeDraftTimeline([
    sample({ seq: 1 }),
    intended({ seq: 2 }),
    sample({ seq: 3, oldExact: true, oldPresent: true }),
  ], EXPECTED_DRAFT, OLD_DRAFT);
  assert.equal(oldAgain.ok, false);
});

test('negative: empty or omitted timeline is not evidence of success', () => {
  assert.equal(summarizeDraftTimeline([], EXPECTED_DRAFT, OLD_DRAFT).ok, false);
  assert.equal(summarizeDraftTimeline(undefined, EXPECTED_DRAFT, OLD_DRAFT).ok, false);
  assert.equal(summarizeDraftTimeline(null, EXPECTED_DRAFT, OLD_DRAFT).reason, 'no-samples');
});

function sideEffects(overrides = {}) {
  return {
    before: { total: 0, requests: [] }, after: { total: 0, requests: [] },
    clicks: [
      { tag: 'DIV', role: 'textbox', text: OLD_DRAFT, dataTemplateUse: false },
      { tag: 'BUTTON', role: null, text: 'Open templates', dataTemplateUse: false, dataTemplateToggle: true },
      { tag: 'BUTTON', role: null, text: 'Use draft: Desktop E2E Verified Template', dataTemplateUse: true },
    ],
    teamStateFiles: [], ...overrides,
  };
}

test('no-side-effect policy accepts only one template click, zero requests and no team state', () => {
  const result = evaluateNoSideEffects(sideEffects());
  assert.equal(result.ok, true);
  assert.equal(result.delta, 0);
  assert.equal(result.useDraftClicks, 1);
  assert.deepEqual(result.forbiddenClicks, []);
});

test('no-side-effect policy rejects model requests and counts before/after independently', () => {
  const moved = evaluateNoSideEffects(sideEffects({ after: { total: 1, requests: [{}] } }));
  assert.equal(moved.ok, false);
  assert.ok(moved.reasons.includes('request-count-changed'));
  assert.ok(moved.reasons.includes('model-request-observed'));
  const baseline = evaluateNoSideEffects(sideEffects({ before: { total: 1, requests: [{}] }, after: { total: 1, requests: [{}] } }));
  assert.equal(baseline.ok, false);
  assert.ok(baseline.reasons.includes('requests-before-click'));
});

test('no-side-effect policy rejects approval/send clicks, missing or duplicate Use clicks and spawned state', () => {
  const base = sideEffects().clicks;
  for (const label of ['Approve & Run', 'Send message', 'Submit', 'Start team', 'Spawn coder', 'Run now', 'Retry']) {
    const result = evaluateNoSideEffects(sideEffects({ clicks: [...base, { tag: 'BUTTON', role: null, text: label, dataTemplateUse: false }] }));
    assert.equal(result.ok, false, label);
    assert.equal(result.forbiddenClicks[0].text, label);
  }
  const missing = evaluateNoSideEffects(sideEffects({ clicks: base.filter((click) => !click.dataTemplateUse) }));
  assert.equal(missing.ok, false);
  assert.ok(missing.reasons.includes('expected-one-real-use-draft-click'));
  const duplicate = evaluateNoSideEffects(sideEffects({ clicks: [...base, base[2]] }));
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.useDraftClicks, 2);
  const spawned = evaluateNoSideEffects(sideEffects({ teamStateFiles: ['.agent-teams/x/team.json'] }));
  assert.equal(spawned.ok, false);
  assert.ok(spawned.reasons.includes('team-state-created'));
});

test('loopback provider stub records unexpected submission and fails closed without external traffic', async () => {
  const stub = await startLoopbackProviderStub();
  try {
    assert.deepEqual(stub.snapshot(), { total: 0, requests: [] });
    const response = await fetch('http://127.0.0.1:' + stub.port + '/anthropic/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"stream":true}' });
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.error.type, 'stub_unexpected_request');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const snapshot = stub.snapshot();
    assert.equal(snapshot.total, 1);
    assert.equal(snapshot.requests[0].method, 'POST');
    assert.equal(snapshot.requests[0].urlPath, '/anthropic/v1/messages');
    assert.equal(snapshot.requests[0].bodyBytes, Buffer.byteLength('{"stream":true}'));
  } finally {
    await stub.close();
  }
});
