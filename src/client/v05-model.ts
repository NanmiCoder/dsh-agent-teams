/**
 * Pure presentation helpers for v0.5.0: localized numbers, dates and enums,
 * safe raw-data bounds, downloadable files, and an escaped printable report.
 * No DOM is touched while rendering React; DOM helpers run only from events.
 */
import type { ReportViewDocument, TemplateEstimateV2 } from './v05-api.ts'
import type { V05Locale, V05Translate } from './v05-locales.ts'
import { v05HasMessage, v05Message, v05ErrorText } from './v05-locales.ts'
export { v05ErrorText }

export type Loose = Record<string, any>
export function rec(value: unknown): Loose { return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Loose : {} }
export function list(value: unknown): any[] { return Array.isArray(value) ? value : [] }
export function text(value: unknown, fallback = ''): string { return typeof value === 'string' ? value : typeof value === 'number' && Number.isFinite(value) ? String(value) : fallback }
export function num(value: unknown, fallback = 0): number { return typeof value === 'number' && Number.isFinite(value) ? value : fallback }
export function flag(value: unknown): boolean { return value === true }
const TAGS: Record<V05Locale, string> = { vi: 'vi-VN', en: 'en-US', zh: 'zh-CN' }
export function intlLocale(locale: string | undefined): string { return TAGS[(locale === 'en' || locale === 'zh' ? locale : 'vi') as V05Locale] }
export function formatNumber(value: number, locale: string | undefined, maximumFractionDigits = 0): string {
  if (!Number.isFinite(value)) return '—'
  return new Intl.NumberFormat(intlLocale(locale), { maximumFractionDigits }).format(value)
}
export function formatBytes(bytes: number, locale: string | undefined): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return formatNumber(bytes, locale) + ' B'
  const units = ['KB', 'MB', 'GB', 'TB']; let value = bytes / 1024; let index = 0
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index += 1 }
  return formatNumber(value, locale, value >= 100 ? 0 : 1) + ' ' + units[index]
}
export function formatDateTime(ms: unknown, locale: string | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—'
  const date = new Date(ms); if (Number.isNaN(date.getTime())) return '—'
  try { return new Intl.DateTimeFormat(intlLocale(locale), { dateStyle: 'medium', timeStyle: 'short' }).format(date) } catch { return date.toISOString() }
}
export function formatClock(ms: unknown, locale: string | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—'
  const date = new Date(ms); if (Number.isNaN(date.getTime())) return '—'
  try { return new Intl.DateTimeFormat(intlLocale(locale), { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(date) } catch { return date.toISOString() }
}
export function formatPercent(rate: number | null | undefined, locale: string | undefined, fractionDigits = 1): string {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return '—'
  return formatNumber(rate * 100, locale, fractionDigits) + '%'
}
export function formatUsd(value: number | null | undefined, locale: string | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  try { return new Intl.NumberFormat(intlLocale(locale), { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 6 }).format(value) } catch { return '$' + value.toFixed(2) }
}
export function formatDurationMs(ms: number | null | undefined, locale: string | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—'
  const unit = (vi: string, en: string, zh: string): string => locale === 'en' ? en : locale === 'zh' ? zh : vi
  if (ms < 1000) return formatNumber(ms, locale) + ' ms'
  const seconds = ms / 1000
  if (seconds < 60) return formatNumber(seconds, locale, 1) + ' ' + unit('giây', 's', '秒')
  const minutes = seconds / 60
  if (minutes < 60) return formatNumber(minutes, locale, 1) + ' ' + unit('phút', 'min', '分钟')
  const hours = minutes / 60
  if (hours < 24) return formatNumber(hours, locale, 1) + ' ' + unit('giờ', 'h', '小时')
  return formatNumber(hours / 24, locale, 1) + ' ' + unit('ngày', 'd', '天')
}
export function formatMinutesRange(low: number | null | undefined, high: number | null | undefined, locale: string | undefined): string {
  if (typeof low !== 'number' || typeof high !== 'number' || !Number.isFinite(low) || !Number.isFinite(high)) return '—'
  const play = (m: number): string => formatDurationMs(m * 60000, locale)
  return low === high ? play(low) : play(low) + ' – ' + play(high)
}
export function formatMetricValue(value: number | null | undefined, unit: string, locale: string | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  if (unit === 'ms') return formatDurationMs(value, locale)
  if (unit === 'usd') return formatUsd(value, locale)
  if (unit === 'percent') return formatPercent(value, locale)
  return formatNumber(value, locale, unit === 'count' ? 0 : 2)
}
export function formatMetricDelta(value: number | null | undefined, unit: string, locale: string | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  const sign = value > 0 ? '+' : value < 0 ? '−' : ''
  const absolute = Math.abs(value)
  if (unit === 'usd') return value === 0 ? formatUsd(0, locale) : sign + formatUsd(absolute, locale)
  if (unit === 'ms') return value === 0 ? formatDurationMs(0, locale) : sign + formatDurationMs(absolute, locale)
  if (unit === 'percent') return sign + formatPercent(absolute, locale)
  return sign + formatNumber(absolute, locale, unit === 'count' ? 0 : 2)
}
/** Localized label for a known backend enum; unknown values stay verbatim as data. */
export function enumText(prefix: string, value: unknown, locale: string | undefined): string {
  const raw = text(value)
  if (raw === '') return '—'
  const key = prefix + raw
  return v05HasMessage(key) ? v05Message(locale, key) : raw
}
export const runStatusText = (locale: string | undefined, value: unknown): string => enumText('status.', value, locale)
export const memberStatusText = (locale: string | undefined, value: unknown): string => enumText('status.', value, locale)
export const taskStatusText = (locale: string | undefined, value: unknown): string => enumText('status.', value, locale)
export const verdictTextV05 = (locale: string | undefined, value: unknown): string => value === null || value === undefined || value === '' ? '—' : enumText('rep.verdict.', value, locale)
export const taskKindText = (locale: string | undefined, value: unknown): string => value === null || value === undefined || value === '' ? '—' : enumText('rep.kind.', value, locale)
export const severityText = (locale: string | undefined, value: unknown): string => enumText('rep.severity.', value, locale)
export const priorityText = (locale: string | undefined, value: unknown): string => enumText('rep.priority.', value, locale)
export const metricDirectionText = (locale: string | undefined, value: unknown): string => enumText('cmp.dir.', value, locale)
export const assessmentText = (locale: string | undefined, value: unknown): string => enumText('cmp.assess.', value, locale)
export const compareOutcomeText = (locale: string | undefined, value: unknown): string => enumText('cmp.outcome.', value, locale)
export const replayKindLabel = (locale: string | undefined, kind: string): string => enumText('rp.kind.', kind, locale)
export const sharedStatusText = (locale: string | undefined, status: unknown): string => enumText('ws.status.', status, locale)
export const artifactKindText = (locale: string | undefined, kind: unknown): string => enumText('art.kind.', kind, locale)

/** Pretty JSON bounded for a collapsed technical disclosure. The bound is explicit, never silent. */
export function boundedJson(value: unknown, maxChars = 16000): { readonly text: string; readonly truncated: boolean } {
  let serialized: string
  try { serialized = JSON.stringify(value, null, 2) ?? 'null' } catch { serialized = String(value) }
  if (serialized.length <= maxChars) return { text: serialized, truncated: false }
  return { text: serialized.slice(0, maxChars) + '\n…', truncated: true }
}
export function safeFileSlug(value: string, fallback = 'agent-teams'): string {
  // Keep letters and digits from every script (NFC) so localized team names stay readable; separators and path characters are still collapsed or stripped.
  const cleaned = value.normalize('NFC').replace(/[^\p{L}\p{N}\p{M}._-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 80)
  return cleaned === '' ? fallback : cleaned
}
/** Trigger a real browser download of generated text. Event-handler only (needs a DOM). */
export function downloadTextFile(fileName: string, content: string, contentType: string, doc: Document = document): void {
  const blob = new Blob([content], { type: contentType })
  const url = URL.createObjectURL(blob)
  const anchor = doc.createElement('a')
  anchor.href = url; anchor.download = fileName; anchor.rel = 'noopener'; anchor.style.display = 'none'
  doc.body.appendChild(anchor); anchor.click(); anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
}
/** Trigger a real browser download for a verified host Blob. Event-handler only. */
export function downloadBlobFile(blob: Blob, fileName: string, doc: Document = document): void {
  const url = URL.createObjectURL(blob)
  const anchor = doc.createElement('a')
  anchor.href = url; anchor.download = fileName; anchor.rel = 'noopener'; anchor.style.display = 'none'
  doc.body.appendChild(anchor); anchor.click(); anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
}
/** Open the browser print dialog for a self-contained, already escaped HTML document in a hidden frame. */
export function printHtmlDocument(html: string, doc: Document = document): HTMLIFrameElement {
  const frame = doc.createElement('iframe')
  frame.setAttribute('data-report-print-frame', 'true'); frame.setAttribute('aria-hidden', 'true'); frame.title = 'AgentTeams report print document'
  frame.style.position = 'fixed'; frame.style.right = '0'; frame.style.bottom = '0'; frame.style.width = '1px'; frame.style.height = '1px'; frame.style.border = '0'; frame.style.opacity = '0'
  frame.srcdoc = html
  frame.addEventListener('load', () => {
    try { const win = frame.contentWindow; if (win !== null) { win.focus(); win.print() } } catch { /* browser may refuse print from a frame; the document remains inspectable */ }
  }, { once: true })
  doc.body.appendChild(frame)
  return frame
}

function escapeHtml(value: unknown): string {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}
/**
 * Self-contained printable report from the host's structured view.
 * It contains no remote resources or scripts. "Save as PDF" happens in the browser print dialog;
 * the host's PDF descriptor is not a generated binary.
 */
export function buildReportPrintDocument(view: ReportViewDocument, locale: string | undefined, generatedAtMs?: number): string {
  const r = rec(view); const lc = locale === 'en' ? 'en' : locale === 'zh' ? 'zh' : 'vi'
  const tr = (key: string, params?: Record<string, string | number>): string => v05Message(locale, key, params)
  const sections = list(r.sections).map((raw: unknown): string => {
    const s = rec(raw); const parts: string[] = []
    for (const p of list(s.paragraphs)) parts.push('<p>' + escapeHtml(text(p)) + '</p>')
    if (list(s.bullets).length > 0) parts.push('<ul>' + list(s.bullets).map((b: unknown) => '<li>' + escapeHtml(text(b)) + '</li>').join('') + '</ul>')
    const table = rec(s.table)
    if (Array.isArray(table.columns) && table.columns.length > 0) {
      const head = table.columns.map((c: unknown) => '<th>' + escapeHtml(text(rec(c).label, text(rec(c).key))) + '</th>').join('')
      const rows = list(table.rows).map((row: unknown) => '<tr>' + list(row).map((cell: unknown) => '<td>' + (cell === null || cell === undefined || cell === '' ? '—' : escapeHtml(cell)) + '</td>').join('') + '</tr>').join('')
      parts.push('<table><thead><tr>' + head + '</tr></thead><tbody>' + rows + '</tbody></table>')
    }
    if (parts.length === 0) return ''
    return '<section><h2>' + escapeHtml(text(s.heading)) + '</h2>' + parts.join('') + '</section>'
  }).join('')
  const metadata = list(r.metadata).length === 0 ? '' : '<dl class="meta">' + list(r.metadata).map((m: unknown) => { const e = rec(m); return '<div><dt>' + escapeHtml(text(e.label, text(e.key))) + '</dt><dd>' + escapeHtml(text(e.value)) + '</dd></div>' }).join('') + '</dl>'
  const generated = formatDateTime(generatedAtMs ?? r.generatedAtMs, locale)
  return '<!doctype html><html lang="' + lc + '"><head><meta charset="utf-8"><meta name="generator" content="AgentTeams client print document"><title>' + escapeHtml(tr('print.title') + ' · ' + text(r.title)) + '</title><style>' +
    '*{box-sizing:border-box}html{-webkit-print-color-adjust:exact;print-color-adjust:exact}body{font-family:"Segoe UI",system-ui,-apple-system,"Noto Sans",Arial,sans-serif;color:#162033;background:#fff;margin:0;font-size:10.5pt;line-height:1.48}' +
    'main{max-width:190mm;margin:0 auto;padding:8mm 0 12mm}header{border-bottom:2.5pt solid #2454b8;padding-bottom:10pt;margin-bottom:12pt}.brand{font-size:8pt;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:#2454b8;margin-bottom:4pt}h1{font-size:22pt;line-height:1.18;margin:0 0 4pt}h2{font-size:13pt;margin:16pt 0 6pt;padding-bottom:3pt;border-bottom:.75pt solid #c8d2e2;break-after:avoid}p{margin:4pt 0 7pt;overflow-wrap:anywhere}.sub{font-size:11pt;color:#445068;margin:0 0 5pt}.generated{font-size:8.5pt;color:#566078}.notice{border-left:3pt solid #2454b8;background:#eef3fc;padding:7pt 9pt;margin:9pt 0;font-size:9pt}.meta{display:grid;grid-template-columns:1fr 1fr;gap:3pt 14pt;margin:9pt 0 4pt}.meta div{break-inside:avoid}.meta dt{font-size:7.5pt;text-transform:uppercase;letter-spacing:.05em;color:#566078;font-weight:700}.meta dd{margin:0;overflow-wrap:anywhere;font-size:9.5pt}ul{margin:4pt 0 8pt;padding-left:16pt}li{margin:2pt 0;overflow-wrap:anywhere}' +
    'table{border-collapse:collapse;width:100%;margin:7pt 0 10pt;font-size:8.5pt;line-height:1.38}th,td{border:.6pt solid #c8d2e2;padding:4pt 5pt;text-align:left;vertical-align:top;overflow-wrap:anywhere}th{background:#edf1f8;font-weight:700;color:#26344d}tbody tr:nth-child(even) td{background:#f8fafd}tr{break-inside:avoid}section{break-inside:auto}footer{margin-top:16pt;padding-top:7pt;border-top:.75pt solid #c8d2e2;font-size:8pt;color:#566078}footer p{margin:2pt 0}' +
    '@page{size:A4;margin:13mm 11mm}@media print{main{max-width:none;padding:0}}' +
    '</style></head><body><main data-print-locale="' + lc + '"><header><div class="brand">AgentTeams · ' + escapeHtml(tr('print.title')) + '</div><h1>' + escapeHtml(text(r.title)) + '</h1>' + (text(r.subtitle) === '' ? '' : '<p class="sub">' + escapeHtml(text(r.subtitle)) + '</p>') + '<div class="generated">' + escapeHtml(tr('print.printedFrom', { time: generated })) + '</div></header>' +
    (text(r.notice) === '' ? '' : '<div class="notice">' + escapeHtml(text(r.notice)) + '</div>') + metadata + (sections === '' ? '' : '<div class="report-body">' + sections + '</div>') +
    '<footer><p>' + escapeHtml(tr('print.pdfNote')) + '</p><p>' + escapeHtml(text(r.title)) + ' · ' + escapeHtml(generated) + '</p></footer></main></body></html>'
}

/** Meaningful client-side checks before asking the host to save variables. Server validation remains authoritative. */
export function variableOptions(value: string): string[] {
  return Array.from(new Set(value.split(/[\n,]+/).map(item => item.trim()).filter(item => item !== '')))
}
export function estimateTimeText(estimate: TemplateEstimateV2 | undefined, locale: string | undefined): string {
  if (estimate === undefined) return '—'
  return formatMinutesRange(estimate.time?.lowMinutes, estimate.time?.highMinutes, locale)
}
export function costValueText(value: number | null | undefined, locale: string | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? formatUsd(value, locale) : '—'
}
export type { V05Translate }
