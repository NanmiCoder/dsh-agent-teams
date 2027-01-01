import type { Agent } from '@deepseek-ai/dsh-agent';
import type { AgentTeamsRuntime } from './tools.ts';
import { type WebRouteHost } from './web-routes.ts';
/** Prefix shared by every template route. */
export declare const TEMPLATE_ROUTES_PREFIX = "/plugins/dsh-agent-teams/templates";
export interface TemplateRouteDeps {
    /** Resolve a live captain agent for a session id; undefined when that session is not attached. */
    getCaptain(sessionId: string): Agent | undefined;
    /** Store options shared with the model-facing template tools. */
    store: {
        path?: string;
        maxMembers: number;
    };
}
/**
 * Register the authenticated template library API on an already-authenticated route host.
 * Every route requires browser authentication (`auth: 'required'` is the default).
 *
 *   GET    /plugins/dsh-agent-teams/templates                     list templates (built-ins first)
 *   POST   /plugins/dsh-agent-teams/templates                     create a custom template from a definition
 *   POST   /plugins/dsh-agent-teams/templates/snapshot            save a led team's exact definition as a template
 *   GET    /plugins/dsh-agent-teams/templates/:id                 read one template
 *   PUT    /plugins/dsh-agent-teams/templates/:id                 replace a custom template (version + 1)
 *   DELETE /plugins/dsh-agent-teams/templates/:id                 delete a custom template
 *   POST   /plugins/dsh-agent-teams/templates/:id/duplicate       copy any template into a new custom template
 *   POST   /plugins/dsh-agent-teams/templates/:id/instantiate     stage a team draft (approval is always required; optional variables)
 *   POST   /plugins/dsh-agent-teams/templates/:id/preview         render template variables (read-only)
 *   POST   /plugins/dsh-agent-teams/templates/:id/dry-run         estimate tasks/tokens/time/cost (read-only, estimates only)
 *   GET    /plugins/dsh-agent-teams/templates/:id/revisions       immutable revision history
 *   GET    /plugins/dsh-agent-teams/templates/:id/revisions/:v    one revision
 *   GET    /plugins/dsh-agent-teams/templates/:id/diff?from=&to=  structural revision diff
 *   POST   /plugins/dsh-agent-teams/templates/:id/rollback       append a rollback revision (version + 1)
 *   GET    /plugins/dsh-agent-teams/templates/:id/export          portable redacted package (head only)
 *   POST   /plugins/dsh-agent-teams/templates/import              import package with collision policy
 */
export declare function registerTemplateRoutes(webServer: WebRouteHost, runtime: Pick<AgentTeamsRuntime, 'stageTeamFromTemplate' | 'snapshotTeamTemplate'>, deps: TemplateRouteDeps, logger?: {
    warn(message: string): void;
}): () => void;
