import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/** Recorded run reports, observational comparison and advisory scorecards. Exports are real downloads; PDF is a browser print document only. */
import { useEffect, useId, useMemo, useState } from 'react';
import css from './V05Surfaces.module.css';
import { fetchReportComparison, fetchReportComparisonRender, fetchReportRender, fetchScorecards, fetchScorecardsRender, fetchReportView } from "./v05-api.js";
import { assessmentText, boundedJson, buildReportPrintDocument, compareOutcomeText, downloadTextFile, formatDateTime, formatDurationMs, formatMetricDelta, formatMetricValue, formatNumber, formatUsd, list, memberStatusText, metricDirectionText, num, printHtmlDocument, priorityText, rec, runStatusText, safeFileSlug, severityText, taskKindText, taskStatusText, text, v05ErrorText, verdictTextV05 } from "./v05-model.js";
import { v05HasMessage, v05Translator } from "./v05-locales.js";
function Kpi({ label, value, hint, name }) {
    return _jsxs("div", { className: css.kpiCard, "data-rep-kpi": name, children: [_jsx("span", { className: css.kpiLabel, children: label }), _jsx("strong", { className: css.kpiValue, children: value }), hint !== undefined && hint !== '' && _jsx("span", { className: css.kpiHint, children: hint })] });
}
function RunReportBody({ report, locale, teamName, digest, pdfNote, generatedAtMs }) {
    const tr = v05Translator(locale);
    const r = rec(report);
    const run = rec(r.run);
    const template = rec(run.template);
    const timeline = rec(r.timeline);
    const tasks = rec(r.tasks);
    const counts = rec(tasks.counts);
    const members = rec(r.members);
    const memberItems = list(members.items);
    const memberCounts = rec(members.counts);
    const usage = rec(r.usage);
    const est = rec(usage.estimated);
    const actual = rec(usage.actual);
    const actualTotal = rec(actual.total);
    const estCost = rec(est.cost);
    const actualCost = rec(actualTotal.cost);
    const estTokens = rec(est.tokens);
    const actualTokens = rec(actualTotal.tokens);
    const completed = num(counts.completed);
    const failed = num(counts.failed);
    const cancelled = num(counts.cancelled);
    const open = counts.open !== undefined ? num(counts.open) : ['pending', 'claimed', 'inProgress', 'blocked', 'ready'].reduce((sum, key) => sum + num(counts[key]), 0);
    const totalTasks = counts.total !== undefined ? num(counts.total) : list(tasks.items).length > 0 ? list(tasks.items).length : open + completed + failed + cancelled;
    const risks = list(rec(r.openRisks).items);
    const next = list(rec(r.nextSteps).items);
    const limitations = list(r.limitations).filter((x) => typeof x === 'string');
    const caveats = list(usage.caveats);
    const memberTotal = memberCounts.total !== undefined ? num(memberCounts.total) : memberCounts.count !== undefined ? num(memberCounts.count) : memberItems.length;
    const duration = formatDurationMs(typeof timeline.durationMs === 'number' ? timeline.durationMs : null, locale);
    const generated = formatDateTime(typeof timeline.generatedAtMs === 'number' ? timeline.generatedAtMs : generatedAtMs, locale);
    const costEstimate = estCost.usdValue !== null && estCost.usdValue !== undefined && estCost.complete === true ? formatUsd(num(estCost.usdValue), locale) : tr('rep.usage.noCost');
    const costActual = actualCost.usdValue !== null && actualCost.usdValue !== undefined && actualCost.complete === true && actualCost.ratesConfigured === true ? formatUsd(num(actualCost.usdValue), locale) : tr('rep.usage.noCost');
    const taskItems = list(tasks.items);
    const usageRows = [
        { scope: tr('rep.usage.scope.estimated'), breakdown: est },
        { scope: tr('rep.usage.scope.actualTotal'), breakdown: actualTotal },
        { scope: tr('rep.usage.scope.host'), breakdown: rec(actual.host) },
        { scope: tr('rep.usage.scope.provider'), breakdown: rec(actual.provider) },
        { scope: tr('rep.usage.scope.unverified'), breakdown: rec(actual.unverified) },
    ].filter(row => Object.keys(row.breakdown).length > 0);
    return _jsxs("div", { className: css.reportBody, "data-rep-report": "run", children: [_jsxs("section", { className: css.reportHero, children: [_jsxs("div", { children: [_jsx("span", { className: css.eyebrow, children: tr('rep.mode.run') }), _jsx("h4", { className: css.reportTitle, children: text(run.name, teamName ?? tr('rep.title')) }), text(run.objective) !== '' && _jsx("p", { className: css.subtitle, children: text(run.objective) })] }), _jsxs("div", { className: css.inlineActions, children: [_jsx("span", { className: css.pill, "data-tone": r.status === 'halted' ? 'warn' : 'info', "data-rep-run-status": true, children: runStatusText(locale, r.status) }), text(run.branch) !== '' && _jsx("span", { className: css.tag, children: text(run.branch) })] })] }), _jsxs("div", { className: css.kpiGrid, children: [_jsx(Kpi, { name: "completed", label: tr('rep.kpi.completed'), value: formatNumber(completed, locale) }), _jsx(Kpi, { name: "failed", label: tr('rep.kpi.failed'), value: formatNumber(failed, locale) }), _jsx(Kpi, { name: "open", label: tr('rep.kpi.open'), value: formatNumber(open, locale) }), _jsx(Kpi, { name: "members", label: tr('rep.kpi.members'), value: formatNumber(memberTotal, locale) }), _jsx(Kpi, { name: "risks", label: tr('rep.kpi.risks'), value: formatNumber(risks.length, locale) }), _jsx(Kpi, { name: "estimated-tokens", label: tr('rep.kpi.tokensEst'), value: est.totalTokens === undefined ? '—' : formatNumber(num(est.totalTokens), locale) }), _jsx(Kpi, { name: "actual-tokens", label: tr('rep.kpi.tokensActual'), value: actualTotal.totalTokens === undefined ? '—' : formatNumber(num(actualTotal.totalTokens), locale) })] }), _jsxs("div", { className: css.reportGrid, children: [_jsxs("section", { className: css.reportCard, children: [_jsx("h5", { children: tr('rep.run.summary') }), _jsxs("dl", { className: css.viewerFacts, children: [_jsxs("div", { children: [_jsx("dt", { children: tr('rep.run.name') }), _jsx("dd", { children: text(run.name, teamName ?? '—') })] }), _jsxs("div", { children: [_jsx("dt", { children: tr('rep.run.id') }), _jsx("dd", { children: text(run.id, '—') })] }), _jsxs("div", { children: [_jsx("dt", { children: tr('rep.run.branch') }), _jsx("dd", { children: text(run.branch, '—') })] }), _jsxs("div", { children: [_jsx("dt", { children: tr('rep.run.template') }), _jsxs("dd", { children: [text(template.name, '—'), template.version !== undefined && template.version !== null && _jsxs("span", { children: [" \u00B7 v", text(template.version)] })] })] }), _jsxs("div", { children: [_jsx("dt", { children: tr('rep.run.generatedAt') }), _jsx("dd", { children: generated })] }), _jsxs("div", { children: [_jsx("dt", { children: tr('rep.run.duration') }), _jsx("dd", { children: duration })] })] }), digest?.value !== undefined && _jsxs("div", { className: css.digestLine, children: [_jsx("span", { children: tr('rep.digest') }), _jsxs("code", { title: digest.value, children: [digest.value.slice(0, 20), "\u2026"] })] }), _jsx("button", { type: "button", className: css.inlineLink, onClick: () => { void navigator.clipboard?.writeText(digest?.value ?? ''); }, hidden: digest?.value === undefined, children: tr('copy') })] }), _jsxs("section", { className: css.reportCard, children: [_jsx("h5", { children: tr('rep.run.members') }), memberItems.length === 0 ? _jsx("p", { className: css.hint, children: "\u2014" }) : _jsx("div", { className: css.tableScroll, children: _jsxs("table", { className: css.reportTable, children: [_jsx("thead", { children: _jsxs("tr", { children: [_jsx("th", { children: tr('rep.col.name') }), _jsx("th", { children: tr('rep.col.role') }), _jsx("th", { children: tr('rep.col.model') }), _jsx("th", { children: tr('rep.col.status') }), _jsx("th", { children: tr('rep.col.flags') })] }) }), _jsx("tbody", { children: memberItems.map((item, index) => { const m = rec(item); return _jsxs("tr", { "data-rep-member": text(m.name), children: [_jsx("td", { children: text(m.name, '—') }), _jsx("td", { children: text(m.role, '—') }), _jsx("td", { children: [text(m.provider), text(m.model)].filter(Boolean).join(' / ') || '—' }), _jsx("td", { children: memberStatusText(locale, m.status) }), _jsxs("td", { children: [m.fallbackActive === true && _jsx("span", { className: css.pill, "data-tone": "warn", children: tr('rep.flag.fallback') }), " ", m.hasRecordedError === true && _jsx("span", { className: css.pill, "data-tone": "danger", children: tr('rep.flag.error') })] })] }, index); }) })] }) })] })] }), _jsxs("section", { className: css.reportCard, children: [_jsxs("h5", { children: [tr('rep.run.tasks'), " ", _jsxs("span", { className: css.mutedCount, children: ["\u00B7 ", formatNumber(totalTasks, locale)] })] }), _jsx("div", { className: css.tableScroll, children: _jsxs("table", { className: css.reportTable, "data-rep-tasks": true, children: [_jsx("thead", { children: _jsxs("tr", { children: [_jsx("th", { children: tr('rep.col.id') }), _jsx("th", { children: tr('rep.col.subject') }), _jsx("th", { children: tr('rep.col.kind') }), _jsx("th", { children: tr('rep.col.assignee') }), _jsx("th", { children: tr('rep.col.status') }), _jsx("th", { children: tr('rep.col.attempt') }), _jsx("th", { children: tr('rep.col.verdict') })] }) }), _jsx("tbody", { children: taskItems.length === 0 ? _jsx("tr", { children: _jsx("td", { colSpan: 7, children: "\u2014" }) }) : taskItems.map((item, index) => { const task = rec(item); return _jsxs("tr", { children: [_jsx("td", { children: _jsx("code", { children: text(task.id, '—') }) }), _jsx("td", { children: text(task.subject, '—') }), _jsx("td", { children: taskKindText(locale, task.kind) }), _jsx("td", { children: text(task.assignee, '—') }), _jsx("td", { children: taskStatusText(locale, task.status) }), _jsx("td", { children: task.attempts !== undefined ? String(task.attempts) : task.attempt !== undefined ? String(task.attempt) : '—' }), _jsx("td", { children: verdictTextV05(locale, task.verdict) })] }, index); }) })] }) })] }), _jsxs("section", { className: css.reportCard, children: [_jsx("h5", { children: tr('rep.run.usage') }), text(usage.costNotice) !== '' && _jsx("p", { className: css.notice, children: text(usage.costNotice) }), _jsx("p", { className: css.hint, children: tr('rep.usage.notice') }), _jsx("div", { className: css.tableScroll, children: _jsxs("table", { className: css.reportTable, "data-rep-usage": true, children: [_jsx("thead", { children: _jsxs("tr", { children: [_jsx("th", { children: tr('rep.usage.scope') }), _jsx("th", { children: tr('rep.usage.requests') }), _jsx("th", { children: tr('rep.usage.input') }), _jsx("th", { children: tr('rep.usage.output') }), _jsx("th", { children: tr('rep.usage.cacheRead') }), _jsx("th", { children: tr('rep.usage.cacheWrite') }), _jsx("th", { children: tr('rep.usage.totalTokens') }), _jsx("th", { children: tr('rep.usage.priced') }), _jsx("th", { children: tr('rep.usage.unpriced') }), _jsx("th", { children: tr('rep.usage.costUsd') })] }) }), _jsx("tbody", { children: usageRows.map((row, index) => { const b = row.breakdown; const tokens = rec(b.tokens); const cost = rec(b.cost); return _jsxs("tr", { children: [_jsx("td", { children: row.scope }), _jsx("td", { children: formatNumber(num(b.requestCount), locale) }), _jsx("td", { children: formatNumber(num(tokens.input), locale) }), _jsx("td", { children: formatNumber(num(tokens.output), locale) }), _jsx("td", { children: formatNumber(num(tokens.cacheRead), locale) }), _jsx("td", { children: formatNumber(num(tokens.cacheWrite), locale) }), _jsx("td", { children: formatNumber(num(b.totalTokens), locale) }), _jsx("td", { children: formatNumber(num(b.pricedTokens), locale) }), _jsx("td", { children: formatNumber(num(b.unpricedTokens), locale) }), _jsxs("td", { children: [cost.usdValue !== null && cost.usdValue !== undefined && cost.complete === true ? formatUsd(num(cost.usdValue), locale) : '—', index === 2 && actualCost.usdValue !== null && actualCost.usdValue !== undefined && actualCost.complete === true && actualCost.ratesConfigured === true && _jsxs("span", { className: css.kpiHint, children: [" ", tr('rep.usage.actualTotal'), ": ", costActual] })] })] }, index); }) })] }) }), list(usage.caveats).length > 0 && _jsx("ul", { className: css.caveatList, children: list(usage.caveats).map((item, index) => _jsx("li", { children: text(rec(item).message) }, index)) })] }), _jsxs("div", { className: css.reportGrid, children: [_jsxs("section", { className: css.reportCard, children: [_jsx("h5", { children: tr('rep.run.risks') }), risks.length === 0 ? _jsx("p", { className: css.hint, children: tr('rep.run.risksNone') }) : _jsx("ul", { className: css.reportList, children: risks.map((item, index) => { const risk = rec(item); return _jsxs("li", { children: [_jsx("span", { className: css.pill, "data-tone": risk.severity === 'high' ? 'danger' : risk.severity === 'medium' ? 'warn' : 'info', children: severityText(locale, risk.severity) }), " ", _jsx("span", { children: text(risk.message, text(risk.code)) })] }, index); }) })] }), _jsxs("section", { className: css.reportCard, children: [_jsx("h5", { children: tr('rep.run.next') }), next.length === 0 ? _jsx("p", { className: css.hint, children: tr('rep.run.nextNone') }) : _jsx("ul", { className: css.reportList, children: next.map((item, index) => { const step = rec(item); return _jsxs("li", { children: [_jsx("span", { className: css.pill, "data-tone": "info", children: priorityText(locale, step.priority) }), " ", _jsxs("span", { children: [_jsx("code", { children: text(step.action, '—') }), " \u2014 ", text(step.message)] })] }, index); }) })] })] }), limitations.length > 0 && _jsxs("section", { className: css.reportCard, children: [_jsx("h5", { children: tr('rep.limitations') }), _jsx("ul", { className: css.caveatList, children: limitations.map((item, index) => _jsx("li", { children: item }, index)) })] }), _jsx("p", { className: css.pdfNote, "data-rep-pdf-note": true, children: pdfNote !== undefined && pdfNote !== '' ? pdfNote : tr('rep.actions.pdfHint') }), _jsxs("details", { className: css.rawDetails, "data-rep-raw": true, children: [_jsx("summary", { children: tr('rp.showDetails') }), _jsx("pre", { className: css.previewText, children: boundedJson(report, 12000).text })] })] });
}
function CompareBody({ report, locale }) {
    const tr = v05Translator(locale);
    const r = report;
    const comparability = rec(r.taskComparability);
    const metrics = Array.isArray(report.metrics) ? report.metrics : [];
    const caveats = Array.isArray(report.caveats) ? report.caveats : [];
    const metricLabel = (metric) => { const key = 'cmp.metric.' + metric.key; return v05HasMessage(key) ? tr(key) : metric.label; };
    return _jsxs("div", { className: css.reportBody, "data-rep-report": "compare", children: [_jsxs("section", { className: css.reportHero, children: [_jsxs("div", { children: [_jsx("span", { className: css.eyebrow, children: tr('cmp.run') }), _jsxs("h4", { className: css.reportTitle, children: [tr('cmp.outcome'), ": ", compareOutcomeText(locale, report.outcome)] }), _jsx("p", { className: css.subtitle, children: report.notice })] }), _jsx("span", { className: css.pill, "data-tone": report.outcome === 'regressed' ? 'danger' : report.outcome === 'improved' ? 'success' : 'warn', "data-rep-outcome": report.outcome, children: compareOutcomeText(locale, report.outcome) })] }), _jsxs("section", { className: css.reportCard, children: [_jsx("h5", { children: tr('cmp.taskComparability') }), _jsx("p", { children: comparability.comparable === true ? tr('cmp.comparable', { matched: num(comparability.matched) }) : tr('cmp.incomparable', { reason: text(comparability.reason, '—') }) }), list(comparability.onlyBaseline).length > 0 && _jsxs("p", { children: [_jsxs("span", { className: css.label, children: [tr('cmp.onlyBaseline'), ":"] }), " ", list(comparability.onlyBaseline).map(value => text(value)).join(', ')] }), list(comparability.onlyCandidate).length > 0 && _jsxs("p", { children: [_jsxs("span", { className: css.label, children: [tr('cmp.onlyCandidate'), ":"] }), " ", list(comparability.onlyCandidate).map(value => text(value)).join(', ')] }), _jsx("h6", { children: tr('cmp.statusChanges') }), list(comparability.statusChanges).length === 0 ? _jsx("p", { className: css.hint, children: tr('cmp.noStatusChanges') }) : _jsx("div", { className: css.tableScroll, children: _jsxs("table", { className: css.reportTable, children: [_jsx("thead", { children: _jsxs("tr", { children: [_jsx("th", { children: tr('rep.col.id') }), _jsx("th", { children: tr('rep.col.subject') }), _jsx("th", { children: tr('cmp.before') }), _jsx("th", { children: tr('cmp.after') })] }) }), _jsx("tbody", { children: list(comparability.statusChanges).map((item, index) => { const c = rec(item); return _jsxs("tr", { children: [_jsx("td", { children: _jsx("code", { children: text(c.taskId) }) }), _jsx("td", { children: text(c.subject) }), _jsx("td", { children: taskStatusText(locale, c.before) }), _jsxs("td", { children: [taskStatusText(locale, c.after), " ", _jsx("span", { className: css.pill, "data-tone": c.assessment === 'improved' ? 'success' : c.assessment === 'regressed' ? 'danger' : 'info', children: assessmentText(locale, c.assessment) })] })] }, index); }) })] }) })] }), _jsxs("section", { className: css.reportCard, children: [_jsx("h5", { children: tr('cmp.metric') }), _jsx("div", { className: css.tableScroll, children: _jsxs("table", { className: css.reportTable, "data-rep-metrics": true, children: [_jsx("thead", { children: _jsxs("tr", { children: [_jsx("th", { children: tr('cmp.metric') }), _jsx("th", { children: tr('cmp.baseline') }), _jsx("th", { children: tr('cmp.candidate') }), _jsx("th", { children: tr('cmp.delta') }), _jsx("th", { children: tr('cmp.direction') }), _jsx("th", { children: tr('cmp.assessment') })] }) }), _jsx("tbody", { children: metrics.map((metric, index) => _jsxs("tr", { "data-metric": metric.key, children: [_jsx("td", { children: metricLabel(metric) }), _jsx("td", { children: formatMetricValue(metric.baseline, metric.unit, locale) }), _jsx("td", { children: formatMetricValue(metric.candidate, metric.unit, locale) }), _jsx("td", { children: formatMetricDelta(metric.delta, metric.unit, locale) }), _jsx("td", { children: metricDirectionText(locale, metric.direction) }), _jsx("td", { children: _jsx("span", { className: css.pill, "data-tone": metric.assessment === 'improved' ? 'success' : metric.assessment === 'regressed' ? 'danger' : 'info', children: assessmentText(locale, metric.assessment) }) })] }, index)) })] }) })] }), caveats.length > 0 && _jsxs("section", { className: css.reportCard, children: [_jsx("h5", { children: tr('cmp.caveats') }), _jsx("ul", { className: css.caveatList, children: caveats.map((item, index) => _jsx("li", { children: item }, index)) })] }), _jsxs("details", { className: css.rawDetails, "data-rep-raw": true, children: [_jsx("summary", { children: tr('rp.showDetails') }), _jsx("pre", { className: css.previewText, children: boundedJson(report, 14000).text })] })] });
}
function ScorecardsBody({ report, locale }) {
    const tr = v05Translator(locale);
    const cohorts = rec(report.cohorts);
    const recommendations = Array.isArray(report.recommendations) ? report.recommendations : [];
    const limitations = Array.isArray(report.limitations) ? report.limitations : [];
    const groups = ['role', 'model', 'template'];
    const thresholds = rec(report.thresholds);
    return _jsxs("div", { className: css.reportBody, "data-rep-report": "scorecards", children: [_jsxs("section", { className: css.reportHero, children: [_jsxs("div", { children: [_jsx("span", { className: css.eyebrow, children: tr('sc.title') }), _jsx("h4", { className: css.reportTitle, children: tr('sc.runCount', { runs: report.runCount, tasks: report.terminalTaskCount, min: report.minSamples }) }), _jsx("p", { className: css.subtitle, children: report.notice })] }), _jsx("span", { className: css.pill, "data-tone": "warn", children: tr('sc.advisoryBadge') })] }), _jsxs("p", { className: css.hint, children: [tr('sc.thresholds', { low: Math.round(num(thresholds.lowCompletionRate) * (num(thresholds.lowCompletionRate) <= 1 ? 100 : 1)), high: Math.round(num(thresholds.highRetryRate) * (num(thresholds.highRetryRate) <= 1 ? 100 : 1)) }), " ", tr('sc.thresholdNote')] }), groups.map(group => { const rows = list(cohorts[group]); return _jsxs("section", { className: css.reportCard, "data-scorecard-group": group, children: [_jsx("h5", { children: tr('sc.cohort.' + group) }), rows.length === 0 ? _jsx("p", { className: css.hint, children: tr('sc.col.noData') }) : _jsx("div", { className: css.tableScroll, children: _jsxs("table", { className: css.reportTable, children: [_jsx("thead", { children: _jsxs("tr", { children: [_jsx("th", { children: tr('sc.col.target') }), _jsx("th", { children: tr('sc.col.samples') }), _jsx("th", { children: tr('sc.col.completed') }), _jsx("th", { children: tr('sc.col.failed') }), _jsx("th", { children: tr('sc.col.completionRate') }), _jsx("th", { children: tr('sc.col.retryRate') }), _jsx("th", { children: tr('sc.col.meanDuration') }), _jsx("th", { children: tr('sc.col.sufficient') })] }) }), _jsx("tbody", { children: rows.map((item, index) => { const c = rec(item); return _jsxs("tr", { children: [_jsx("td", { children: text(c.target, '—') }), _jsx("td", { children: formatNumber(num(c.samples), locale) }), _jsx("td", { children: formatNumber(num(c.completed), locale) }), _jsx("td", { children: formatNumber(num(c.failed), locale) }), _jsx("td", { children: formatMetricValue(typeof c.completionRate === 'number' ? c.completionRate : null, 'percent', locale) }), _jsx("td", { children: formatMetricValue(typeof c.retryRate === 'number' ? c.retryRate : null, 'percent', locale) }), _jsx("td", { children: formatDurationMs(typeof c.meanTaskDurationMs === 'number' ? c.meanTaskDurationMs : null, locale) }), _jsx("td", { children: c.sufficientSamples === true ? tr('sc.sufficient') : _jsx("span", { className: css.pill, "data-tone": "warn", children: tr('sc.insufficient') }) })] }, index); }) })] }) })] }, group); }), _jsxs("section", { className: css.reportCard, children: [_jsx("h5", { children: tr('sc.recommendations') }), recommendations.length === 0 ? _jsx("p", { className: css.hint, children: tr('sc.recommendations.none') }) : _jsx("div", { className: css.items, children: recommendations.map((item, index) => _jsxs("article", { className: css.item, children: [_jsxs("div", { className: css.itemHead, children: [_jsx("strong", { children: text(item.id) }), _jsxs("span", { className: css.pill, "data-tone": "info", children: [text(item.scope), " \u00B7 ", text(item.target)] })] }), _jsxs("p", { children: [_jsxs("span", { className: css.label, children: [tr('sc.reason'), ":"] }), " ", item.reason] }), _jsxs("p", { children: [_jsxs("span", { className: css.label, children: [tr('sc.suggested'), ":"] }), " ", item.suggestedAction] }), _jsxs("p", { className: css.hint, children: [tr('sc.advisoryBadge'), " \u00B7 ", formatNumber(num(item.samples), locale)] })] }, index)) })] }), limitations.length > 0 && _jsxs("section", { className: css.reportCard, children: [_jsx("h5", { children: tr('rep.limitations') }), _jsx("ul", { className: css.caveatList, children: limitations.map((item, index) => _jsx("li", { children: item }, index)) })] }), _jsxs("details", { className: css.rawDetails, "data-rep-raw": true, children: [_jsx("summary", { children: tr('rp.showDetails') }), _jsx("pre", { className: css.previewText, children: boundedJson(report, 14000).text })] })] });
}
export function ReportsPanel({ workspaceSessionId, teamId, teamName, lifecycleState, teams, locale }) {
    void lifecycleState;
    const tr = v05Translator(locale);
    const baseId = useId();
    const options = useMemo(() => { const result = []; const seen = new Set(); for (const item of teams ?? []) {
        if (typeof item.teamId === 'string' && item.teamId !== '' && !seen.has(item.teamId)) {
            seen.add(item.teamId);
            result.push(item);
        }
    } if (!seen.has(teamId))
        result.unshift({ teamId, name: teamName ?? teamId }); return result; }, [teams, teamId, teamName]);
    const [mode, setMode] = useState('run');
    const [baselineId, setBaselineId] = useState(() => options.find(option => option.teamId !== teamId)?.teamId ?? '');
    const [candidateId, setCandidateId] = useState(teamId);
    const [minSamplesText, setMinSamplesText] = useState('5');
    useEffect(() => { setCandidateId(teamId); setBaselineId(previous => previous !== '' && previous !== teamId && options.some(option => option.teamId === previous) ? previous : options.find(option => option.teamId !== teamId)?.teamId ?? ''); }, [teamId, options]);
    const parsedMin = Number(minSamplesText);
    const minSamples = Number.isInteger(parsedMin) && parsedMin >= 1 && parsedMin <= 100 ? parsedMin : 5;
    const [nonce, setNonce] = useState(0);
    const [loaded, setLoaded] = useState(undefined);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(undefined);
    const [busy, setBusy] = useState(undefined);
    const [notice, setNotice] = useState(undefined);
    const [validation, setValidation] = useState(undefined);
    const baselineName = options.find(option => option.teamId === baselineId)?.name ?? baselineId;
    const candidateName = options.find(option => option.teamId === candidateId)?.name ?? candidateId;
    useEffect(() => {
        const controller = new AbortController();
        setLoading(true);
        setError(undefined);
        setValidation(undefined);
        if (mode === 'run') {
            fetchReportRender(workspaceSessionId, teamId, 'json', { signal: controller.signal }).then(envelope => { if (!controller.signal.aborted) {
                setLoaded({ mode: 'run', envelope });
                setLoading(false);
            } }).catch((reason) => { if (!controller.signal.aborted) {
                setError(v05ErrorText(reason, locale));
                setLoading(false);
            } });
        }
        else if (mode === 'compare') {
            if (baselineId === '' || candidateId === '' || baselineId === candidateId) {
                setValidation(baselineId === '' || candidateId === '' ? tr('cmp.needTwo') : tr('cmp.same'));
                setLoaded(undefined);
                setLoading(false);
                return () => controller.abort();
            }
            fetchReportComparison(workspaceSessionId, baselineId, candidateId, { baselineLabel: baselineName, candidateLabel: candidateName, signal: controller.signal }).then(envelope => { if (!controller.signal.aborted) {
                setLoaded({ mode: 'compare', envelope: envelope });
                setLoading(false);
            } }).catch((reason) => { if (!controller.signal.aborted) {
                setError(v05ErrorText(reason, locale));
                setLoading(false);
            } });
        }
        else {
            fetchScorecards(workspaceSessionId, { minSamples, signal: controller.signal }).then(envelope => { if (!controller.signal.aborted) {
                setLoaded({ mode: 'scorecards', envelope: envelope });
                setLoading(false);
            } }).catch((reason) => { if (!controller.signal.aborted) {
                setError(v05ErrorText(reason, locale));
                setLoading(false);
            } });
        }
        return () => controller.abort();
    }, [workspaceSessionId, teamId, mode, baselineId, candidateId, baselineName, candidateName, minSamples, nonce, locale]);
    function switchMode(next) { setMode(next); setLoaded(undefined); setError(undefined); setNotice(undefined); setValidation(undefined); }
    async function exportReport(format) {
        if (busy !== undefined || validation !== undefined)
            return;
        setBusy(format);
        setNotice(undefined);
        setError(undefined);
        try {
            let envelope;
            if (mode === 'run')
                envelope = await fetchReportRender(workspaceSessionId, teamId, 'export');
            else if (mode === 'compare')
                envelope = await fetchReportComparisonRender(workspaceSessionId, baselineId, candidateId, 'export', { baselineLabel: baselineName, candidateLabel: candidateName });
            else
                envelope = await fetchScorecardsRender(workspaceSessionId, 'export', { minSamples });
            let content;
            let contentType;
            if (format === 'json') {
                content = envelope.exports?.json ?? (envelope.report !== undefined ? JSON.stringify(envelope.report, null, 2) : undefined);
                contentType = 'application/json;charset=utf-8';
            }
            else {
                content = envelope.exports?.markdown ?? envelope.markdown;
                contentType = 'text/markdown;charset=utf-8';
            }
            if (typeof content !== 'string' || content === '')
                throw Object.assign(new Error('empty export'), { code: 'invalid' });
            const extension = format === 'json' ? 'json' : 'md';
            const fileName = safeFileSlug(mode === 'run' ? candidateName : mode, 'agent-teams') + '-report.' + extension;
            downloadTextFile(fileName, content, contentType);
            setNotice({ tone: 'info', text: tr('rep.actions.exported', { name: fileName }) });
        }
        catch (reason) {
            setNotice({ tone: 'error', text: v05ErrorText(reason, locale) });
        }
        finally {
            setBusy(undefined);
        }
    }
    async function printReport() {
        if (busy !== undefined)
            return;
        setBusy('pdf');
        setNotice(undefined);
        setError(undefined);
        setPrinting(true);
        try {
            let envelope;
            if (mode === 'run')
                envelope = await fetchReportView(workspaceSessionId, teamId);
            else if (mode === 'compare')
                envelope = await fetchReportComparisonRender(workspaceSessionId, baselineId, candidateId, 'view', { baselineLabel: baselineName, candidateLabel: candidateName });
            else
                envelope = await fetchScorecardsRender(workspaceSessionId, 'view', { minSamples });
            const view = envelope.view;
            if (view === undefined)
                throw Object.assign(new Error('missing view'), { code: 'invalid' });
            const html = buildReportPrintDocument(view, locale, envelope.generatedAtMs);
            printHtmlDocument(html);
            setNotice({ tone: 'info', text: tr('rep.actions.pdfHint') });
        }
        catch (reason) {
            setNotice({ tone: 'error', text: v05ErrorText(reason, locale) });
        }
        finally {
            setBusy(undefined);
            setPrinting(false);
        }
    }
    const [printing, setPrinting] = useState(false);
    const current = loaded !== undefined && loaded.mode === mode ? loaded : undefined;
    const missingCompare = options.length < 2;
    return _jsxs("section", { className: css.surface, "data-panel": "reports", "aria-label": tr('rep.title'), children: [_jsxs("header", { className: css.surfaceHead, children: [_jsxs("div", { children: [_jsx("h3", { className: css.surfaceTitle, children: tr('rep.title') }), _jsx("p", { className: css.subtitle, children: tr('rep.subtitle') })] }), _jsx("div", { className: css.headActions, children: _jsx("button", { type: "button", className: css.button, disabled: loading || busy !== undefined, onClick: () => setNonce(value => value + 1), "data-rep-refresh": true, children: tr('rep.actions.refresh') }) })] }), _jsxs("div", { className: css.reportToolbar, children: [_jsx("div", { className: css.segmented, role: "group", "aria-label": tr('rep.title'), children: [['run', 'rep.mode.run'], ['compare', 'rep.mode.compare'], ['scorecards', 'rep.mode.scorecards']].map(([value, key]) => _jsx("button", { type: "button", className: css.segment, "aria-pressed": mode === value, "data-active": mode === value, onClick: () => switchMode(value), "data-rep-mode-button": value, children: tr(key) }, value)) }), _jsxs("div", { className: css.inlineActions, children: [_jsx("button", { type: "button", className: css.button, disabled: busy !== undefined || current === undefined || validation !== undefined, "aria-busy": busy === 'json', onClick: () => { void exportReport('json'); }, "data-rep-export": "json", children: busy === 'json' ? tr('loading') : tr('rep.actions.json') }), _jsx("button", { type: "button", className: css.button, disabled: busy !== undefined || current === undefined || validation !== undefined, "aria-busy": busy === 'markdown', onClick: () => { void exportReport('markdown'); }, "data-rep-export": "markdown", children: busy === 'markdown' ? tr('loading') : tr('rep.actions.markdown') }), _jsx("button", { type: "button", className: css.button, disabled: busy !== undefined || current === undefined || validation !== undefined, "aria-busy": busy === 'pdf' || printing, onClick: () => { void printReport(); }, "data-rep-export": "pdf", children: printing ? tr('rep.actions.printing') : tr('rep.actions.pdf') })] })] }), _jsx("p", { className: css.hint, children: tr('rep.actions.pdfHint') }), notice !== undefined && _jsx("p", { className: notice.tone === 'error' ? css.errorAlert : css.success, role: notice.tone === 'error' ? 'alert' : 'status', "data-rep-notice": true, children: notice.text }), mode === 'compare' && _jsxs("div", { className: css.comparePickers, "data-rep-compare-controls": true, children: [_jsxs("label", { className: css.field, children: [_jsx("span", { className: css.label, children: tr('cmp.baseline') }), _jsx("select", { className: css.select, value: baselineId, onChange: event => setBaselineId(event.target.value), "data-rep-baseline": true, disabled: missingCompare, children: options.map(option => _jsx("option", { value: option.teamId, children: option.name }, option.teamId)) })] }), _jsxs("label", { className: css.field, children: [_jsx("span", { className: css.label, children: tr('cmp.candidate') }), _jsx("select", { className: css.select, value: candidateId, onChange: event => setCandidateId(event.target.value), "data-rep-candidate": true, disabled: missingCompare, children: options.map(option => _jsx("option", { value: option.teamId, children: option.name }, option.teamId)) })] })] }), mode === 'scorecards' && _jsxs("div", { className: css.scorecardControls, children: [_jsxs("label", { className: css.field, children: [_jsx("span", { className: css.label, children: tr('sc.minSamples') }), _jsx("input", { className: css.input, type: "number", inputMode: "numeric", min: 1, max: 100, step: 1, value: minSamplesText, onChange: event => setMinSamplesText(event.target.value), "data-rep-min-samples": true })] }), _jsx("span", { className: css.hint, children: tr('sc.refresh') })] }), validation !== undefined ? _jsx("div", { className: css.empty, role: "status", "data-rep-validation": true, children: validation }) : loading && current === undefined ? _jsx("p", { className: css.loading, role: "status", "aria-busy": "true", children: tr('rep.loading') }) : error !== undefined && current === undefined ? _jsxs("div", { className: css.empty, role: "alert", "data-rep-error": true, children: [_jsx("strong", { children: tr('rep.failed', { error }) }), _jsx("button", { type: "button", className: css.button, onClick: () => setNonce(value => value + 1), children: tr('retry') })] }) : current !== undefined && _jsxs(_Fragment, { children: [error !== undefined && _jsx("p", { className: css.errorAlert, role: "alert", children: error }), current.mode === 'run' && _jsx(RunReportBody, { report: current.envelope.report, locale: locale, teamName: candidateName, digest: current.envelope.digest, pdfNote: current.envelope.pdf?.note, generatedAtMs: current.envelope.generatedAtMs }), current.mode === 'compare' && (current.envelope.report !== undefined ? _jsx(CompareBody, { report: current.envelope.report, locale: locale }) : _jsx("div", { className: css.empty, "data-rep-error": true, children: _jsx("strong", { children: tr('rep.failed', { error: tr('err.invalid') }) }) })), current.mode === 'scorecards' && (current.envelope.report !== undefined ? _jsx(ScorecardsBody, { report: current.envelope.report, locale: locale }) : _jsx("div", { className: css.empty, "data-rep-error": true, children: _jsx("strong", { children: tr('rep.failed', { error: tr('err.invalid') }) }) }))] }), _jsx("p", { className: css.srOnly, "aria-live": "polite", children: printing ? tr('rep.actions.printing') : '' })] });
}
