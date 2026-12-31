/**
 * Browser-side mock API for the local observability evidence harness.
 * Synthetic responses only: this is NOT the integrated backend server.
 * Reads window.__OBS_FIXTURE (from scripts/fixtures/observability-fixture.mjs)
 * and records every call/init made through the component's fetch seam.
 */
(function () {
  window.__mock = { mode: {}, calls: [], reset() { this.calls = []; } };
  window.__mockReset = function () {
    window.__mock.mode = { overview: null, traces: null, tracesMore: null, exports: { traces: null, budget: null }, budgetDisabled: false, costUnavailable: false, tracingDisabled: false, diagnosticsWarn: false, delayMs: 0 };
    window.__mock.calls = [];
  };
  window.__mockReset();
  window.__mockFetch = async function (url, init) {
    // document.setContent() gives an opaque about:blank origin (location.origin === 'null'); use a fixed synthetic base.
    var u = new URL(String(url), 'http://observability-evidence.invalid');
    var mode = window.__mock.mode;
    var f = window.__OBS_FIXTURE;
    var call = { url: u.pathname + u.search, pathname: u.pathname, params: Object.fromEntries(u.searchParams), method: (init && init.method) || 'GET', headers: (init && init.headers) || null, cache: (init && init.cache) || null, at: Date.now(), kind: 'unknown' };
    window.__mock.calls.push(call);
    var base = '/plugins/dsh-agent-teams/observability';
    var clone = function (value) { return JSON.parse(JSON.stringify(value)); };
    var json = function (payload, status, extraHeaders) { return new Response(JSON.stringify(payload), { status: status || 200, headers: Object.assign({ 'content-type': 'application/json' }, extraHeaders || {}) }); };
    var fail = function (spec) { return json({ error: 'Synthetic failure ' + spec.code, code: spec.code }, spec.status); };
    if (mode.delayMs) await new Promise(function (resolve) { setTimeout(resolve, mode.delayMs); });
    if (u.pathname === base + '/export') {
      var format = u.searchParams.get('format');
      if (format === 'traces') {
        call.kind = 'exportTraces';
        var failure = mode.exports.traces;
        if (failure) { if (failure.network) throw new TypeError('Failed to fetch'); return fail(failure); }
        return new Response(f.traceExportText, { status: 200, headers: Object.assign({ 'content-type': 'application/json' }, f.exportHeaders) });
      }
      if (format === 'budget') {
        call.kind = 'exportBudget';
        var budgetFailure = mode.exports.budget;
        if (budgetFailure) { if (budgetFailure.network) throw new TypeError('Failed to fetch'); return fail(budgetFailure); }
        return new Response(f.budgetExportText, { status: 200, headers: Object.assign({ 'content-type': 'application/json' }, f.budgetExportHeaders) });
      }
      return json({ error: 'Synthetic bad format', code: 'invalid_request' }, 400);
    }
    if (u.pathname !== base) return json({ error: 'Synthetic missing route', code: 'http_error' }, 404);
    var view = u.searchParams.get('view') || 'overview';
    if (view === 'overview') {
      call.kind = 'overview';
      if (mode.overview) { if (mode.overview.network) throw new TypeError('Failed to fetch'); return fail(mode.overview); }
      var overview = clone(f.overview);
      if (mode.budgetDisabled) { overview.budget = { enabled: false }; overview.status.budgets.enabled = false; overview.status.budgets.running = false; }
      if (mode.tracingDisabled) { overview.status.tracing.enabled = false; overview.traces.enabled = false; overview.traces.records = []; }
      if (mode.diagnosticsWarn) { overview.traces.diagnostics = { segmentsScanned: 3, linesScanned: 245, corruptLines: 2, oversizeLines: 1, outOfOrderLines: 4 }; }
      if (mode.costUnavailable) {
        var totals = overview.budget.report.totals;
        totals.cost = { kind: 'rate_card_estimate', isBilled: false, currency: 'USD', valueUsd: null, exactUsd: null, ratesConfigured: false, complete: false, lowerBound: true, incompleteReasons: ['no_explicit_rates', 'unpriced_tokens'], unpricedTokens: totals.totalTokens, pricedTokens: 0, estimatedRequestCount: totals.requestCount, actualRequestCount: 0 };
        totals.unpricedTokens = totals.totalTokens;
        totals.pricedTokens = 0;
      }
      return json(overview);
    }
    if (view === 'traces') {
      // Contract: trace pages travel inside the same schema/version envelope as the overview.
      var wrapPage = function (p) { return { schema: 'agent-teams-runtime-observability', version: 1, generatedAtMs: f.overview.generatedAtMs, teamId: f.DEMO.teamId, stateRoot: f.overview.stateRoot, traces: p }; };
      if (mode.traces) { call.kind = 'traces'; if (mode.traces.network) throw new TypeError('Failed to fetch'); return fail(mode.traces); }
      var cursor = u.searchParams.get('cursor') || '';
      var warnDiagnostics = { segmentsScanned: 3, linesScanned: 245, corruptLines: 2, oversizeLines: 1, outOfOrderLines: 4 };
      if (cursor !== '') {
        call.kind = 'tracesMore';
        if (mode.tracesMore) { if (mode.tracesMore.network) throw new TypeError('Failed to fetch'); return fail(mode.tracesMore); }
        var next = clone(f.tracesByCursor[cursor] || { enabled: true, records: [], nextCursor: null, hasMore: false, diagnostics: f.overview.traces.diagnostics });
        if (mode.diagnosticsWarn) next.diagnostics = warnDiagnostics;
        return json(wrapPage(next));
      }
      call.kind = 'traces';
      if (mode.tracingDisabled) return json(wrapPage(clone(f.disabledPage)));
      var names = ['kinds', 'statuses', 'memberId', 'taskId', 'attemptId', 'requestId', 'spanId', 'parentSpanId', 'from', 'to'];
      var hasFilter = names.some(function (name) { return u.searchParams.has(name); });
      if (!hasFilter) {
        var first = clone(f.tracesByCursor['']);
        if (mode.diagnosticsWarn) first.diagnostics = warnDiagnostics;
        return json(wrapPage(first));
      }
      var q = u.searchParams;
      var inList = function (name, value) { var raw = q.get(name); return raw === null || raw.split(',').indexOf(String(value)) !== -1; };
      var records = f.rawRecords.filter(function (record) {
        if (!inList('kinds', record.kind) || !inList('statuses', record.status)) return false;
        var fields = ['memberId', 'taskId', 'attemptId', 'requestId', 'spanId', 'parentSpanId'];
        for (var i = 0; i < fields.length; i++) { var value = q.get(fields[i]); if (value !== null && record[fields[i]] !== value) return false; }
        var from = q.get('from'); var to = q.get('to');
        if (from !== null && record.at < Number(from)) return false;
        if (to !== null && record.at > Number(to)) return false;
        return true;
      });
      return json(wrapPage({ enabled: true, records: records, nextCursor: null, hasMore: false, diagnostics: f.overview.traces.diagnostics }));
    }
    return json({ error: 'Synthetic bad view', code: 'invalid_request' }, 400);
  };
})();
