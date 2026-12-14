# Role Contract Library

Reusable role contracts for AgentTeams members. Every contract follows the
same eight fixed sections — see [`_template.md`](_template.md) — and is
delivered through the `executionPrompt` parameter, which is the actual
expertise injection point (a member's `role` string is a label, injected
into the persona as one sentence).

## Role index

| File | 用途 / Purpose | 不可兼任 / Must not combine with |
| --- | --- | --- |
| [`code-reviewer.md`](code-reviewer.md) | Independent pass/needs_revision gate on an implementation diff, evidence re-derived by the reviewer | `implementer` (any member that produced the diff under review) |
| [`security-reviewer.md`](security-reviewer.md) | Threat-model-driven audit of exploitable weaknesses, with exploitPath per finding | `implementer`; `code-reviewer` (different lenses on the same diff — one member, one verdict) |
| [`requirements-analyst.md`](requirements-analyst.md) | Mechanically-verifiable acceptance criteria + verify commands before dispatch | any execution role (defining "done" and doing "it" must be different members) |
| [`implementer.md`](implementer.md) | In-scope, evidence-driven implementation with acceptanceResults backed by command output | `code-reviewer` on its own diff |
| [`performance-engineer.md`](performance-engineer.md) | Measured baseline → change → before/after proof | `implementer` on the same change (performance verdicts need independence) |
| [`integration-engineer.md`](integration-engineer.md) | Cross-task consolidation with manifest attribution and end-to-end verify | any single upstream task owner (consolidator must be external to all tasks it merges) |

The "must not combine" column is enforced socially by the captain at roster
time, not by the plugin: nothing stops you from pasting two contracts into
one member, and a member that implements and approves its own work defeats
the gate the same way self-review does.

## How to load a contract

1. Copy the fenced body of the contract file (the `text` code block).
2. Pass it as `executionPrompt` on `agent_teams_add_member`, or as the
   member row's execution prompt while the plan is staged
   (`agent_teams_edit_plan`). It is injected verbatim into the member
   persona — only `profile.protocol` is truncated (400 chars), never the
   execution prompt.
3. Append project-specific rules (language, layout, test commands, DoD)
   after the contract body; keep the eight headings intact.
4. For heterogeneous teams, pair the contract with explicit
   `provider`/`model` — reviewers on a different model than implementers
   avoids same-source blind spots.
5. Substitute the generic commands in `Verification` with your project's
   actual runner at spawn time, and say so in the task description.

## Three boundaries

1. **Contracts are not the quality gates.** Gate kinds
   (`requirements` / `implementation` / `verification` / `review` /
   `integration`) with verdicts, repair rounds, and `maxReviewRounds` are
   opt-in and defined per task — see
   [docs/quality-gates.md](../docs/quality-gates.md). A role contract
   shapes a member on every task; a gate enforces verdict flow on
   quality-gated tasks. Use both; neither substitutes the other.
2. **Contracts are not tool isolation.** Restricting what a member can
   *do* (vs. what it must check) is `toolPolicies` — see below. A READ-ONLY
   contract without a read-only tool policy is a promise, not an
   enforcement.
3. **Contracts are not verification.** `Verification` sections name the
   commands; the evidence still comes from running them. "Several agents
   said OK" is not a termination condition — only rerunnable output is.

## Mapping to `toolPolicies`

There are no built-in policy ids: ids are declared by the deployment in the
profile's `config.toolPolicies` and selected per member by id
(`tool_policy` on `agent_teams_add_member`, an inline plan member row, or a
profile member row) — the captain cannot submit raw allow/deny lists at
runtime. See [docs/usage.md](../docs/usage.md) for the authoritative
behavior. Recommended declarations matching this library (syntax from
docs/usage.md; the four coordination tools are always available and cannot
be denied):

```yaml
toolPolicies:            # declared by you in the profile; ids are examples
  contract-readonly:     # for code-reviewer / security-reviewer
    allow: [read, glob, grep]
  contract-implementer:  # for implementer / performance-engineer
    deny: [web_search]
```

## Authoring a new contract

Start from [`_template.md`](_template.md). Hard rules over prose, every
Output field machine-checkable, every Forbidden line testable, Verification
commands runnable in any repo of the target type, body ≤ 1500 characters.
Chinese core-clause translations live at the bottom of each file for
zh-primary teams.
