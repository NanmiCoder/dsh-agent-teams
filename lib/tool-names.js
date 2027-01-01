/** Stable business API names; exposure changes never rename these operations. */
export const TEAM_TOOL_NAMES = [
    'agent_teams_create', 'agent_teams_approve', 'agent_teams_edit_plan',
    'agent_teams_add_member', 'agent_teams_remove_member', 'agent_teams_create_task',
    'agent_teams_reassign_task', 'agent_teams_claim_task', 'agent_teams_update_task',
    'agent_teams_amend_task',
    'agent_teams_send_message', 'agent_teams_status', 'agent_teams_resume', 'agent_teams_delete',
    'agent_teams_list_templates', 'agent_teams_get_template', 'agent_teams_save_template',
    'agent_teams_delete_template', 'agent_teams_create_from_template',
    'agent_teams_stop_member', 'agent_teams_retry_task', 'agent_teams_retry_member', 'agent_teams_agent_controls',
    'agent_teams_control_center',
    'agent_teams_lifecycle', 'agent_teams_retention', 'agent_teams_storage',
    'agent_teams_notes', 'agent_teams_artifacts', 'agent_teams_handoff',
    'agent_teams_template_preview', 'agent_teams_template_versions', 'agent_teams_template_package',
    'agent_teams_team_report', 'agent_teams_compare_reports', 'agent_teams_team_scorecards',
    'agent_teams_search', 'agent_teams_supervision', 'agent_teams_automation', 'agent_teams_integration',
];
export const MEMBER_TOOL_NAMES = [
    'agent_teams_claim_task', 'agent_teams_update_task', 'agent_teams_send_message', 'agent_teams_status',
];
export const CAPTAIN_TOOL_NAMES = TEAM_TOOL_NAMES.filter(name => !MEMBER_TOOL_NAMES.includes(name));
