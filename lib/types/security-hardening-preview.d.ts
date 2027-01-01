export declare const MAX_PREVIEW_CHARS = 1800;
export declare const MAX_PREVIEW_LINES = 36;
export declare const MAX_PREVIEW_LINE_LENGTH = 160;
export type ApprovalPreviewKind = 'file_change' | 'command' | 'generic';
export type PreviewRiskLevel = 'low' | 'medium' | 'high';
export interface ApprovalPreview {
    readonly kind: ApprovalPreviewKind;
    readonly riskLevel: PreviewRiskLevel;
    readonly riskSignals: readonly string[];
    readonly summary: string;
    readonly preview: readonly string[];
    /** Sanitized network origins/hosts the call is likely to contact (scheme + host + port only; never path, query or credentials). */
    readonly networkTargets: readonly string[];
    readonly truncated: boolean;
    readonly redactions: number;
}
export interface ApprovalPreviewInput {
    readonly toolName: string;
    readonly arguments?: unknown;
    readonly workspaceRoot?: string;
}
export interface ApprovalPreviewOptions {
    readonly maxLines?: number;
    readonly maxChars?: number;
    readonly maxLineLength?: number;
}
/** Build a bounded, redacted, plain-text approval preview from a parsed tool call. Pure inspection: reads at most one bounded existing file for overwrite context. */
export declare function buildApprovalPreview(input: ApprovalPreviewInput, options?: ApprovalPreviewOptions): ApprovalPreview;
/** Render a preview as the plain-text suffix of an approval reason. The output is bounded and contains no markup. */
export declare function formatApprovalPreview(preview: ApprovalPreview): string;
