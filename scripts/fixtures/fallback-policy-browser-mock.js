/*
 * SYNTHETIC in-memory fallback-policy API fixture for the local browser harness.
 * It implements the t21 route shape so the real compiled React editor can be exercised.
 * It is NOT the AgentTeams backend, performs NO provider validation, and is not Desktop.
 */
(function () {
  'use strict';
  var scope = { sessionId: 'sess_demo', teamId: 'team_demo' };
  var PATH = '/plugins/dsh-agent-teams/control-center/fallback';
  var seq = 0;
  var seedCenter = Date.parse('2026-12-31T14:00:00.000Z');
  function rev(n) { return 'fp1_' + ('0000000000000000' + n.toString(36)).slice(-16); }
  function seedMembers() {
    return [
      { memberId: 'backend-dev', name: 'backend-dev', status: 'running', primary: { provider: 'deepseek', model: 'deepseek-chat' }, effective: { provider: 'anthropic', model: 'claude-sonnet-4', routeSource: 'fallback', fallbackActive: true }, fallbackChain: [{ provider: 'anthropic', model: 'claude-sonnet-4' }, { provider: 'openai', model: 'gpt-5.2' }], editable: true, revision: rev(41) },
      { memberId: 'reviewer', name: 'reviewer', status: 'running', primary: { provider: 'openai', model: 'gpt-5.2' }, effective: { provider: 'openai', model: 'gpt-5.2', routeSource: 'primary', fallbackActive: false }, fallbackChain: [], editable: true, revision: rev(42) },
      { memberId: 'docs-writer', name: 'docs-writer', status: 'running', primary: { provider: 'google', model: 'gemini-2.5-pro' }, effective: { provider: 'google', model: 'gemini-2.5-pro', routeSource: 'manual', fallbackActive: false }, fallbackChain: [{ provider: 'openai', model: 'gpt-5.2' }], editable: false, reason: 'resident member is not managed by the live fallback runtime', revision: rev(43) },
    ];
  }
  var state, stats, config;
  function reset() {
    state = { members: seedMembers() };
    stats = { gets: 0, posts: [], getUrls: [], aborted: 0, calls: [] };
    config = { getDelayMs: 0, postDelayMs: 0, failGets: 0, failFollowUpGets: 0, getFailure: null, postFailures: [] };
  }
  reset();
  function clone(value) { return JSON.parse(JSON.stringify(value)); }
  function reply(status, body) {
    return { ok: status >= 200 && status < 300, status: status, headers: { get: function (key) { return key.toLowerCase() === 'content-type' ? 'application/json' : null; } }, json: function () { return Promise.resolve(clone(body)); } };
  }
  function fail(status, code, extra, message) {
    return reply(status, Object.assign({ error: message || 'synthetic fixture error', code: code }, extra || {}));
  }
  function wait(ms, signal) {
    return new Promise(function (resolve, reject) {
      if (signal && signal.aborted) { stats.aborted += 1; reject(new DOMException('Aborted', 'AbortError')); return; }
      var timer = setTimeout(resolve, ms);
      if (signal) signal.addEventListener('abort', function () { clearTimeout(timer); stats.aborted += 1; reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
    });
  }
  function checkedGet() {
    if (config.failGets > 0) {
      config.failGets -= 1;
      var f = config.getFailure || { status: 503, code: 'internal_error', error: 'synthetic read failure' };
      return fail(f.status, f.code, f.extra, f.error);
    }
    if (config.failFollowUpGets > 0) {
      config.failFollowUpGets -= 1;
      return fail(503, 'internal_error', null, 'synthetic follow-up read failure');
    }
    return null;
  }
  async function handleGet(url) {
    if (config.getDelayMs > 0) await wait(config.getDelayMs, arguments[1]);
    stats.gets += 1; stats.getUrls.push(url.pathname + url.search);
    var failed = checkedGet(); if (failed) return failed;
    return reply(200, { teamId: scope.teamId, members: state.members });
  }
  function findMember(id) { for (var i = 0; i < state.members.length; i += 1) if (state.members[i].memberId === id) return state.members[i]; return null; }
  function normalizeChain(chain) {
    if (!Array.isArray(chain) || chain.length > 8) return null;
    var seen = new Set(); var out = [];
    for (var i = 0; i < chain.length; i += 1) {
      var route = chain[i];
      if (!route || typeof route !== 'object' || Array.isArray(route)) return null;
      if (Object.keys(route).some(function (key) { return key !== 'provider' && key !== 'model'; })) return null;
      if (typeof route.provider !== 'string' || typeof route.model !== 'string') return null;
      var provider = route.provider.trim(); var model = route.model.trim();
      if (!provider || !model) return null;
      var key = provider + '\u0000' + model; if (seen.has(key)) return null; seen.add(key);
      out.push({ provider: provider, model: model });
    }
    return out;
  }
  async function handlePost(url, init) {
    if (config.postDelayMs > 0) await wait(config.postDelayMs, init && init.signal);
    var raw = init && init.body; var body;
    try { body = JSON.parse(raw); if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('shape'); } catch (_) { return fail(400, 'invalid_request', null, 'synthetic malformed request'); }
    stats.posts.push({ path: url.pathname, rawBody: raw, body: clone(body), headers: init.headers || {} });
    var expectedKeys = ['fallbackChain', 'memberId', 'revision', 'sessionId', 'teamId'];
    if (JSON.stringify(Object.keys(body).sort()) !== JSON.stringify(expectedKeys)) return fail(400, 'invalid_fallback_chain', null, 'synthetic fixture requires exactly the five contract fields');
    if (body.sessionId !== scope.sessionId || body.teamId !== scope.teamId) return fail(404, 'team_not_found');
    if (config.postFailures.length > 0) {
      var queued = config.postFailures.shift();
      return fail(queued.status, queued.code, queued.details ? { details: queued.details } : null, queued.error || 'synthetic write failure');
    }
    var member = findMember(body.memberId);
    if (!member) return fail(409, 'member_removed');
    if (!member.editable) return fail(409, 'member_not_editable', { details: { reason: member.reason || 'resident member is not managed by the live fallback runtime' } });
    if (typeof body.revision !== 'string' || body.revision !== member.revision) return fail(409, 'revision_conflict', { details: { currentRevision: member.revision } });
    var chain = normalizeChain(body.fallbackChain);
    if (chain === null) return fail(400, 'invalid_fallback_chain', null, 'synthetic chain rejected');
    if (chain.some(function (route) { return route.provider === member.primary.provider && route.model === member.primary.model; })) return fail(400, 'invalid_fallback_route', null, 'synthetic host rejected a duplicate primary route');
    member.fallbackChain = chain;
    member.revision = rev(++seq + 100);
    // Synthetic behavior only: primary, effective route, routeSource, fallbackActive and status stay untouched.
    if (config.failFollowUpGets === 0 && config.nextFollowUpGets) { config.failFollowUpGets = config.nextFollowUpGets; config.nextFollowUpGets = 0; }
    return reply(200, member);
  }
  async function fetchMock(input, init) {
    init = init || {};
    var text = typeof input === 'string' ? input : input && input.url ? input.url : String(input);
    var parsed; try { parsed = new URL(text, 'http://fallback-evidence.invalid'); } catch (_) { return fail(400, 'invalid_request'); }
    var method = String(init.method || (input && input.method) || 'GET').toUpperCase();
    stats.calls.push({ url: text, pathname: parsed.pathname, method: method, hasBody: typeof init.body === 'string', keys: init.body ? Object.keys(JSON.parse(init.body)).sort() : [] });
    try {
      if (parsed.pathname !== PATH) return fail(404, 'not_found', null, 'synthetic fixture has no route at this path');
      if (parsed.searchParams.has('sessionId') || parsed.searchParams.has('teamId')) {
        if (parsed.searchParams.get('sessionId') !== scope.sessionId || parsed.searchParams.get('teamId') !== scope.teamId) return fail(404, 'team_not_found');
      }
      if (method === 'GET') {
        if (config.getDelayMs > 0) await wait(config.getDelayMs, init.signal);
        stats.gets += 1; stats.getUrls.push(parsed.pathname + parsed.search);
        var failed = checkedGet(); return failed || reply(200, { teamId: scope.teamId, members: state.members });
      }
      if (method === 'POST') return await handlePost(parsed, init);
      return fail(405, 'method_not_allowed');
    } catch (error) {
      if (error && error.name === 'AbortError') throw error;
      return fail(500, 'internal_error', null, 'synthetic fixture exception');
    }
  }
  window.__fbMock = {
    fetch: fetchMock, reset: reset,
    inspect: function () { return clone({ teamId: scope.teamId, members: state.members }); },
    stats: function () { return clone(stats); },
    config: function () { return config; },
    setSaved: function (memberId, chain, options) {
      var member = findMember(memberId); if (!member) throw new Error('unknown synthetic member');
      var normalized = normalizeChain(chain); if (normalized === null) throw new Error('invalid synthetic chain');
      member.fallbackChain = normalized; member.revision = rev(++seq + 500);
      if (options && options.editable === false) { member.editable = false; member.reason = options.reason || 'live runtime state is unavailable'; }
      return clone(member);
    },
    removeMember: function (memberId) { state.members = state.members.filter(function (member) { return member.memberId !== memberId; }); },
  };
})();
