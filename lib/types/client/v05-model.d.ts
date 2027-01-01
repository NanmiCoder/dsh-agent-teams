/**
 * Pure presentation helpers for v0.5.0: localized numbers, dates and enums,
 * safe raw-data bounds, downloadable files, and an escaped printable report.
 * No DOM is touched while rendering React; DOM helpers run only from events.
 */
import type { ReportViewDocument, TemplateEstimateV2 } from './v05-api.ts';
import type { V05Translate } from './v05-locales.ts';
import { v05ErrorText } from './v05-locales.ts';
export { v05ErrorText };
export type Loose = Record<string, any>;
export declare function rec(value: unknown): Loose;
export declare function list(value: unknown): any[];
export declare function text(value: unknown, fallback?: string): string;
export declare function num(value: unknown, fallback?: number): number;
export declare function flag(value: unknown): boolean;
export declare function intlLocale(locale: string | undefined): string;
export declare function formatNumber(value: number, locale: string | undefined, maximumFractionDigits?: number): string;
export declare function formatBytes(bytes: number, locale: string | undefined): string;
export declare function formatDateTime(ms: unknown, locale: string | undefined): string;
export declare function formatClock(ms: unknown, locale: string | undefined): string;
export declare function formatPercent(rate: number | null | undefined, locale: string | undefined, fractionDigits?: number): string;
export declare function formatUsd(value: number | null | undefined, locale: string | undefined): string;
export declare function formatDurationMs(ms: number | null | undefined, locale: string | undefined): string;
export declare function formatMinutesRange(low: number | null | undefined, high: number | null | undefined, locale: string | undefined): string;
export declare function formatMetricValue(value: number | null | undefined, unit: string, locale: string | undefined): string;
export declare function formatMetricDelta(value: number | null | undefined, unit: string, locale: string | undefined): string;
/** Localized label for a known backend enum; unknown values stay verbatim as data. */
export declare function enumText(prefix: string, value: unknown, locale: string | undefined): string;
export declare const runStatusText: (locale: string | undefined, value: unknown) => string;
export declare const memberStatusText: (locale: string | undefined, value: unknown) => string;
export declare const taskStatusText: (locale: string | undefined, value: unknown) => string;
export declare const verdictTextV05: (locale: string | undefined, value: unknown) => string;
export declare const taskKindText: (locale: string | undefined, value: unknown) => string;
export declare const severityText: (locale: string | undefined, value: unknown) => string;
export declare const priorityText: (locale: string | undefined, value: unknown) => string;
export declare const metricDirectionText: (locale: string | undefined, value: unknown) => string;
export declare const assessmentText: (locale: string | undefined, value: unknown) => string;
export declare const compareOutcomeText: (locale: string | undefined, value: unknown) => string;
export declare const replayKindLabel: (locale: string | undefined, kind: string) => string;
export declare const sharedStatusText: (locale: string | undefined, status: unknown) => string;
export declare const artifactKindText: (locale: string | undefined, kind: unknown) => string;
/** Pretty JSON bounded for a collapsed technical disclosure. The bound is explicit, never silent. */
export declare function boundedJson(value: unknown, maxChars?: number): {
    readonly text: string;
    readonly truncated: boolean;
};
export declare function safeFileSlug(value: string, fallback?: string): string;
/** Trigger a real browser download of generated text. Event-handler only (needs a DOM). */
export declare function downloadTextFile(fileName: string, content: string, contentType: string, doc?: Document): void;
/** Trigger a real browser download for a verified host Blob. Event-handler only. */
export declare function downloadBlobFile(blob: Blob, fileName: string, doc?: Document): void;
/** Open the browser print dialog for a self-contained, already escaped HTML document in a hidden frame. */
export declare function printHtmlDocument(html: string, doc?: Document): HTMLIFrameElement;
/**
 * Self-contained printable report from the host's structured view.
 * It contains no remote resources or scripts. "Save as PDF" happens in the browser print dialog;
 * the host's PDF descriptor is not a generated binary.
 */
export declare function buildReportPrintDocument(view: ReportViewDocument, locale: string | undefined, generatedAtMs?: number): string;
/** Meaningful client-side checks before asking the host to save variables. Server validation remains authoritative. */
export declare function variableOptions(value: string): string[];
export declare function estimateTimeText(estimate: TemplateEstimateV2 | undefined, locale: string | undefined): string;
export declare function costValueText(value: number | null | undefined, locale: string | undefined): string;
export type { V05Translate };
