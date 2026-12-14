# Independent delivery, repository binding, recovery and preflight

This document describes the delivery model added on top of the quality gates and the
delivery guard. It does not relax any existing security check.

## Repository binding

- A team that needs a repository must be created with a verified `base_ref`. Set
  `requires_repository=true` to make this explicit; `base_ref` is rejected before any state is
  written when it cannot be resolved to a full commit SHA.
- `repository_path` may point at a repository outside the captain's session workspace. The
  resolved root, optional workspace-relative offset, ref and base SHA are stored on the team.
- `agent_teams_create_task` refuses `implementation`/`repair` work when the team has no verified
  repository binding.
- An existing team can be bound or repaired with `agent_teams_recover` without being archived.
  Rebinding `base_ref` is refused once completed implementation/repair work exists, because the
  verdicts and commits are tied to the old base.

## Preflight

`agent_teams_preflight` (captain-only) reports checks without mutating state:

| check | meaning |
|---|---|
| `repository.bound` | repository needed by the team is bound |
| `repository.root` | root is a Git worktree root; base SHA is a commit and reaches HEAD |
| `repository.worktree-root` | isolated worktree parent is writable |
| `repository.remote` | configured remote exists and is reachable (`ls-remote`) |
| `github.auth` | `gh auth status` and `viewerPermission` are ADMIN/MAINTAIN/WRITE for GitHub remotes |
| `members.models` | each member route is advertised by the provider catalog when available |
| `delivery.state` | team is not staged and not halted |

Create runs the repository/model checks before writing state; the `deliver` path runs the full
check before pushing.

## Delivery scopes

`agent_teams_deliver` accepts `scope: task | phase | team`, `task_id`, `phase` and `task_ids`.

- `task`: one completed implementation/repair tip plus its recursive dependency closure and the
  reviews/verifications bound to that closure.
- `phase`: all completed tips with the task's `phase`.
- `team` (default): all completed delivery tips.

Only that closure is evaluated by `canDeclareDelivery`; unrelated failed, blocked or pending tasks
do not gate the target. A target is a tip only if a later completed repair/integration does not
supersede it. A failed review of the target, or an unmet real dependency, still blocks it.

Delivery verifies, per target: gate evaluation, repository audit against the verified base SHA,
clean committed worktree, declared `changedPaths` matching the real diff, server-verified
`commandsRun`, and review verdicts bound to the same HEAD. Multiple targets are delivered in one
call; each pushes its own branch and records its own result.

## Partial delivery and resume

Every delivery step (`preflight`, `gates`, `repository`, `push`, `pull_request`) is persisted in the
team's `deliveries` records. Retrying the same target:

- skips a push when the remote branch already equals the audited HEAD;
- reuses an existing PR (recorded URL or open PR for the branch) instead of creating a duplicate;
- refuses a remote branch that points at a different SHA;
- resumes from the first unfinished step after a push/PR failure (`status=partial`).

## Recovery

`agent_teams_recover` takes a `reason` and optionally `base_ref`, `repository_path`,
`recreate_worktrees`, `repair_sessions`, `reset_delivery`, `dry_run`.

- Missing worktrees are reattached to their recorded branch (HEAD and commits preserved) or
  recreated at the verified base; a directory with unregistered commits is never deleted.
- Non-completed task bindings are cleared when the base changes.
- `repair_sessions` clears member spawn errors and pauses a team whose runtime owner is stale so
  the explicit resume path can revive it.
- Recovery never deletes/archives the team, never changes its id, and never unhalts a halted team.

## Checkpoint

Every durable write records `team.checkpoint`: completed/open task ids, per-task worktree HEADs, the
newest delivery id and a revision. Task records and worktree commits are therefore still present
after a model or session interruption; interrupted runtime ownership resolves through the existing
pause/resume path.

## Delivery guard

Direct `git push`, `gh pr create/...`, `gh api` write paths, HTTP GitHub writes, `pr_*` tools and
`run_code` PR calls remain blocked while a team is active. The only delivery channel is
`agent_teams_deliver`; preflight and recovery never push or create PRs.

## Verification

```
node scripts/independent-delivery-tdd.mjs
node --test scripts/independent-delivery.test.mjs
node scripts/quality-gates-tdd.mjs
node --test scripts/pr145-regression.test.mjs
```

The integration suite builds real bare-remote repositories and worktrees and covers the 5-of-38
delivery, phase isolation, failed-review and unmet-dependency blocking, recovery of a deleted
worktree, partial PR resume, checkpoint restart, preflight remote checks, create-time repository
requirements and the guard behavior.
