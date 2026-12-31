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
] as const

export const MEMBER_TOOL_NAMES: readonly string[] = [
  'agent_teams_claim_task', 'agent_teams_update_task', 'agent_teams_send_message', 'agent_teams_status',
]

export const CAPTAIN_TOOL_NAMES = TEAM_TOOL_NAMES.filter(name => !MEMBER_TOOL_NAMES.includes(name))
