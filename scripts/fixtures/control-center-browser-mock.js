(function () {
  'use strict';
  // SYNTHETIC, IN-MEMORY contract fixture for the browser evidence harness only.
  // It mirrors the documented wire shapes of the control-center and existing
  // runtime routes; it is not backend code and never talks to a real server.
  const INITIAL_NOW = Date.parse('2026-12-31T13:30:00.000Z');
  const BASE = '/plugins/dsh-agent-teams/control-center';
  const RUNTIME = '/plugins/dsh-agent-teams';
  const SCOPE = { sessionId: 'sess_demo', teamId: 'team_demo' };
  const clone = (value) => JSON.parse(JSON.stringify(value));
  let now = INITIAL_NOW;
  const tick = (ms) => { now += ms; return now; };
  let runtime, team, center, nextThread;
  const stats = { controlCenterGets: 0, stateGets: 0, aborted: 0, posts: [] };
  const config = { getDelayMs: 0, postDelayMs: 0, failControlGets: 0, failStateGets: 0, getFailure: null, postFailures: [] };
  const OLD_MEMBER_PROMPT = 'Implement budget guards, publish exact test results, and keep the shared worktree clean.';
  const TASK_ROWS = [
    ['t6', 'Freeze runtime contract', 'completed', 'backend-dev', [], 'Contract and revision vocabulary are frozen for the release.'],
    ['t8', 'Implement budget guard', 'running', 'backend-dev', ['t6'], 'Own the budget guard implementation and report exact test results.'],
    ['t9', 'Independently verify budget guard', 'open', 'reviewer', ['t8'], 'Reproduce the budget cap checks without weakening any assertion.'],
    ['t10', 'Document cost dashboard states', 'claimed', 'docs-writer', ['t8'], 'Describe loading, empty, stale and error budget states with screenshots.'],
    ['t11', 'Assemble package and release evidence', 'blocked', 'backend-dev', ['t9', 't10'], 'Attach test results and checksums to the release evidence folder.'],
    ['t12', 'Independent release review', 'blocked', 'reviewer', ['t11'], 'Review the assembled package against the approved acceptance criteria.'],
    ['t15', 'Publish verified fork release', 'open', 'captain', ['t12'], 'Publish only after independent verification and explicit captain approval.'],
    ['t13', 'Legacy desktop smoke run', 'failed', 'reviewer', ['t6'], 'The old run is retained as a failed root cause; do not relabel it as passing.'],
    ['t14', 'Fresh desktop dogfood', 'blocked', 'reviewer', ['t13'], 'Capture new desktop dogfood evidence after the fix; never reuse the failed run.'],
    ['t16', 'Draft offline installer notes', 'cancelled', '', [], 'This draft was cancelled and remains visible for an honest audit trail.'],
    ['t17', 'Remove legacy installer path', 'open', '', ['t16'], 'Finish removing the abandoned installer path and document the cleanup.']
  ];
  function seed() {
    now = INITIAL_NOW; nextThread = 0;
    runtime = { status: 'running', revision: 7, epoch: 2 };
    const tasks = TASK_ROWS.map(([id, subject, state, assignee, dependencies, description]) => ({ id, subject, state, status: state, assignee, dependencies, description, depth: dependencies.length ? 1 : 0, ...(assignee === 'backend-dev' ? { model: 'deepseek / deepseek-chat' } : {}) }));
    team = {
      workspace: 'C:/evidence/agent-teams-demo', teamId: 'team_demo', name: 'Release crew', description: 'Synthetic team for the collaboration and control-center harness.',
      captainSessionId: 'sess_demo', captainModel: 'openai / gpt-5.2', phase: 'active',
      runtimeControl: runtime,
      members: [
        { id: 'mem_backend', name: 'backend-dev', role: 'worker', provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high', initialProvider: 'anthropic', initialModel: 'claude-sonnet-4', routeSource: 'fallback', fallbackActive: true, executionPrompt: OLD_MEMBER_PROMPT, status: 'running', activity: 'Implementing t8', progress: 60, done: 3, total: 5, currentTask: 't8', unread: 1 },
        { id: 'mem_review', name: 'reviewer', role: 'worker', provider: 'openai', model: 'gpt-5.2', reasoningEffort: 'medium', initialProvider: 'openai', initialModel: 'gpt-5.2', routeSource: 'manual', fallbackActive: false, executionPrompt: 'Independently verify release evidence and report blocking findings.', status: 'running', activity: 'Reviewing budget evidence', progress: 25, done: 1, total: 4, currentTask: 't9', unread: 0 },
        { id: 'mem_docs', name: 'docs-writer', role: 'worker', provider: 'google', model: 'gemini-2.5-pro', reasoningEffort: 'low', initialProvider: 'google', initialModel: 'gemini-2.5-pro', routeSource: 'manual', fallbackActive: false, executionPrompt: 'Write clear operator-facing documentation and keep the EN/ZH states accurate.', status: 'running', activity: 'Drafting dashboard guide', progress: 40, done: 2, total: 5, currentTask: 't10', unread: 0 }
      ],
      tasks, messages: []
    };
    const t0 = INITIAL_NOW;
    const delivery = (recipient, mailboxMessageId, state, queuedAt, deliveredAt) => ({ recipient, mailboxMessageId, state, queuedAt, ...(deliveredAt === undefined ? {} : { deliveredAt }) });
    const opsMessages = [
      { id: 'msg_ops_1', threadId: 'thr_ops', rootId: 'msg_ops_1', replyTo: null, sequence: 1, from: 'user', content: 'Morning check-in: are we clear to resume the paused release work once the budget guard is verified?', createdAt: t0 - 3600000, deliveries: [delivery('captain', 'mbx_ops_1_c', 'delivered', t0 - 3599000, t0 - 3598000), delivery('backend-dev', 'mbx_ops_1_b', 'delivered', t0 - 3599000, t0 - 3597000)] },
      { id: 'msg_ops_2', threadId: 'thr_ops', rootId: 'msg_ops_1', replyTo: 'msg_ops_1', sequence: 2, from: 'captain', content: 'Not yet. I will confirm once the budget guard evidence is green and the instruction edits are applied at a new epoch.', createdAt: t0 - 900000, deliveries: [delivery('user', 'mbx_ops_2_u', 'delivered', t0 - 899000, t0 - 898000), delivery('backend-dev', 'mbx_ops_2_b', 'delivered', t0 - 899000, t0 - 897000)] },
      { id: 'msg_ops_3', threadId: 'thr_ops', rootId: 'msg_ops_1', replyTo: 'msg_ops_1', sequence: 3, from: 'backend-dev', content: 'Budget guard tests are green on my side. I am ready for the next instruction.', createdAt: t0 - 120000, deliveries: [delivery('user', 'mbx_ops_3_u', 'delivered', t0 - 119000, t0 - 118000), delivery('captain', 'mbx_ops_3_c', 'delivered', t0 - 119000, t0 - 117000)] }
    ];
    const ops = { id: 'thr_ops', rootId: 'msg_ops_1', title: 'Release readiness check-in', createdBy: 'user', participants: ['user', 'captain', 'backend-dev'], createdAt: t0 - 3600000, updatedAt: t0 - 120000, revision: 3, nextSequence: 4, messages: opsMessages, reads: { user: { lastReadSequence: 1, lastReadAt: t0 - 3000000 }, captain: { lastReadSequence: 3, lastReadAt: t0 - 100000 }, 'backend-dev': { lastReadSequence: 3, lastReadAt: t0 - 110000 } }, unread: {} };
    const review = { id: 'thr_review', rootId: 'msg_rev_1', title: 'Desktop dogfood notes', createdBy: 'captain', participants: ['user', 'captain', 'reviewer'], createdAt: t0 - 2400000, updatedAt: t0 - 2400000, revision: 1, nextSequence: 2, messages: [{ id: 'msg_rev_1', threadId: 'thr_review', rootId: 'msg_rev_1', replyTo: null, sequence: 1, from: 'captain', content: 'The failed desktop smoke test is tracked as a root cause. Please attach fresh evidence after the fix; do not relabel the old run.', createdAt: t0 - 2400000, deliveries: [delivery('user', 'mbx_rev_1_u', 'delivered', t0 - 2399000, t0 - 2398000), delivery('reviewer', 'mbx_rev_1_r', 'delivered', t0 - 2399000, t0 - 2397000)] }], reads: { user: { lastReadSequence: 1, lastReadAt: t0 - 2300000 }, captain: { lastReadSequence: 1 }, reviewer: { lastReadSequence: 1, lastReadAt: t0 - 2350000 } }, unread: {} };
    for (const thread of [ops, review]) recomputeThread(thread);
    const unreadByParticipant = {};
    for (const thread of [ops, review]) unreadByParticipant[thread.id] = Object.assign({}, thread.unread);
    const target = { kind: 'member', id: 'backend-dev' };
    const instructions = [{ target, revisions: [{ revision: 1, target, previous: 'Original scaffold prompt from v0.3.', next: OLD_MEMBER_PROMPT, reason: 'Align the worker with the approved budget safety scope.', editedBy: 'user', editedAt: t0 - 7200000, status: 'applied', appliedAt: t0 - 7000000, appliedEpoch: 1, appliedBy: 'user' }] }];
    const notifications = [
      { id: 'ntf_done', type: 'task_completed', entityId: 't6', title: 'Task completed: Freeze runtime contract', summary: 'The runtime contract was frozen and linked as the prerequisite for budget and packaging work.', createdAt: t0 - 60000, dedupKey: 'task_completed:t6' },
      { id: 'ntf_stalled', type: 'member_stalled', entityId: 'reviewer', title: 'Member stalled: reviewer', summary: 'No progress update arrived before the stall threshold. Review the assignment and decide whether to pause or reassign.', createdAt: t0 - 600000, dedupKey: 'member_stalled:reviewer' },
      { id: 'ntf_approval', type: 'approval_required', entityId: 't15', title: 'Approval required: Publish verified fork release', summary: 'Release publication is waiting for explicit approval after independent verification.', createdAt: t0 - 1800000, dedupKey: 'approval_required:t15', readAt: t0 - 1500000 }
    ];
    center = { revision: 7, threads: [ops, review], unreadByParticipant, instructions, notifications, unreadNotifications: 2 };
  }
  function recomputeThread(thread) {
    const unread = {};
    for (const actor of thread.participants) {
      const cursor = thread.reads[actor] ? thread.reads[actor].lastReadSequence : 0;
      unread[actor] = thread.messages.filter((m) => m.from !== actor && m.sequence > cursor).length;
    }
    thread.unread = unread;
    return thread;
  }
  function syncUnreadMap() { center.unreadByParticipant = {}; for (const thread of center.threads) center.unreadByParticipant[thread.id] = Object.assign({}, thread.unread); }
  function reset() {
    seed(); stats.controlCenterGets = 0; stats.stateGets = 0; stats.aborted = 0; stats.posts = [];
    Object.assign(config, { getDelayMs: 0, postDelayMs: 0, failControlGets: 0, failStateGets: 0, getFailure: null, postFailures: [] });
  }
  function respond(status, payload) { return { ok: status >= 200 && status < 300, status, json: async () => clone(payload) }; }
  function fail(status, code, details, revision, message) { return respond(status, { ok: false, error: message || code, code, ...(details ? { details } : {}), ...(typeof revision === 'number' ? { revision } : {}) }); }
  function abortError() { return typeof DOMException === 'function' ? new DOMException('The operation was aborted', 'AbortError') : Object.assign(new Error('aborted'), { name: 'AbortError' }); }
  function wait(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) { stats.aborted++; reject(abortError()); return; }
      const onAbort = () => { clearTimeout(timer); stats.aborted++; reject(abortError()); };
      const timer = setTimeout(() => { if (signal) signal.removeEventListener('abort', onAbort); resolve(); }, ms);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  function threadSummary(thread) { return { id: thread.id, title: thread.title, participants: thread.participants.slice(), messages: thread.messages.length, unread: Object.assign({}, thread.unread) }; }
  async function handle(input, init) {
    init = init || {};
    const url = new URL(String(input), 'http://control-center-evidence.invalid');
    const path = url.pathname; const method = (init.method || 'GET').toUpperCase(); const signal = init.signal;
    let body = {};
    if (method === 'POST') { try { body = JSON.parse(String(init.body || '{}')); } catch (_) { return fail(400, 'invalid_request'); } }
    const getCenter = method === 'GET' && path === BASE; const getState = method === 'GET' && path === RUNTIME + '/state';
    if (getCenter) stats.controlCenterGets++; if (getState) stats.stateGets++;
    if (method === 'POST') stats.posts.push({ path, body: clone(body) });
    try {
      if (getCenter || getState) { if (config.getDelayMs > 0) await wait(config.getDelayMs, signal); }
      if (method === 'POST' && config.postDelayMs > 0) await wait(config.postDelayMs, signal);
    } catch (error) { return Promise.reject(error); }
    if (getCenter && config.failControlGets > 0) { config.failControlGets--; const f = config.getFailure || { status: 503, code: 'internal_error' }; return fail(f.status, f.code, f.details, f.revision, f.message); }
    if (getState && config.failStateGets > 0) { config.failStateGets--; const f = config.getFailure || { status: 503, code: 'internal_error' }; return fail(f.status, f.code, f.details, f.revision, f.message); }
    if (method === 'POST') {
      const index = config.postFailures.findIndex((entry) => path.endsWith(entry.path));
      if (index >= 0) { const [entry] = config.postFailures.splice(index, 1); return fail(entry.status, entry.code, entry.details, entry.revision, entry.message); }
    }
    if (getCenter || getState) {
      if (method === 'GET' && path === RUNTIME + '/state') {
        if (url.searchParams.get('session') !== SCOPE.sessionId) return fail(404, 'state_not_found');
        return respond(200, { ok: true, teams: [clone(team)] });
      }
      if (url.searchParams.get('sessionId') !== SCOPE.sessionId || url.searchParams.get('teamId') !== SCOPE.teamId) return fail(404, 'team_not_found');
    }
    if (method === 'POST') {
      if (body.sessionId !== SCOPE.sessionId || body.teamId !== SCOPE.teamId) return fail(404, 'team_not_found');
    }
    if (getCenter) return respond(200, Object.assign({ ok: true }, clone(center)));
    if (method === 'GET') return fail(404, 'not_found');
    const rest = path.startsWith(BASE) ? path.slice(BASE.length) : null;
    if (rest === '/instructions') {
      if (runtime.status !== 'paused' && runtime.status !== 'partial') return fail(409, 'team_not_paused', {}, runtime.revision);
      if (typeof body.expectedTeamRevision === 'number' && body.expectedTeamRevision !== runtime.revision) return fail(409, 'revision_conflict', { expectedRevision: body.expectedTeamRevision, currentRevision: runtime.revision }, runtime.revision);
      const target = body.target; if (!target || (target.kind !== 'member' && target.kind !== 'task')) return fail(400, 'invalid_request');
      const member = target.kind === 'member' ? team.members.find((m) => m.name === target.id) : null; const task = target.kind === 'task' ? team.tasks.find((t) => t.id === target.id) : null;
      if (!member && !task) return fail(404, 'target_not_found');
      if (task && ['completed', 'failed', 'cancelled'].includes(task.state)) return fail(409, 'task_terminal');
      if (typeof body.instruction !== 'string' || !body.instruction.trim() || typeof body.reason !== 'string' || !body.reason.trim()) return fail(400, 'invalid_request');
      let history = center.instructions.find((h) => h.target.kind === target.kind && h.target.id === target.id);
      const ordinal = history ? history.revisions.reduce((max, r) => Math.max(max, r.revision), 0) + 1 : 1;
      const previous = target.kind === 'member' ? (member.executionPrompt || null) : (task.description || null);
      const revision = { revision: ordinal, target: { kind: target.kind, id: target.id }, previous, next: body.instruction, reason: body.reason, editedBy: 'user', editedAt: tick(900), status: 'pending', ...(body.requestId ? { requestId: body.requestId } : {}) };
      if (!history) { history = { target: revision.target, revisions: [] }; center.instructions.push(history); } history.revisions.push(revision); center.revision++;
      return respond(200, { ok: true, target: revision.target, revision, teamRuntimeRevision: runtime.revision, applied: false, ...(body.requestId ? { requestId: body.requestId } : {}) });
    }
    if (rest === '/notifications/read') {
      let marked = 0; const readAt = tick(500);
      if (body.all === true) { for (const n of center.notifications) if (n.readAt === undefined) { n.readAt = readAt; marked++; } }
      else if (Array.isArray(body.ids)) { for (const id of body.ids) { const n = center.notifications.find((item) => item.id === id); if (n && n.readAt === undefined) { n.readAt = readAt; marked++; } } }
      else return fail(400, 'invalid_request');
      center.unreadNotifications = center.notifications.filter((n) => n.readAt === undefined).length; center.revision++;
      return respond(200, { ok: true, marked, unread: center.unreadNotifications });
    }
    if (rest === '/threads') {
      const listed = Array.isArray(body.participants) ? body.participants : [];
      const participants = ['user', ...listed.filter((name, index, all) => typeof name === 'string' && name && name !== 'user' && all.indexOf(name) === index)];
      if (participants.length < 2 || typeof body.content !== 'string' || !body.content.trim()) return fail(400, 'invalid_request');
      const createdAt = tick(1500); const n = ++nextThread; const id = 'thr_new_' + n; const messageId = 'msg_new_' + n;
      const content = body.content; const title = typeof body.title === 'string' && body.title.trim() ? body.title : content.slice(0, 60);
      const recipients = participants.filter((name) => name !== 'user');
      const message = { id: messageId, threadId: id, rootId: messageId, replyTo: null, sequence: 1, from: 'user', content, createdAt, deliveries: recipients.map((recipient, index) => ({ recipient, mailboxMessageId: 'mbx_' + messageId + '_' + index, state: 'queued', queuedAt: createdAt })) };
      const thread = { id, rootId: messageId, title, createdBy: 'user', participants, createdAt, updatedAt: createdAt, revision: 1, nextSequence: 2, messages: [message], reads: { user: { lastReadSequence: 1, lastReadAt: createdAt } }, unread: {} };
      recomputeThread(thread); center.threads.push(thread); syncUnreadMap(); center.revision++;
      return respond(200, { ok: true, thread: clone(thread), delivered: false, replayed: false, ...(body.requestId ? { requestId: body.requestId } : {}) });
    }
    if (rest === '/threads/reply') {
      const thread = center.threads.find((t) => t.id === body.threadId); if (!thread) return fail(404, 'thread_not_found');
      if (!thread.participants.includes('user')) return fail(403, 'actor_not_participant');
      if (typeof body.content !== 'string' || !body.content.trim()) return fail(400, 'invalid_request');
      const replyTo = body.replyTo || thread.rootId;
      if (!thread.messages.some((m) => m.id === replyTo)) return fail(404, 'thread_not_found');
      const sequence = thread.nextSequence; const createdAt = tick(1200); const id = 'msg_' + thread.id.replace(/^thr_/, '') + '_' + sequence;
      const recipients = thread.participants.filter((name) => name !== 'user');
      thread.messages.push({ id, threadId: thread.id, rootId: thread.rootId, replyTo, sequence, from: 'user', content: body.content, createdAt, deliveries: recipients.map((recipient, index) => ({ recipient, mailboxMessageId: 'mbx_' + id + '_' + index, state: 'queued', queuedAt: createdAt })) });
      thread.nextSequence++; thread.revision++; thread.updatedAt = createdAt; recomputeThread(thread); syncUnreadMap(); center.revision++;
      return respond(200, { ok: true, thread: clone(thread), delivered: false, replayed: false, ...(body.requestId ? { requestId: body.requestId } : {}) });
    }
    if (rest === '/threads/read') {
      const thread = center.threads.find((t) => t.id === body.threadId); if (!thread) return fail(404, 'thread_not_found');
      const last = thread.messages.reduce((max, m) => Math.max(max, m.sequence), 0); const upTo = typeof body.upToSequence === 'number' ? Math.min(last, body.upToSequence) : last;
      const previous = thread.reads.user ? thread.reads.user.lastReadSequence : 0;
      thread.reads.user = { lastReadSequence: Math.max(previous, upTo), lastReadAt: tick(700) }; recomputeThread(thread); syncUnreadMap(); center.revision++;
      return respond(200, { ok: true, thread: clone(thread) });
    }
    if (path === RUNTIME + '/pause') {
      if (body.expectedRevision !== runtime.revision) return fail(409, 'revision_conflict', { expectedRevision: body.expectedRevision, currentRevision: runtime.revision }, runtime.revision);
      if (runtime.status !== 'running') return fail(409, 'team_transitioning', {}, runtime.revision);
      runtime.status = 'paused'; runtime.revision++; runtime.pausedAt = tick(1000); center.revision = Math.max(center.revision + 1, runtime.revision);
      return respond(200, { ok: true, status: 'paused', revision: runtime.revision, epoch: runtime.epoch });
    }
    if (path === RUNTIME + '/resume') {
      if (body.expectedRevision !== runtime.revision) return fail(409, 'revision_conflict', { expectedRevision: body.expectedRevision, currentRevision: runtime.revision }, runtime.revision);
      if (runtime.status !== 'paused' && runtime.status !== 'partial') return fail(409, 'not_paused', {}, runtime.revision);
      runtime.epoch++; runtime.revision++; const epoch = runtime.epoch; const appliedAt = tick(2000);
      for (const history of center.instructions) for (const revision of history.revisions) if (revision.status === 'pending' || revision.status === 'applying') {
        revision.status = 'applied'; revision.appliedAt = appliedAt; revision.appliedEpoch = epoch; revision.appliedBy = 'user';
        if (revision.target.kind === 'member') { const member = team.members.find((m) => m.name === revision.target.id); if (member) member.executionPrompt = revision.next; }
        else { const task = team.tasks.find((t) => t.id === revision.target.id); if (task) task.description = revision.next; }
      }
      runtime.status = 'running'; delete runtime.pausedAt; center.revision = Math.max(center.revision + 1, runtime.revision);
      return respond(200, { ok: true, status: 'running', revision: runtime.revision, epoch: runtime.epoch });
    }
    return fail(404, 'not_found');
  }
  seed();
  window.__ccMock = { fetch: handle, reset, inspect: () => clone({ center, team, runtime }), teamTasks: () => clone(team.tasks), threadSummary: () => center.threads.map(threadSummary), stats, config };
})();