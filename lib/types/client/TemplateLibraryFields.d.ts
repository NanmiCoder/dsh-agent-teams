import type { ReactElement } from 'react';
import type { AgentTeamsTranslate } from './locales.ts';
import type { StudioMember, StudioTask } from './template-library.ts';
interface InvalidPaths {
    has(path: string): boolean;
}
export interface MemberEditorProps {
    t: AgentTeamsTranslate;
    member: StudioMember;
    index: number;
    count: number;
    invalid: InvalidPaths;
    onChange: (patch: Partial<StudioMember>) => void;
    onMove: (delta: number) => void;
    onRemove: () => void;
}
export declare function MemberEditor({ t, member, index, count, invalid, onChange, onMove, onRemove }: MemberEditorProps): ReactElement;
export interface TaskEditorProps {
    t: AgentTeamsTranslate;
    task: StudioTask;
    index: number;
    count: number;
    members: readonly StudioMember[];
    invalid: InvalidPaths;
    onChange: (patch: Partial<StudioTask>) => void;
    onMove: (delta: number) => void;
    onRemove: () => void;
}
export declare function TaskEditor({ t, task, index, count, members, invalid, onChange, onMove, onRemove }: TaskEditorProps): ReactElement;
export {};
