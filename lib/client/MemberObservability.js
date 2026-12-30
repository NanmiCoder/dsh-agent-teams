import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { memberRouteLabel } from "./activity-model.js";
import { memberLatestError, memberLiveStatus, memberRuntimeTiming, redactSensitiveText, } from "./member-observability.js";
import { formatDurationMs } from "./team-running.js";
import css from './MemberInspector.module.css';
export function MemberObservabilityLine({ team, member, historic = false, t, }) {
    const live = memberLiveStatus(team, member, historic);
    const timing = memberRuntimeTiming(member);
    const error = memberLatestError(team, member);
    const route = memberRouteLabel(member);
    const effort = member.reasoningEffort?.trim() ?? '';
    const routeLabel = route === '' ? '' : effort === '' ? route : `${route} · ${effort}`;
    const shortError = error === undefined ? '' : redactSensitiveText(error.message, 72);
    return (_jsxs("span", { className: css.observation, "data-member-observability": member.name, children: [_jsxs("span", { className: css.obsItem, "data-obs-live": true, "data-live-kind": live.kind, "data-tone": live.tone, title: t(live.labelKey), children: [_jsx("i", { className: css.liveDot, "data-tone": live.tone, "aria-hidden": true }), _jsx("span", { className: css.obsLabel, children: t('member.obs.live') }), _jsx("span", { className: css.obsValue, children: t(live.labelKey) })] }), routeLabel !== '' && (_jsxs("span", { className: css.obsItem, "data-obs-route": route, title: routeLabel, children: [_jsx("span", { className: css.obsLabel, children: t('member.obs.model') }), _jsx("span", { className: css.obsValue, children: routeLabel })] })), timing !== undefined && (_jsxs("span", { className: css.obsItem, "data-obs-runtime": timing.totalMs, title: t('member.obs.runtimeTitle', {
                    llm: formatDurationMs(timing.llmMs),
                    tool: formatDurationMs(timing.toolMs),
                }), children: [_jsx("span", { className: css.obsLabel, children: t('member.obs.runtime') }), _jsx("span", { className: css.obsValue, children: formatDurationMs(timing.totalMs) })] })), error !== undefined && (_jsxs("span", { className: css.obsItem, "data-obs-error": true, "data-error-source": error.source, "data-tone": "error", title: t('member.obs.errorTitle', { message: error.message }), children: [_jsx("span", { className: css.obsLabel, children: t('member.obs.error') }), _jsx("span", { className: css.obsValue, children: shortError })] }))] }));
}
