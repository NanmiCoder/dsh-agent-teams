/**
 * Filterable, deduplicated team communication feed with progressive reveal
 * and hover-to-highlight DAG dependency linkage.
 * @module dsh-agent-teams/client/communication-feed
 */

import { useState } from 'react'
import type { ActivityFeedMessage } from './activity-monitor.ts'
import { LEAD_ART, memberArtUrl } from './artwork.ts'
import type { AgentTeamsTranslate } from './locales.ts'
import { collapseFeedMessages, type FeedMessageCategory } from './team-running.ts'
import theme from './ThemeTokens.module.css'
import css from './MemberInspector.module.css'

const PAGE_SIZE = 40

type FeedFilter = 'all' | FeedMessageCategory

const FILTERS: readonly { readonly id: FeedFilter; readonly key: 'feed.filter.all' | 'feed.filter.assignments' | 'feed.filter.direct' | 'feed.filter.reports' | 'feed.filter.system' }[] = [
  { id: 'all', key: 'feed.filter.all' },
  { id: 'assignments', key: 'feed.filter.assignments' },
  { id: 'direct', key: 'feed.filter.direct' },
  { id: 'reports', key: 'feed.filter.reports' },
  { id: 'system', key: 'feed.filter.system' },
]

export function CommunicationFeed({
  messages,
  onFocusTask,
  t,
}: {
  readonly messages: readonly ActivityFeedMessage[]
  readonly onFocusTask?: (taskId: string | null) => void
  readonly t: AgentTeamsTranslate
}) {
  const [filter, setFilter] = useState<FeedFilter>('all')
  const [limit, setLimit] = useState(PAGE_SIZE)

  const collapsed = collapseFeedMessages(messages, filter)
  const reversed = collapsed.slice().reverse()
  const visible = reversed.slice(0, limit)
  const remaining = Math.max(0, reversed.length - visible.length)

  return (
    <section className={`${css.feed} ${theme.porcelainScope}`} data-communication-feed aria-label={t('feed.title')}>
      <header className={css.feedHead}>
        <h4 className={css.feedTitle}>{t('feed.title')} ({collapsed.length})</h4>
        <div className={css.filterRow} role="group" aria-label={t('feed.title')}>
          {FILTERS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              className={css.filterBtn}
              aria-pressed={filter === entry.id}
              onClick={() => { setFilter(entry.id); setLimit(PAGE_SIZE) }}
            >
              {t(entry.key)}
            </button>
          ))}
        </div>
      </header>

      {visible.length === 0 ? (
        <p className={css.statusNote}>{t('feed.empty')}</p>
      ) : (
        <div className={css.msgList}>
          {visible.map((entry) => {
            const linkedTask = entry.message.sourceTaskId ?? entry.message.taskId
            const senderArt = entry.message.from === 'captain'
              ? LEAD_ART
              : memberArtUrl(entry.message.from, '')
            return (
              <div
                key={entry.message.id}
                className={css.feedRow}
                data-category={entry.category}
                onMouseEnter={() => { if (linkedTask) onFocusTask?.(linkedTask) }}
                onMouseLeave={() => { if (linkedTask) onFocusTask?.(null) }}
              >
                <span className={css.feedAvatar} aria-hidden>
                  {senderArt !== null
                    ? <img src={senderArt} width="24" height="24" alt="" />
                    : <span>{entry.message.from.slice(0, 1).toUpperCase()}</span>}
                </span>
                <div className={css.feedContent}>
                  <div className={css.msgMeta}>
                    <span>
                      <strong>{entry.message.from}</strong> → <strong>{entry.message.to}</strong>
                      {linkedTask ? ` · #${linkedTask}` : ''}
                      {entry.repeats > 1 ? ` ${t('feed.repeats', { count: entry.repeats })}` : ''}
                    </span>
                    <span>{new Date(entry.message.ts).toLocaleTimeString()}</span>
                  </div>
                  <div className={css.msgBody}>{entry.message.content}</div>
                </div>
              </div>
            )
          })}
          {remaining > 0 && (
            <button
              type="button"
              className={css.btn}
              onClick={() => { setLimit((prev) => prev + PAGE_SIZE) }}
            >
              {t('feed.showMore', { remaining })}
            </button>
          )}
        </div>
      )}
    </section>
  )
}
