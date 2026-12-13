import { jsxs as _jsxs, jsx as _jsx } from "react/jsx-runtime";
/**
 * Filterable, deduplicated team communication feed with progressive reveal
 * and hover-to-highlight DAG dependency linkage.
 * @module dsh-agent-teams/client/communication-feed
 */
import { useState } from 'react';
import { LEAD_ART, memberArtUrl } from "./artwork.js";
import { collapseFeedMessages } from "./team-running.js";
import theme from './ThemeTokens.module.css';
import css from './MemberInspector.module.css';
const PAGE_SIZE = 40;
const FILTERS = [
    { id: 'all', key: 'feed.filter.all' },
    { id: 'assignments', key: 'feed.filter.assignments' },
    { id: 'direct', key: 'feed.filter.direct' },
    { id: 'reports', key: 'feed.filter.reports' },
    { id: 'system', key: 'feed.filter.system' },
];
export function CommunicationFeed({ messages, onFocusTask, t, }) {
    const [filter, setFilter] = useState('all');
    const [limit, setLimit] = useState(PAGE_SIZE);
    const collapsed = collapseFeedMessages(messages, filter);
    const reversed = collapsed.slice().reverse();
    const visible = reversed.slice(0, limit);
    const remaining = Math.max(0, reversed.length - visible.length);
    return (_jsxs("section", { className: `${css.feed} ${theme.porcelainScope}`, "data-communication-feed": true, "aria-label": t('feed.title'), children: [_jsxs("header", { className: css.feedHead, children: [_jsxs("h4", { className: css.feedTitle, children: [t('feed.title'), " (", collapsed.length, ")"] }), _jsx("div", { className: css.filterRow, role: "group", "aria-label": t('feed.title'), children: FILTERS.map((entry) => (_jsx("button", { type: "button", className: css.filterBtn, "aria-pressed": filter === entry.id, onClick: () => { setFilter(entry.id); setLimit(PAGE_SIZE); }, children: t(entry.key) }, entry.id))) })] }), visible.length === 0 ? (_jsx("p", { className: css.statusNote, children: t('feed.empty') })) : (_jsxs("div", { className: css.msgList, children: [visible.map((entry) => {
                        const linkedTask = entry.message.sourceTaskId ?? entry.message.taskId;
                        const senderArt = entry.message.from === 'captain'
                            ? LEAD_ART
                            : memberArtUrl(entry.message.from, '');
                        return (_jsxs("div", { className: css.feedRow, "data-category": entry.category, onMouseEnter: () => { if (linkedTask)
                                onFocusTask?.(linkedTask); }, onMouseLeave: () => { if (linkedTask)
                                onFocusTask?.(null); }, children: [_jsx("span", { className: css.feedAvatar, "aria-hidden": true, children: senderArt !== null
                                        ? _jsx("img", { src: senderArt, width: "24", height: "24", alt: "" })
                                        : _jsx("span", { children: entry.message.from.slice(0, 1).toUpperCase() }) }), _jsxs("div", { className: css.feedContent, children: [_jsxs("div", { className: css.msgMeta, children: [_jsxs("span", { children: [_jsx("strong", { children: entry.message.from }), " \u2192 ", _jsx("strong", { children: entry.message.to }), linkedTask ? ` · #${linkedTask}` : '', entry.repeats > 1 ? ` ${t('feed.repeats', { count: entry.repeats })}` : ''] }), _jsx("span", { children: new Date(entry.message.ts).toLocaleTimeString() })] }), _jsx("div", { className: css.msgBody, children: entry.message.content })] })] }, entry.message.id));
                    }), remaining > 0 && (_jsx("button", { type: "button", className: css.btn, onClick: () => { setLimit((prev) => prev + PAGE_SIZE); }, children: t('feed.showMore', { remaining }) }))] }))] }));
}
