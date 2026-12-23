# Contract Template (eight fixed sections)

Every contract in this library uses the same eight headings, in this order.
Copy the skeleton below, keep the headings verbatim, and keep the whole body
under 1500 characters — the contract travels through `executionPrompt`
verbatim, and padding dilutes hard rules.

```text
Role: <name> (constraints in CAPS, e.g. READ-ONLY)

Mission: one sentence — what outcome this member exists to produce.

Scope: what is inside, what is explicitly outside.

Inputs: exactly what the member may rely on as source material.

Outputs: the fields it must return, listed as a checklist. Downstream
  members and the captain parse these fields, not prose.

Decision rights: what the member may decide alone; everything else
  escalates via Handoff.

Forbidden: hard prohibitions, one per line. Empty Forbidden = invalid
  contract.

Verification: runnable commands. A contract with no runnable check is
  invalid; when a project uses a different runner, the team captain
  substitutes the command at spawn time and says so in the task.

Handoff: escalation conditions — when to stop and report to the captain,
  and what evidence the escalation must carry.
```

Rules of thumb: hard rules over background prose; every Output field must
be machine-checkable; every Forbidden line is testable; Verification
commands must be generic enough to run in any repo of the target type.
