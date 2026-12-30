/** Built-in AgentTeams starter templates and pure draft helpers. */
/** Upper bound for roles edited inside the picker; the inserted text stays editable. */
export const MAX_TEMPLATE_AGENTS = 8;
/** Slash command recognised by the backend gesture boundary. */
export const AGENT_TEAMS_COMMAND_PREFIX = '/agent-teams ';
function agent(id, name) {
    return {
        roleKey: `template.${id}.role.${name}`,
        taskKey: `template.${id}.task.${name}`,
    };
}
export const TEAM_TEMPLATES = [
    {
        id: 'research',
        titleKey: 'template.research.title',
        taglineKey: 'template.research.tagline',
        goalKey: 'template.research.goal',
        agents: [agent('research', 'lead'), agent('research', 'evidence'), agent('research', 'reviewer')],
    },
    {
        id: 'code',
        titleKey: 'template.code.title',
        taglineKey: 'template.code.tagline',
        goalKey: 'template.code.goal',
        agents: [agent('code', 'lead'), agent('code', 'builder'), agent('code', 'reviewer'), agent('code', 'verifier')],
    },
    {
        id: 'qa',
        titleKey: 'template.qa.title',
        taglineKey: 'template.qa.tagline',
        goalKey: 'template.qa.goal',
        agents: [agent('qa', 'planner'), agent('qa', 'automation'), agent('qa', 'explorer'), agent('qa', 'reviewer')],
    },
];
export function teamTemplateById(id) {
    const spec = TEAM_TEMPLATES.find((item) => item.id === id);
    if (spec === undefined)
        throw new Error(`agent-teams: unknown team template ${String(id)}`);
    return spec;
}
/** Build an editable draft pre-filled with the template's goal, roles, and tasks. */
export function templateDraft(id, t) {
    const spec = teamTemplateById(id);
    return {
        goal: t(spec.goalKey),
        agents: spec.agents.map((item) => ({ role: t(item.roleKey), task: t(item.taskKey) })),
    };
}
export function updateDraftGoal(draft, goal) {
    return { ...draft, goal };
}
export function updateDraftAgent(draft, index, patch) {
    if (index < 0 || index >= draft.agents.length)
        return draft;
    const current = draft.agents[index];
    const next = {
        role: patch.role ?? current.role,
        task: patch.task ?? current.task,
    };
    return { ...draft, agents: draft.agents.map((item, at) => (at === index ? next : item)) };
}
export function addDraftAgent(draft, role, task) {
    if (draft.agents.length >= MAX_TEMPLATE_AGENTS)
        return draft;
    return { ...draft, agents: [...draft.agents, { role, task }] };
}
/** Keep at least one agent so every template still describes a team. */
export function removeDraftAgent(draft, index) {
    if (draft.agents.length <= 1 || index < 0 || index >= draft.agents.length)
        return draft;
    return { ...draft, agents: draft.agents.filter((_, at) => at !== index) };
}
export function isValidTemplateDraft(draft) {
    return draft.goal.trim().length > 0
        && draft.agents.length > 0
        && draft.agents.every((item) => item.role.trim().length > 0 && item.task.trim().length > 0);
}
/**
 * Turn a draft into an ordinary composer message. The text only *requests* an
 * approval-gated plan from the captain; the client never calls backend tools.
 */
export function buildTemplateComposerText(draft, t) {
    const goal = draft.goal.trim();
    const roster = draft.agents.map((item, index) => (`${index + 1}. ${item.role.trim()} — ${item.task.trim()}`));
    return [
        `${AGENT_TEAMS_COMMAND_PREFIX}${goal}`,
        '',
        t('template.composer.intro'),
        '',
        t(draft.agents.length === 1 ? 'template.composer.roster.one' : 'template.composer.roster', { count: draft.agents.length }),
        ...roster,
        '',
        t('template.composer.guardrail'),
    ].join('\n');
}
