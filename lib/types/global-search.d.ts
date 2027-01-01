import { type LifecycleState } from './team-lifecycle.ts';
export type GlobalSearchType = 'team' | 'task' | 'message' | 'error';
export declare const GLOBAL_SEARCH_TYPES: readonly GlobalSearchType[];
export declare const GLOBAL_SEARCH_LIMITS: Readonly<{
    maxQueryChars: 200;
    maxLimit: 50;
    defaultLimit: 20;
    maxOffset: 10000;
    maxTeams: 500;
    maxTasksPerTeam: 1000;
    maxMembersPerTeam: 500;
    maxInboxFilesPerTeam: 256;
    maxMessagesPerTeam: 2000;
    maxMessageBytesPerTeam: number;
    maxFieldChars: 65536;
    maxMatches: 500;
    maxSnippetChars: 240;
    maxTitleChars: 160;
}>;
export declare class GlobalSearchError extends Error {
    readonly code: 'invalid_request';
    readonly status: 400;
    constructor(message: string);
}
export interface GlobalSearchOptions {
    types?: readonly GlobalSearchType[];
    teamId?: string;
    limit?: number;
    offset?: number;
    /** When set, only teams whose durable captainSessionId equals this session are searched. */
    ownerSessionId?: string;
}
export interface GlobalSearchItem {
    type: GlobalSearchType;
    teamId: string;
    teamName: string;
    lifecycleState: LifecycleState;
    id: string;
    title: string;
    snippet: string;
    score: number;
    matchedIn: string[];
    at?: number;
    taskId?: string;
    from?: string;
    to?: string;
}
export interface GlobalSearchResult {
    ok: true;
    query: {
        q: string;
        types: GlobalSearchType[];
        teamId?: string;
        limit: number;
        offset: number;
        ownerScoped: boolean;
        literalCaseInsensitive: true;
    };
    totalMatched: number;
    count: number;
    hasMore: boolean;
    truncated: boolean;
    items: GlobalSearchItem[];
    diagnostics: {
        teamsScanned: number;
        teamsTruncated: boolean;
        tasksScanned: number;
        tasksTruncated: boolean;
        messagesScanned: number;
        messagesTruncated: boolean;
        errorsScanned: number;
        malformedRecords: number;
        fieldsTruncated: number;
        warnings: string[];
    };
}
/** List recorded team ids across live, archived and trashed state (bounded, read-only). */
export declare function listRecordedTeamIds(stateRoot: string): Promise<{
    teamIds: string[];
    truncated: boolean;
    warnings: string[];
}>;
/** Search durable records in one workspace state root. Never writes to disk. */
export declare function globalSearch(stateRoot: string, rawQuery: string, options?: GlobalSearchOptions): Promise<GlobalSearchResult>;
