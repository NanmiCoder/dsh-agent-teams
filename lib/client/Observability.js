import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/** Observability panel: redacted trace timeline and rate-card cost/budget dashboard. Read-only; polling only while the team view is live. */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { IconWarningOutline16 } from "./icons.js";
import { EMPTY_TRACE_DRAFT, EMPTY_TRACE_FILTER, OBSERVABILITY_POLL_MS, TRACE_KINDS, TRACE_STATUSES, TRACE_TEXT_FIELDS, asObservabilityError, downloadTextFile, fetchBudgetReportExport, fetchObservabilityOverview, fetchObservabilityTraces, fetchTraceBundleExport, filterToDraft, formatCostEstimate, formatObservabilityError, formatUsdPair, hasActiveTraceFilters, parseTimeBound, healthStateKey, mergeTraceRecords, scopeKindKey, toLocalDateTimeInput, traceDetailLabelKey, traceFilterParams, traceKindKey, traceMetaLabelKey, traceStatusKey, toggleListValue, validateTraceDraft, } from "./observability-view.js";
import { budgetPercent, formatOperationsCount, formatOperationsDuration, formatOperationsTime } from "./runtime-operations.js";
import css from './Observability.module.css';
const IDLE_POLL = { key: '', data: null, error: null, loading: false };
/** Single-flight, visibility-aware polling with stale-on-error retention; everything is torn down when the scope key changes or the view is inactive. */
function useObservabilityPoll(scopeKey, active, pollMs, load) {
    const [nonce, setNonce] = useState(0);
    const [state, setState] = useState(IDLE_POLL);
    const loadRef = useRef(load);
    loadRef.current = load;
    const refresh = useCallback(() => { setNonce(value => value + 1); }, []);
    useEffect(() => {
        const key = active ? scopeKey : '';
        if (key === '') {
            setState(prev => prev.key === '' ? prev : IDLE_POLL);
            return;
        }
        let cancelled = false;
        let busy = false;
        const run = async () => {
            if (busy || cancelled)
                return;
            busy = true;
            setState(prev => ({ key, data: prev.key === key ? prev.data : null, error: prev.key === key ? prev.error : null, loading: true }));
            try {
                const data = await loadRef.current();
                if (cancelled)
                    return;
                setState({ key, data, error: null, loading: false });
            }
            catch (error) {
                if (cancelled)
                    return;
                const failure = asObservabilityError(error);
                setState(prev => ({ key, data: prev.key === key ? prev.data : null, error: failure, loading: false }));
            }
            finally {
                busy = false;
            }
        };
        const onFocus = () => { if (!document.hidden)
            void run(); };
        const onVisibility = () => { if (!document.hidden)
            void run(); };
        void run();
        const timer = window.setInterval(() => { if (!document.hidden)
            void run(); }, pollMs);
        window.addEventListener('focus', onFocus);
        document.addEventListener('visibilitychange', onVisibility);
        return () => {
            cancelled = true;
            window.clearInterval(timer);
            window.removeEventListener('focus', onFocus);
            document.removeEventListener('visibilitychange', onVisibility);
        };
    }, [scopeKey, active, pollMs, nonce]);
    const current = state.key === (active ? scopeKey : '') ? state : IDLE_POLL;
    return { data: current.data, error: current.error, loading: current.loading, refresh };
}
const EMPTY_FEED = { queryKey: '', records: [], page: null, error: null, loading: false, moreLoading: false, moreError: null };
function filterFieldLabel(t, field) {
    switch (field) {
        case 'from': return t('obs.trace.filterFrom');
        case 'to': return t('obs.trace.filterTo');
        case 'memberId': return t('obs.trace.filterMember');
        case 'taskId': return t('obs.trace.filterTask');
        case 'attemptId': return t('obs.trace.filterAttempt');
        case 'requestId': return t('obs.trace.filterRequest');
        case 'spanId': return t('obs.trace.filterSpan');
        case 'parentSpanId': return t('obs.trace.filterParentSpan');
        default: return field;
    }
}
function filterIssueText(t, state) {
    switch (state.issue) {
        case 'fromInvalid': return t('obs.trace.issueFromInvalid');
        case 'toInvalid': return t('obs.trace.issueToInvalid');
        case 'rangeInverted': return t('obs.trace.issueRangeInverted');
        default: return t('obs.trace.issueTextTooLong', { field: filterFieldLabel(t, state.field) });
    }
}
function detailLabel(t, key) {
    const localeKey = traceDetailLabelKey(key);
    return localeKey === null ? key : t(localeKey);
}
function metaLabel(t, key) {
    const localeKey = traceMetaLabelKey(key);
    return localeKey === null ? key : t(localeKey);
}
function healthLabel(t, state) {
    return state === 'ok' || state === 'warning' || state === 'exhausted' ? t(healthStateKey(state)) : state;
}
function summaryText(t, summary) {
    return t('obs.budget.summary', { ok: summary.ok, warning: summary.warning, exhausted: summary.exhausted });
}
function ObservabilityErrorBox({ t, error, onRetry, stale = false }) {
    return (_jsxs("div", { className: stale ? css.staleBox : css.errorBox, role: stale ? 'status' : 'alert', "data-obs-error": error.code, "data-obs-stale": stale ? 'true' : undefined, children: [_jsx(IconWarningOutline16, {}), _jsxs("div", { className: css.errorBody, children: [_jsx("p", { className: css.errorTitle, children: t(stale ? 'obs.stale' : 'obs.error.title') }), _jsxs("p", { className: css.errorDetail, children: [formatObservabilityError(t, error), " ", _jsx("span", { className: css.codeTag, children: t('obs.error.code', { code: error.code }) })] })] }), _jsx("button", { type: 'button', className: css.btn, onClick: onRetry, children: t('obs.retry') })] }));
}
// ---------------------------------------------------------------------------
// Budget dashboard
// ---------------------------------------------------------------------------
function formatAggregateCost(usage) {
    return formatCostEstimate(usage.cost) ?? '—';
}
function BudgetMeter({ percent, label }) {
    const clamped = Math.max(0, Math.min(100, percent));
    const level = clamped >= 100 ? 'exhausted' : clamped >= 80 ? 'warning' : 'ok';
    return (_jsx("div", { className: css.meter, role: 'meter', "aria-label": label, "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": Math.round(clamped), children: _jsx("span", { className: css.meterFill, "data-level": level, style: { width: clamped.toFixed(1) + '%' } }) }));
}
function CostFlags({ cost, t }) {
    return (_jsxs("div", { className: css.chipRow, children: [_jsx("span", { className: css.chipNeutral, children: t('obs.budget.notBilled') }), cost.complete
                ? _jsx("span", { className: css.chipGood, children: t('obs.budget.complete') })
                : _jsx("span", { className: css.chipWarn, children: t('obs.budget.lowerBound') }), cost.unpricedTokens > 0 && _jsx("span", { className: css.chipBad, children: t('obs.budget.unpricedHint') })] }));
}
function IncompleteReasons({ cost, t }) {
    if (cost.incompleteReasons.length === 0)
        return null;
    return (_jsxs("div", { className: css.incomplete, "data-obs-incomplete": true, children: [_jsx("h5", { className: css.subHead, children: t('obs.budget.incompleteTitle') }), _jsx("ul", { className: css.reasonList, children: cost.incompleteReasons.map(reason => {
                    const labelKey = ('obs.budget.incomplete.' + reason);
                    const descKey = ('obs.budget.incomplete.' + reason + '.desc');
                    return _jsxs("li", { "data-incomplete-reason": reason, children: [_jsx("strong", { children: t(labelKey) }), " ", t(descKey)] }, reason);
                }) })] }));
}
function ScopeBudgetCard({ scope, t }) {
    const scopeName = t(scopeKindKey(scope.scope));
    const tokenPercent = budgetPercent(scope.usage.totalTokens, scope.budget.maxTokens);
    const costUsed = scope.usage.cost.valueUsd;
    const costPercent = costUsed === null ? null : budgetPercent(costUsed, scope.budget.maxCostUsd);
    const costUsedText = formatCostEstimate(scope.usage.cost) ?? t('obs.budget.costUnavailable');
    const costLimitText = formatUsdPair(scope.budget.maxCostUsd, scope.budget.maxCostUsdExact);
    const triggers = scope.state === 'exhausted' ? scope.exhaustedReasons : scope.state === 'warning' ? scope.warningReasons : [];
    const allReasons = triggers.length > 0 ? triggers : scope.reasons;
    return (_jsxs("li", { className: css.scopeCard, "data-obs-scope-card": scope.scope, "data-obs-scope-state": scope.state, children: [_jsxs("div", { className: css.scopeHead, children: [_jsxs("div", { className: css.scopeTitleWrap, children: [_jsx("span", { className: css.scopeKind, children: scopeName }), _jsx("code", { className: css.scopeId, children: scope.scopeId })] }), _jsx("span", { className: css.healthPill, "data-state": scope.state, children: t(healthStateKey(scope.state)) })] }), _jsxs("p", { className: css.scopeMeta, children: [t('obs.budget.rule', { ruleId: scope.ruleId }), " \u00B7 ", t('obs.budget.warningAt', { percent: Math.round(scope.budget.warningRatio * 100) })] }), _jsxs("div", { className: css.meterRow, children: [_jsxs("div", { className: css.meterHead, children: [_jsx("span", { children: scope.budget.maxTokens === null ? t('obs.budget.scopeTokensNoLimit', { used: formatOperationsCount(scope.usage.totalTokens) }) : t('obs.budget.scopeTokens', { used: formatOperationsCount(scope.usage.totalTokens), limit: formatOperationsCount(scope.budget.maxTokens) }) }), tokenPercent !== null && _jsxs("span", { className: css.meterPercent, children: [Math.round(tokenPercent), "%"] })] }), tokenPercent !== null && _jsx(BudgetMeter, { percent: tokenPercent, label: t('obs.budget.meterTokens', { scope: scopeName, scopeId: scope.scopeId, percent: Math.round(tokenPercent) }) })] }), _jsxs("div", { className: css.meterRow, children: [_jsxs("div", { className: css.meterHead, children: [_jsx("span", { children: costLimitText === null ? t('obs.budget.scopeCostNoLimit', { used: costUsedText }) : t('obs.budget.scopeCost', { used: costUsedText, limit: costLimitText }) }), costPercent !== null && _jsxs("span", { className: css.meterPercent, children: [Math.round(costPercent), "%"] })] }), costPercent !== null && _jsx(BudgetMeter, { percent: costPercent, label: t('obs.budget.meterCost', { scope: scopeName, scopeId: scope.scopeId, percent: Math.round(costPercent) }) })] }), allReasons.length > 0 && _jsx("p", { className: css.reasons, children: t('obs.budget.scopeTriggers', { reasons: allReasons.map(reason => t(reason === 'cost' ? 'obs.budget.reason.cost' : 'obs.budget.reason.token')).join(' · ') }) }), scope.budget.maxCostUsd !== null && scope.usage.cost.valueUsd === null && _jsx("p", { className: css.hint, children: t('obs.budget.costUnavailable') })] }));
}
function ActionsList({ actions, t }) {
    if (actions.length === 0)
        return _jsx("p", { className: css.hint, "data-obs-actions-empty": true, children: t('obs.budget.actionsEmpty') });
    return (_jsx("ul", { className: css.cardList, "data-obs-actions": true, children: actions.map(action => (_jsxs("li", { className: css.actionCard, "data-obs-action": action.kind, "data-obs-action-state": action.state, children: [_jsxs("div", { className: css.actionHead, children: [_jsx("span", { className: css.actionPill, "data-kind": action.kind, children: t(('obs.budget.actionKind.' + action.kind)) }), _jsx("span", { className: css.healthPill, "data-state": action.state, children: t(healthStateKey(action.state)) }), _jsxs("span", { className: css.actionScope, children: [t(scopeKindKey(action.scope)), " \u00B7 ", _jsx("code", { children: action.scopeId }), " \u00B7 ", action.ruleId] })] }), _jsx("p", { className: css.actionSummary, children: action.summary }), action.suggestedModel !== null && _jsx("p", { className: css.hint, children: t('obs.budget.actionSuggested', { model: action.suggestedModel }) }), _jsx("p", { className: css.actionMeta, children: t('obs.budget.actionAt', { time: formatOperationsTime(action.evaluatedAtMs) || '—' }) })] }, action.id))) }));
}
function BudgetSection({ budget, projectId, t, exporting, onExport, exportNotice, exportError }) {
    if (!budget.enabled) {
        return (_jsxs("section", { className: css.section, "aria-labelledby": 'obs-budget-title', "data-obs-budget": 'disabled', children: [_jsx("h4", { id: 'obs-budget-title', className: css.sectionTitle, children: t('obs.budget.title') }), _jsx("p", { className: css.infoBox, children: t('obs.budget.disabled') })] }));
    }
    const report = budget.report;
    const cost = report.totals.cost;
    const costText = formatCostEstimate(cost);
    const recentRequests = [...report.requests].reverse().slice(0, 12);
    const total = report.totals;
    return (_jsxs("section", { className: css.section, "aria-labelledby": 'obs-budget-title', "data-obs-budget": 'enabled', "data-obs-budget-state": report.state, children: [_jsxs("div", { className: css.sectionHead, children: [_jsxs("div", { children: [_jsx("h4", { id: 'obs-budget-title', className: css.sectionTitle, children: t('obs.budget.title') }), _jsx("p", { className: css.sectionSub, children: t('obs.budget.subtitle') })] }), _jsx("button", { type: 'button', className: css.btn, onClick: onExport, disabled: exporting, "aria-busy": exporting, "data-obs-export": 'budget', children: exporting ? t('obs.budget.exporting') : t('obs.budget.export') })] }), exportNotice !== null && _jsx("p", { className: css.exportNotice, role: 'status', "data-obs-export-notice": 'budget', children: exportNotice }), exportError !== null && _jsxs("p", { className: css.exportError, role: 'alert', "data-obs-export-error": exportError.code, children: [t('obs.exportFailed'), " ", formatObservabilityError(t, exportError)] }), _jsx("p", { className: css.costBanner, "data-obs-cost-notice": true, children: t('obs.budget.costNotice') }), _jsx("p", { className: css.serverNotice, lang: 'en', children: report.costNotice }), _jsxs("p", { className: css.budgetMeta, children: [_jsx("span", { className: css.healthPill, "data-state": report.state, children: t(healthStateKey(report.state)) }), _jsx("span", { children: summaryText(t, report.summary) }), _jsx("span", { children: t('obs.budget.meta', { time: formatOperationsTime(report.generatedAtMs) || '—', day: report.activeDay }) }), _jsx("span", { children: t('obs.budget.project', { projectId: projectId || budget.projectId }) })] }), _jsx("h5", { className: css.subHead, children: t('obs.budget.overview') }), _jsxs("div", { className: css.cards, children: [_jsxs("article", { className: css.card, "data-obs-card": 'estimated-cost', children: [_jsx("p", { className: css.cardLabel, children: t('obs.budget.estimatedCost') }), _jsx("p", { className: css.cardValue, "data-obs-estimated-cost": costText === null ? 'unavailable' : 'value', children: costText ?? t('obs.budget.costUnavailable') }), _jsx(CostFlags, { cost: cost, t: t })] }), _jsxs("article", { className: css.card, "data-obs-card": 'tokens', children: [_jsx("p", { className: css.cardLabel, children: t('obs.budget.totalTokens') }), _jsx("p", { className: css.cardValue, children: formatOperationsCount(total.totalTokens) }), _jsx("p", { className: css.cardHint, children: t('obs.budget.tokensBreakdown', { input: formatOperationsCount(total.tokensByCategory.input), output: formatOperationsCount(total.tokensByCategory.output), cacheRead: formatOperationsCount(total.tokensByCategory.cacheRead), cacheWrite: formatOperationsCount(total.tokensByCategory.cacheWrite) }) })] }), _jsxs("article", { className: css.card, "data-obs-card": 'requests', children: [_jsx("p", { className: css.cardLabel, children: t('obs.budget.requests') }), _jsx("p", { className: css.cardValue, children: formatOperationsCount(total.requestCount) }), _jsx("p", { className: css.cardHint, children: t('obs.budget.requestsBreakdown', { actual: formatOperationsCount(total.actualRequestCount), estimated: formatOperationsCount(total.estimatedRequestCount) }) })] }), _jsxs("article", { className: css.card, "data-obs-card": 'priced', children: [_jsx("p", { className: css.cardLabel, children: t('obs.budget.priced') }), _jsx("p", { className: css.cardValue, children: formatOperationsCount(total.pricedTokens) }), _jsx("p", { className: css.cardHint, children: t('obs.budget.pricedHint') })] }), _jsxs("article", { className: css.card, "data-obs-card": 'unpriced', "data-obs-unpriced": total.unpricedTokens > 0 ? 'yes' : 'no', children: [_jsx("p", { className: css.cardLabel, children: t('obs.budget.unpriced') }), _jsx("p", { className: css.cardValue, children: formatOperationsCount(total.unpricedTokens) }), _jsx("p", { className: css.cardHint, children: t('obs.budget.unpricedHint') })] })] }), _jsxs("p", { className: css.hint, children: [t('obs.budget.tokensFromActual', { count: formatOperationsCount(total.tokensFromActual) }), " \u00B7 ", t('obs.budget.tokensFromEstimate', { count: formatOperationsCount(total.tokensFromEstimate) })] }), _jsx(IncompleteReasons, { cost: cost, t: t }), _jsx("h5", { className: css.subHead, children: t('obs.budget.scopesTitle') }), report.activeScopes.length === 0
                ? _jsx("p", { className: css.hint, "data-obs-scopes-empty": true, children: t('obs.budget.scopesEmpty') })
                : _jsx("ul", { className: css.scopeList, children: report.activeScopes.map(scope => _jsx(ScopeBudgetCard, { scope: scope, t: t }, scope.scope + ':' + scope.scopeId + ':' + scope.ruleId)) }), _jsx("h5", { className: css.subHead, children: t('obs.budget.actionsTitle') }), _jsx(ActionsList, { actions: report.actions, t: t }), _jsx("h5", { className: css.subHead, children: t('obs.budget.daysTitle') }), report.days.length === 0
                ? _jsx("p", { className: css.hint, children: t('obs.budget.daysEmpty') })
                : (_jsx("div", { className: css.tableWrap, role: 'region', "aria-label": t('obs.budget.daysTitle'), tabIndex: 0, children: _jsxs("table", { className: css.table, children: [_jsx("thead", { children: _jsxs("tr", { children: [_jsx("th", { scope: 'col', children: t('obs.budget.colDay') }), _jsx("th", { scope: 'col', children: t('obs.budget.colStatus') }), _jsx("th", { scope: 'col', children: t('obs.budget.colRequests') }), _jsx("th", { scope: 'col', children: t('obs.budget.colTokens') }), _jsx("th", { scope: 'col', children: t('obs.budget.colCost') })] }) }), _jsx("tbody", { children: report.days.map(day => (_jsxs("tr", { "data-obs-day": day.day, children: [_jsx("th", { scope: 'row', children: day.day }), _jsxs("td", { children: [day.active ? t('obs.budget.dayActive') : t('obs.budget.dayInactive'), day.budget !== null ? ' · ' + t(healthStateKey(day.budget.state)) : ''] }), _jsx("td", { className: css.numeric, children: formatOperationsCount(day.usage.requestCount) }), _jsx("td", { className: css.numeric, children: formatOperationsCount(day.usage.totalTokens) }), _jsx("td", { className: css.numeric, children: formatAggregateCost(day.usage) })] }, day.day))) })] }) })), _jsx("h5", { className: css.subHead, children: t('obs.budget.modelsTitle') }), report.models.length === 0
                ? _jsx("p", { className: css.hint, children: t('obs.budget.modelsEmpty') })
                : (_jsx("div", { className: css.tableWrap, role: 'region', "aria-label": t('obs.budget.modelsTitle'), tabIndex: 0, children: _jsxs("table", { className: css.table, children: [_jsx("thead", { children: _jsxs("tr", { children: [_jsx("th", { scope: 'col', children: t('obs.budget.colModel') }), _jsx("th", { scope: 'col', children: t('obs.budget.colRequests') }), _jsx("th", { scope: 'col', children: t('obs.budget.colTokens') }), _jsx("th", { scope: 'col', children: t('obs.budget.colUnpriced') }), _jsx("th", { scope: 'col', children: t('obs.budget.colCost') })] }) }), _jsx("tbody", { children: report.models.map(model => (_jsxs("tr", { "data-obs-model": model.model, children: [_jsx("th", { scope: 'row', children: _jsx("code", { children: model.model }) }), _jsx("td", { className: css.numeric, children: formatOperationsCount(model.usage.requestCount) }), _jsx("td", { className: css.numeric, children: formatOperationsCount(model.usage.totalTokens) }), _jsx("td", { className: css.numeric, children: formatOperationsCount(model.usage.unpricedTokens) }), _jsx("td", { className: css.numeric, children: formatAggregateCost(model.usage) })] }, model.model))) })] }) })), _jsx("h5", { className: css.subHead, children: t('obs.budget.requestsTitle') }), report.requests.length === 0
                ? _jsx("p", { className: css.hint, children: t('obs.budget.requestsEmpty') })
                : (_jsxs(_Fragment, { children: [_jsx("ul", { className: css.requestList, "data-obs-requests": true, children: recentRequests.map(request => (_jsxs("li", { className: css.requestRow, "data-obs-request-source": request.source, children: [_jsx("span", { className: css.sourcePill, "data-source": request.source, children: t(('obs.budget.source.' + request.source)) }), _jsx("code", { className: css.requestId, children: request.requestId }), _jsx("span", { className: css.requestModel, children: request.model }), _jsx("span", { className: css.requestTokens, children: t('obs.budget.requestTokens', { tokens: formatOperationsCount(request.totalTokens) }) }), _jsx("span", { className: css.requestTime, children: formatOperationsTime(request.atMs) || '—' })] }, request.requestId + '|' + request.atMs))) }), report.requests.length > recentRequests.length && _jsx("p", { className: css.hint, children: t('obs.budget.requestsShowing', { shown: recentRequests.length, total: report.requests.length }) })] }))] }));
}
// ---------------------------------------------------------------------------
// Runtime status (diagnostics, notices, recorded evaluations)
// ---------------------------------------------------------------------------
const HEALTH_LOOKUP = ['ok', 'warning', 'exhausted'];
function StatusSection({ status, stateRoot, t }) {
    const diagnostics = status.diagnostics.slice(0, 10);
    const evaluations = Object.entries(status.budgets.evaluations);
    const { tracing, budgets } = status;
    return (_jsxs("section", { className: css.section, "aria-labelledby": 'obs-status-title', "data-obs-status": true, children: [_jsx("h4", { id: 'obs-status-title', className: css.sectionTitle, children: t('obs.status.title') }), _jsxs("div", { className: css.statusGrid, children: [_jsxs("div", { className: css.statusItem, children: [_jsx("span", { className: css.pill, "data-on": tracing.enabled ? 'true' : 'false', children: tracing.enabled ? t('obs.status.tracingOn') : t('obs.status.tracingOff') }), tracing.enabled && tracing.dir !== '' && _jsx("span", { className: css.statusDir, children: t('obs.status.traceDir', { dir: tracing.dir }) })] }), _jsxs("div", { className: css.statusItem, children: [_jsx("span", { className: css.pill, "data-on": budgets.enabled ? 'true' : 'false', children: budgets.enabled ? t('obs.status.budgetsOn') : t('obs.status.budgetsOff') }), budgets.enabled && (_jsxs(_Fragment, { children: [_jsx("span", { className: css.pill, "data-on": budgets.running ? 'true' : 'false', children: budgets.running ? t('obs.status.budgetsRunning') : t('obs.status.budgetsIdle') }), _jsx("span", { className: css.statusMeta, children: t('obs.status.lastPoll', { time: budgets.lastPollAtMs === null ? t('obs.status.never') : formatOperationsTime(budgets.lastPollAtMs) || '—' }) }), _jsx("span", { className: css.statusMeta, children: t('obs.status.interval', { seconds: Math.round(budgets.pollIntervalMs / 100) / 10 }) }), budgets.lastPollError !== null && _jsx("span", { className: css.warnText, children: t('obs.status.pollError', { message: budgets.lastPollError }) })] }))] })] }), _jsx("h5", { className: css.subHead, children: t('obs.status.diagnostics') }), status.diagnostics.length === 0
                ? _jsx("p", { className: css.hint, "data-obs-diagnostics-empty": true, children: t('obs.status.diagnosticsEmpty') })
                : (_jsx("ul", { className: css.diagList, "data-obs-diagnostics": true, children: diagnostics.map((diagnostic, index) => (_jsxs("li", { className: css.diagItem, "data-obs-diagnostic-code": diagnostic.code, children: [_jsx("span", { className: css.diagCode, children: diagnostic.code }), _jsx("span", { className: css.diagTime, children: formatOperationsTime(diagnostic.atMs) || '—' }), _jsx("span", { className: css.diagMessage, children: diagnostic.message }), _jsx("span", { className: css.codeTag, children: t('obs.status.diagnosticsCode', { code: diagnostic.code }) })] }, diagnostic.atMs + ':' + diagnostic.code + ':' + index))) })), status.diagnostics.length > diagnostics.length && _jsx("p", { className: css.hint, children: t('obs.status.diagnosticsMore', { shown: diagnostics.length, total: status.diagnostics.length }) }), _jsx("h5", { className: css.subHead, children: t('obs.status.notices') }), status.notices.length === 0
                ? _jsx("p", { className: css.hint, "data-obs-notices-empty": true, children: t('obs.status.noticesEmpty') })
                : (_jsx("ul", { className: css.cardList, "data-obs-notices": true, children: status.notices.map(notice => (_jsxs("li", { className: css.actionCard, "data-obs-notice": notice.kind, children: [_jsxs("div", { className: css.actionHead, children: [_jsx("span", { className: css.actionPill, "data-kind": notice.kind, children: t(('obs.budget.actionKind.' + notice.kind)) }), _jsx("span", { className: css.healthPill, "data-state": notice.budgetState, children: t(healthStateKey(notice.budgetState)) }), _jsxs("span", { className: css.actionScope, children: [t(scopeKindKey(notice.scope)), " \u00B7 ", _jsx("code", { children: notice.scopeId }), " \u00B7 ", notice.ruleId] })] }), _jsx("p", { className: css.actionSummary, children: notice.summary }), notice.suggestedModel !== null && _jsx("p", { className: css.hint, children: t('obs.budget.actionSuggested', { model: notice.suggestedModel }) }), _jsxs("p", { className: css.actionMeta, children: [formatOperationsTime(notice.atMs) || '—', " \u00B7 ", notice.id] })] }, notice.id))) })), _jsx("h5", { className: css.subHead, children: t('obs.status.evaluations') }), evaluations.length === 0
                ? _jsx("p", { className: css.hint, "data-obs-evaluations-empty": true, children: t('obs.status.evaluationsEmpty') })
                : (_jsx("ul", { className: css.evalList, "data-obs-evaluations": true, children: evaluations.map(([root, evaluation]) => (_jsxs("li", { className: css.evalItem, "data-obs-evaluation-root": root === stateRoot ? 'current' : 'other', children: [_jsxs("div", { className: css.evalHead, children: [_jsx("span", { className: css.healthPill, "data-state": HEALTH_LOOKUP.includes(evaluation.state) ? evaluation.state : 'ok', children: healthLabel(t, evaluation.state) }), _jsxs("span", { className: css.actionMeta, children: [t('obs.status.evalAt', { time: formatOperationsTime(evaluation.atMs) || '—' }), " \u00B7 ", summaryText(t, evaluation.summary)] })] }), root === stateRoot && _jsx("p", { className: css.hint, children: t('obs.status.scope') }), root !== stateRoot && _jsx("p", { className: css.hint, children: _jsx("code", { children: root }) }), _jsx("p", { className: css.evalActions, children: evaluation.actionIds.length === 0 ? t('obs.status.evalNone') : t('obs.status.evalActions', { ids: evaluation.actionIds.join(', ') }) })] }, root))) }))] }));
}
// ---------------------------------------------------------------------------
// Trace timeline
// ---------------------------------------------------------------------------
function TraceRow({ record, t }) {
    const correlation = [
        { label: 'obs.trace.corr.memberId', value: record.memberId },
        { label: 'obs.trace.corr.taskId', value: record.taskId },
        { label: 'obs.trace.corr.attemptId', value: record.attemptId },
        { label: 'obs.trace.corr.requestId', value: record.requestId },
        { label: 'obs.trace.corr.spanId', value: record.spanId },
        { label: 'obs.trace.corr.parentSpanId', value: record.parentSpanId },
        { label: 'obs.trace.corr.teamId', value: record.teamId },
        { label: 'obs.trace.corr.seq', value: String(record.seq) },
    ];
    return (_jsxs("li", { className: css.event, "data-trace-seq": record.seq, "data-trace-kind": record.kind, "data-trace-status": record.status, children: [_jsxs("div", { className: css.eventHead, children: [_jsx("span", { className: css.seq, children: t('obs.trace.seq', { seq: record.seq }) }), _jsx("span", { className: css.kindPill, "data-kind": record.kind, children: t(traceKindKey(record.kind)) }), _jsx("span", { className: css.statusPill, "data-status": record.status, children: t(traceStatusKey(record.status)) }), _jsx("span", { className: css.time, children: formatOperationsTime(record.at) || '—' }), record.durationMs !== null && _jsx("span", { className: css.duration, children: formatOperationsDuration(record.durationMs) })] }), _jsxs("div", { className: css.eventLine, children: [record.memberId !== null && _jsxs("span", { className: css.inlineChip, children: [_jsx("span", { className: css.chipLabel, children: t('obs.trace.corr.memberId') }), " ", _jsx("code", { children: record.memberId })] }), record.taskId !== null && _jsxs("span", { className: css.inlineChip, children: [_jsx("span", { className: css.chipLabel, children: t('obs.trace.corr.taskId') }), " ", _jsx("code", { children: record.taskId })] }), record.details.map((field, index) => _jsxs("span", { className: css.inlineChip, children: [_jsx("span", { className: css.chipLabel, children: detailLabel(t, field.key) }), " ", _jsx("code", { children: field.value })] }, field.key + ':' + index))] }), _jsxs("details", { className: css.eventDetails, children: [_jsx("summary", { className: css.eventSummary, children: t('obs.trace.details') }), _jsxs("div", { className: css.eventBody, children: [_jsx("dl", { className: css.corrGrid, children: correlation.map(item => (_jsxs("div", { className: css.corrItem, children: [_jsx("dt", { children: t(item.label) }), _jsx("dd", { children: item.value === null || item.value === '' ? _jsx("span", { className: css.unset, children: t('obs.trace.unset') }) : _jsx("code", { children: item.value }) })] }, item.label))) }), _jsx("h6", { className: css.metaTitle, children: t('obs.trace.metadata') }), record.metadata.length === 0
                                ? _jsx("p", { className: css.hint, children: t('obs.trace.metadataEmpty') })
                                : (_jsx("dl", { className: css.metaGrid, children: record.metadata.map((field, index) => (_jsxs("div", { className: css.metaRow, "data-obs-meta-key": field.key, children: [_jsx("dt", { children: metaLabel(t, field.key) }), _jsx("dd", { children: _jsx("code", { children: field.value }) })] }, field.key + ':' + index))) }))] })] })] }));
}
// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------
export function ObservabilityPanel(props) {
    const { teamId, sessionId, active, memberOptions = [], taskOptions = [], t, fetchImpl, pollMs = OBSERVABILITY_POLL_MS } = props;
    const live = active && teamId !== '' && sessionId !== '';
    const scopeKey = live ? sessionId + '|' + teamId : '';
    const scope = { sessionId, teamId };
    const uid = useId();
    const headingId = uid + '-title';
    const errorId = uid + '-filter-error';
    const memberListId = uid + '-members';
    const taskListId = uid + '-tasks';
    const overview = useObservabilityPoll(scopeKey, live, pollMs, () => fetchObservabilityOverview({ sessionId, teamId, fetchImpl }));
    const [draft, setDraft] = useState(EMPTY_TRACE_DRAFT);
    const [applied, setApplied] = useState(EMPTY_TRACE_FILTER);
    const [formIssue, setFormIssue] = useState(null);
    const [tracesNonce, setTracesNonce] = useState(0);
    const [feed, setFeed] = useState(EMPTY_FEED);
    const moreBusyRef = useRef(false);
    const moreTokenRef = useRef(0);
    const [traceExporting, setTraceExporting] = useState(false);
    const [budgetExporting, setBudgetExporting] = useState(false);
    const [traceExportNotice, setTraceExportNotice] = useState(null);
    const [budgetExportNotice, setBudgetExportNotice] = useState(null);
    const [traceExportError, setTraceExportError] = useState(null);
    const [budgetExportError, setBudgetExportError] = useState(null);
    const filterParams = traceFilterParams(applied);
    const filterKey = new URLSearchParams(filterParams).toString();
    const tracesKey = live ? scopeKey + '|' + filterKey : '';
    const appliedRef = useRef(applied);
    appliedRef.current = applied;
    // Trace timeline polling: resets on filter/scope change, merges appended pages, keeps stale data on refresh errors.
    useEffect(() => {
        moreTokenRef.current += 1;
        moreBusyRef.current = false;
        if (!live || tracesKey === '') {
            setFeed(prev => prev.queryKey === '' ? prev : EMPTY_FEED);
            return;
        }
        let cancelled = false;
        let busy = false;
        const run = async () => {
            if (busy || cancelled)
                return;
            busy = true;
            setFeed(prev => prev.queryKey === tracesKey ? { ...prev, loading: true } : { ...EMPTY_FEED, queryKey: tracesKey, loading: true });
            try {
                const page = await fetchObservabilityTraces({ sessionId, teamId, filter: appliedRef.current, cursor: null, fetchImpl });
                if (cancelled)
                    return;
                setFeed(prev => {
                    const same = prev.queryKey === tracesKey;
                    const base = same ? prev.records : [];
                    const records = mergeTraceRecords(base, page.records);
                    const lastFirst = page.records.length > 0 ? (page.records[page.records.length - 1]?.seq ?? -1) : -1;
                    const loadedBeyondFirst = same && base.some(record => record.seq > lastFirst);
                    const previousHadMore = same && prev.page !== null && prev.page.hasMore;
                    const hasMore = loadedBeyondFirst ? previousHadMore : page.hasMore;
                    const nextCursor = loadedBeyondFirst ? (previousHadMore ? prev.page?.nextCursor ?? null : null) : page.nextCursor;
                    return {
                        queryKey: tracesKey, records,
                        page: { generatedAtMs: page.generatedAtMs, enabled: page.enabled, hasMore, nextCursor, diagnostics: page.diagnostics },
                        error: null, loading: false, moreLoading: same ? prev.moreLoading : false, moreError: null,
                    };
                });
            }
            catch (error) {
                if (cancelled)
                    return;
                const failure = asObservabilityError(error);
                setFeed(prev => prev.queryKey === tracesKey ? { ...prev, loading: false, error: failure } : { ...EMPTY_FEED, queryKey: tracesKey, error: failure });
            }
            finally {
                busy = false;
            }
        };
        const onFocus = () => { if (!document.hidden)
            void run(); };
        const onVisibility = () => { if (!document.hidden)
            void run(); };
        void run();
        const timer = window.setInterval(() => { if (!document.hidden)
            void run(); }, pollMs);
        window.addEventListener('focus', onFocus);
        document.addEventListener('visibilitychange', onVisibility);
        return () => {
            cancelled = true;
            window.clearInterval(timer);
            window.removeEventListener('focus', onFocus);
            document.removeEventListener('visibilitychange', onVisibility);
        };
    }, [tracesKey, live, pollMs, sessionId, teamId, fetchImpl, tracesNonce]);
    const displayed = feed.queryKey === tracesKey ? feed : EMPTY_FEED;
    const page = displayed.page;
    const records = displayed.records;
    const tracesLoading = live && (displayed.loading || displayed.queryKey !== tracesKey);
    const tracingEnabled = page?.enabled ?? overview.data?.status.tracing.enabled ?? null;
    const budget = overview.data?.budget ?? null;
    const refreshAll = useCallback(() => {
        overview.refresh();
        setTracesNonce(value => value + 1);
    }, [overview.refresh]);
    const updateDraft = (field, value) => { setDraft(prev => ({ ...prev, [field]: value })); };
    const applyFilters = (event) => {
        event.preventDefault();
        const result = validateTraceDraft(draft);
        if (!result.ok) {
            setFormIssue({ ok: false, issue: result.issue, field: result.field });
            return;
        }
        setFormIssue(null);
        setDraft(filterToDraft(result.filter));
        setApplied(result.filter);
        setTraceExportNotice(null);
        setTraceExportError(null);
        setTracesNonce(value => value + 1);
    };
    const resetFilters = () => {
        setDraft(EMPTY_TRACE_DRAFT);
        setApplied(EMPTY_TRACE_FILTER);
        setFormIssue(null);
        setTraceExportNotice(null);
        setTraceExportError(null);
        setTracesNonce(value => value + 1);
    };
    const loadMore = () => {
        if (!live || page === null || page.nextCursor === null || !page.hasMore || moreBusyRef.current)
            return;
        const cursor = page.nextCursor;
        const requestKey = tracesKey;
        moreBusyRef.current = true;
        const token = moreTokenRef.current + 1;
        moreTokenRef.current = token;
        setFeed(prev => prev.queryKey === requestKey ? { ...prev, moreLoading: true, moreError: null } : prev);
        void (async () => {
            try {
                const next = await fetchObservabilityTraces({ sessionId, teamId, filter: appliedRef.current, cursor, fetchImpl });
                setFeed(prev => {
                    if (prev.queryKey !== requestKey)
                        return prev;
                    const base = prev.page;
                    const updatedPage = base === null
                        ? { generatedAtMs: next.generatedAtMs, enabled: next.enabled, hasMore: next.hasMore, nextCursor: next.nextCursor, diagnostics: next.diagnostics }
                        : { ...base, enabled: next.enabled, hasMore: next.hasMore, nextCursor: next.nextCursor, diagnostics: next.diagnostics };
                    return { ...prev, records: mergeTraceRecords(prev.records, next.records), page: updatedPage, moreLoading: false, moreError: null };
                });
            }
            catch (error) {
                const failure = asObservabilityError(error);
                setFeed(prev => prev.queryKey === requestKey ? { ...prev, moreLoading: false, moreError: failure } : prev);
            }
            finally {
                if (moreTokenRef.current === token)
                    moreBusyRef.current = false;
            }
        })();
    };
    const exportTraces = () => {
        if (!live || traceExporting)
            return;
        setTraceExporting(true);
        setTraceExportNotice(null);
        setTraceExportError(null);
        void (async () => {
            try {
                const bundle = await fetchTraceBundleExport({ sessionId, teamId, filter: applied, fetchImpl });
                if (!downloadTextFile(bundle.filename, bundle.text))
                    throw asObservabilityError({ code: 'download_unavailable' });
                setTraceExportNotice(bundle.eventCount === null ? t('obs.trace.exported', { filename: bundle.filename }) : t('obs.trace.exportedCount', { filename: bundle.filename, count: formatOperationsCount(bundle.eventCount) }));
            }
            catch (error) {
                setTraceExportError(asObservabilityError(error));
            }
            finally {
                setTraceExporting(false);
            }
        })();
    };
    const exportBudget = () => {
        if (!live || budgetExporting)
            return;
        setBudgetExporting(true);
        setBudgetExportNotice(null);
        setBudgetExportError(null);
        void (async () => {
            try {
                const report = await fetchBudgetReportExport({ sessionId, teamId, fetchImpl });
                if (!downloadTextFile(report.filename, report.text))
                    throw asObservabilityError({ code: 'download_unavailable' });
                setBudgetExportNotice(t('obs.budget.exported', { filename: report.filename }));
            }
            catch (error) {
                setBudgetExportError(asObservabilityError(error));
            }
            finally {
                setBudgetExporting(false);
            }
        })();
    };
    if (!live)
        return null;
    const overviewData = overview.data;
    const overviewError = overview.error;
    const overviewStale = overviewData !== null && overviewError !== null;
    const updatedTime = overviewData !== null ? formatOperationsTime(overviewData.generatedAtMs) : page !== null ? formatOperationsTime(page.generatedAtMs) : '';
    const filterIssueField = formIssue?.field ?? null;
    const dateTimeValue = (value) => { const parsed = parseTimeBound(value); return parsed === null || parsed === 'invalid' ? '' : toLocalDateTimeInput(parsed); };
    const hasFilters = hasActiveTraceFilters(applied);
    const staleTraces = displayed.error !== null && page !== null;
    const hardTraceError = displayed.error !== null && page === null;
    const diagnostics = page?.diagnostics ?? null;
    const diagnosticsWarn = diagnostics !== null && (diagnostics.corruptLines > 0 || diagnostics.oversizeLines > 0 || diagnostics.outOfOrderLines > 0);
    return (_jsxs("section", { className: css.obs, "aria-labelledby": headingId, "data-team-observability": true, "data-obs-scope": 'live', children: [_jsxs("header", { className: css.head, children: [_jsxs("div", { className: css.headText, children: [_jsx("p", { className: css.eyebrow, children: t('obs.eyebrow') }), _jsx("h3", { id: headingId, className: css.title, children: t('obs.title') }), _jsx("p", { className: css.subtitle, children: t('obs.subtitle') })] }), _jsxs("div", { className: css.headActions, children: [_jsx("span", { className: css.updated, role: 'status', "aria-live": 'polite', "data-obs-updated": overviewData !== null ? 'true' : 'false', children: overview.loading && overviewData === null ? t('obs.loading') : updatedTime !== '' ? t('obs.updatedAt', { time: updatedTime }) : t('obs.updatedUnknown') }), _jsx("button", { type: 'button', className: css.btn, onClick: refreshAll, disabled: overview.loading || tracesLoading, "aria-busy": overview.loading || tracesLoading, "data-obs-refresh": true, children: t('obs.refresh') })] })] }), overviewError !== null && overviewData === null && _jsx(ObservabilityErrorBox, { t: t, error: overviewError, onRetry: refreshAll }), overviewStale && _jsx(ObservabilityErrorBox, { t: t, error: overviewError, onRetry: refreshAll, stale: true }), overviewData === null && overviewError === null && _jsxs("p", { className: css.loading, role: 'status', children: [_jsx("span", { className: css.spinner, "aria-hidden": 'true' }), t('obs.loading')] }), overviewData !== null && (_jsxs(_Fragment, { children: [_jsx(StatusSection, { status: overviewData.status, stateRoot: overviewData.stateRoot, t: t }), _jsx(BudgetSection, { budget: overviewData.budget, projectId: overviewData.status.budgets.projectId, t: t, exporting: budgetExporting, onExport: exportBudget, exportNotice: budgetExportNotice, exportError: budgetExportError })] })), _jsxs("section", { className: css.section, "aria-labelledby": uid + '-trace-title', "data-obs-traces": true, children: [_jsxs("div", { className: css.sectionHead, children: [_jsxs("div", { children: [_jsx("h4", { id: uid + '-trace-title', className: css.sectionTitle, children: t('obs.trace.title') }), _jsx("p", { className: css.sectionSub, children: t('obs.trace.subtitle') })] }), _jsx("button", { type: 'button', className: css.btn, onClick: exportTraces, disabled: traceExporting || tracingEnabled !== true, "aria-busy": traceExporting, "data-obs-export": 'traces', children: traceExporting ? t('obs.trace.exporting') : t('obs.trace.export') })] }), traceExportNotice !== null && _jsx("p", { className: css.exportNotice, role: 'status', "data-obs-export-notice": 'traces', children: traceExportNotice }), traceExportError !== null && _jsxs("p", { className: css.exportError, role: 'alert', "data-obs-export-error": traceExportError.code, children: [t('obs.exportFailed'), " ", formatObservabilityError(t, traceExportError)] }), _jsxs("form", { className: css.traceForm, onSubmit: applyFilters, noValidate: true, "aria-label": t('obs.trace.filters'), children: [_jsxs("fieldset", { className: css.filterGroup, children: [_jsx("legend", { className: css.legend, children: t('obs.trace.filterKinds') }), _jsx("div", { className: css.checkRow, children: TRACE_KINDS.map(kind => (_jsxs("label", { className: css.check, children: [_jsx("input", { type: 'checkbox', className: css.checkInput, checked: draft.kinds.includes(kind), onChange: () => { setDraft(prev => ({ ...prev, kinds: toggleListValue(prev.kinds, kind) })); } }), _jsx("span", { children: t(traceKindKey(kind)) })] }, kind))) })] }), _jsxs("fieldset", { className: css.filterGroup, children: [_jsx("legend", { className: css.legend, children: t('obs.trace.filterStatuses') }), _jsx("div", { className: css.checkRow, children: TRACE_STATUSES.map(status => (_jsxs("label", { className: css.check, children: [_jsx("input", { type: 'checkbox', className: css.checkInput, checked: draft.statuses.includes(status), onChange: () => { setDraft(prev => ({ ...prev, statuses: toggleListValue(prev.statuses, status) })); } }), _jsx("span", { children: t(traceStatusKey(status)) })] }, status))) })] }), _jsx("div", { className: css.textGrid, children: TRACE_TEXT_FIELDS.map(field => {
                                    const label = filterFieldLabel(t, field);
                                    const invalid = formIssue !== null && formIssue.field === field;
                                    const listId = field === 'memberId' && memberOptions.length > 0 ? memberListId : field === 'taskId' && taskOptions.length > 0 ? taskListId : undefined;
                                    return (_jsxs("div", { className: css.field, children: [_jsx("label", { className: css.fieldLabel, htmlFor: uid + '-' + field, children: label }), _jsx("input", { id: uid + '-' + field, className: invalid ? css.inputInvalid : css.input, type: 'text', value: draft[field], maxLength: 512, autoComplete: 'off', spellCheck: false, list: listId, "aria-invalid": invalid, "aria-describedby": invalid ? errorId : undefined, onChange: event => { updateDraft(field, event.target.value); } })] }, field));
                                }) }), memberOptions.length > 0 && _jsx("datalist", { id: memberListId, children: memberOptions.map(option => _jsx("option", { value: option }, option)) }), taskOptions.length > 0 && _jsx("datalist", { id: taskListId, children: taskOptions.map(option => _jsx("option", { value: option }, option)) }), _jsxs("div", { className: css.timeGrid, children: [_jsxs("div", { className: css.field, children: [_jsx("label", { className: css.fieldLabel, htmlFor: uid + '-from', children: t('obs.trace.filterFrom') }), _jsx("input", { id: uid + '-from', className: filterIssueField === 'from' ? css.inputInvalid : css.input, type: 'datetime-local', value: draft.fromText === '' ? '' : dateTimeValue(draft.fromText) || draft.fromText, step: 60, "aria-invalid": filterIssueField === 'from', "aria-describedby": filterIssueField === 'from' ? errorId : undefined, onChange: event => { setDraft(prev => ({ ...prev, fromText: event.target.value })); } })] }), _jsxs("div", { className: css.field, children: [_jsx("label", { className: css.fieldLabel, htmlFor: uid + '-to', children: t('obs.trace.filterTo') }), _jsx("input", { id: uid + '-to', className: filterIssueField === 'to' ? css.inputInvalid : css.input, type: 'datetime-local', value: draft.toText === '' ? '' : dateTimeValue(draft.toText) || draft.toText, step: 60, "aria-invalid": filterIssueField === 'to', "aria-describedby": filterIssueField === 'to' ? errorId : undefined, onChange: event => { setDraft(prev => ({ ...prev, toText: event.target.value })); } })] })] }), _jsx("p", { className: css.hint, children: t('obs.trace.filterHint') }), formIssue !== null && _jsx("p", { id: errorId, className: css.formError, role: 'alert', "data-obs-filter-error": formIssue.issue, children: filterIssueText(t, formIssue) }), _jsxs("div", { className: css.formActions, children: [_jsx("button", { type: 'submit', className: css.btnPrimary, "data-obs-filter-apply": true, children: t('obs.trace.filterApply') }), _jsx("button", { type: 'button', className: css.btn, onClick: resetFilters, "data-obs-filter-reset": true, children: t('obs.trace.filterReset') }), hasFilters && _jsx("span", { className: css.filterActive, role: 'status', children: t('obs.trace.filterActive') })] })] }), _jsxs("div", { className: css.timelineHead, children: [_jsx("h5", { className: css.subHead, children: t('obs.trace.timeline') }), page !== null && _jsx("span", { className: css.countTag, "data-obs-trace-count": records.length, children: t('obs.trace.showing', { shown: formatOperationsCount(records.length) }) })] }), page !== null && !page.enabled && _jsx("p", { className: css.infoBox, "data-obs-trace-disabled": true, children: t('obs.trace.disabled') }), tracesLoading && page === null && overviewError === null && _jsxs("p", { className: css.loading, role: 'status', children: [_jsx("span", { className: css.spinner, "aria-hidden": 'true' }), t('obs.trace.loading')] }), hardTraceError && displayed.error !== null && _jsx(ObservabilityErrorBox, { t: t, error: displayed.error, onRetry: () => { setTracesNonce(value => value + 1); } }), staleTraces && displayed.error !== null && (_jsxs("div", { className: css.staleBox, role: 'status', "data-obs-trace-stale": true, "data-obs-error": displayed.error.code, children: [_jsx(IconWarningOutline16, {}), _jsxs("div", { className: css.errorBody, children: [_jsx("p", { className: css.errorTitle, children: t('obs.trace.stale') }), _jsx("p", { className: css.errorDetail, children: formatObservabilityError(t, displayed.error) })] }), _jsx("button", { type: 'button', className: css.btn, onClick: () => { setTracesNonce(value => value + 1); }, children: t('obs.retry') })] })), page !== null && page.enabled && records.length === 0 && !tracesLoading && _jsx("p", { className: css.emptyBox, "data-obs-trace-empty": true, children: hasFilters ? t('obs.trace.emptyFiltered') : t('obs.trace.empty') }), records.length > 0 && (_jsx("ol", { className: css.timeline, "aria-label": t('obs.trace.timeline'), children: records.map(record => _jsx(TraceRow, { record: record, t: t }, record.seq)) })), page !== null && page.hasMore && page.enabled && (_jsxs("div", { className: css.loadMoreRow, children: [_jsx("button", { type: 'button', className: css.btn, onClick: loadMore, disabled: displayed.moreLoading || moreBusyRef.current || tracesLoading, "aria-busy": displayed.moreLoading, "data-obs-load-more": true, children: displayed.moreLoading ? t('obs.trace.loadingMore') : t('obs.trace.loadMore') }), displayed.moreError !== null && _jsxs("p", { className: css.exportError, role: 'alert', "data-obs-more-error": displayed.moreError.code, children: [t('obs.trace.loadMoreFailed'), " ", formatObservabilityError(t, displayed.moreError)] })] })), diagnostics !== null && page?.enabled === true && (_jsx("p", { className: diagnosticsWarn ? css.warnText : css.hint, "data-obs-trace-diagnostics": true, "data-obs-diagnostics-warn": diagnosticsWarn ? 'true' : 'false', children: t('obs.trace.diagnostics', { segments: formatOperationsCount(diagnostics.segmentsScanned), lines: formatOperationsCount(diagnostics.linesScanned), corrupt: diagnostics.corruptLines, oversize: diagnostics.oversizeLines, outOfOrder: diagnostics.outOfOrderLines }) }))] })] }));
}
