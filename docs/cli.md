# Headless CLI and automation runner

`dsh-agent-teams` is the local, headless entry point for durable AgentTeams automation. It runs in a terminal or CI job without the desktop GUI, writes real automation state to the existing AgentTeams SQLite store, and executes allowlisted step actions as bounded child processes.

The package exposes two executables: `dsh-agent-teams` (`lib/cli.js`) and the existing `dsh-agent-teams-doctor` (`scripts/doctor.mjs`). The CLI reports the version in `package.json` (`0.4.2` in this checkout); the headless runner is part of the v0.5.0 work on this branch. It is not a hosted service, a scheduler daemon, or a replacement DSH runtime.

## Prerequisites and entry points

- Node.js `^22.19.0 || >=24` (the package's `engines.node`). The verified host is Windows with Node `v24.24.0`; tests also cover real child-process execution only on that host, not Linux or macOS.
- From a checkout: `pnpm install --frozen-lockfile`, then `pnpm build`. Generated `lib/` files are what the executable imports. Use `node lib/cli.js ...` directly, or `pnpm exec dsh-agent-teams ...` when the package bin is linked by your package manager.
- From an installed package, invoke `dsh-agent-teams ...`. On Windows, package-manager `.cmd` shims are normal launchers; the executor's own restriction on `.cmd`/`.bat`/`.ps1` applies only to the DSH CLI path passed to `dsh.headless` or `--dsh-bin`.
- For `dsh.headless` steps only: an installed `@deepseek-ai/dsh` CLI (`lib/bin.js`) and a working DSH profile, including whatever provider credentials that profile needs. The runner itself does not create a DSH profile or call a model API.

**Global options come before the command.** Use an explicit `--workspace` for isolation. State defaults to `<workspace>/.agent-teams`.

```text
dsh-agent-teams [--workspace DIR] [--state-root DIR] [--actor NAME] [--dsh-bin PATH] [--json] <command> [options]
```

`--state-root` (alias `--root`) overrides the store location. `--actor` is recorded in audit metadata; the default is `cli:<os-user>`. `--dsh-bin` supplies the DSH JavaScript entry or native executable. `--json` is described below. In a checkout, replace `dsh-agent-teams` with `node lib/cli.js`.

## Quick start: Windows and Linux

Create a template file in the workspace. No literal credentials belong in it.

```json
{
  "name": "ci-smoke",
  "steps": [
    {
      "id": "build",
      "action": "exec",
      "input": {
        "command": "node",
        "args": ["-e", "console.log('build ok')"],
        "inheritEnv": false
      }
    },
    {
      "id": "verify",
      "action": "exec",
      "dependsOn": ["build"],
      "input": {
        "command": "node",
        "args": ["-e", "console.log('verify ok; token length=' + process.env.CI_TOKEN.length)"],
        "inheritEnv": false,
        "env": { "CI_TOKEN": { "fromEnv": "CI_API_TOKEN" } },
        "secretEnv": ["CI_TOKEN"]
      }
    }
  ]
}
```

PowerShell:

```powershell
# Run from the checkout root. CI_API_TOKEN is read from this process environment.
$env:CI_API_TOKEN = "local-test-value"
node lib/cli.js --workspace (Get-Location) --actor ci:local --json run ci-smoke.json --no-triggers
if ($LASTEXITCODE -ne 0) { throw "AgentTeams run failed with exit $LASTEXITCODE" }
```

Bash:

```bash
# Run from the checkout root. The token is referenced by name, never placed in JSON.
export CI_API_TOKEN="local-test-value"
node lib/cli.js --workspace "$PWD" --actor ci:local --json run ci-smoke.json --no-triggers
status=$?; if [ "$status" -ne 0 ]; then exit "$status"; fi
```

Once the package bin is installed, `dsh-agent-teams` replaces `node lib/cli.js`. The process exits `0` after both steps complete. Its stdout is NDJSON; the final `type:"result"` record carries `exitCode`, `run` (the final target state), `ticks`, `processed`, and `errors`, plus settlement flags such as `timedOut`, `cancelled`, and `leaseLost`. The `verify` step reads its token through an environment reference; referenced values are treated as sensitive and redacted from captured output and error text. The runner spawns executables directly (`shell:false`), so do not put shell syntax or pipes in `args`; invoke a shell explicitly as `command` if a script genuinely needs one.

## CI recipe

This workflow builds and exercises the package on a clean runner. It uses the deterministic product smoke, not a paid model call.

```yaml
name: verify-cli
on: [push, pull_request, workflow_dispatch]
jobs:
  cli:
    runs-on: windows-latest
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
        with: { version: 10.6.0 }
      - uses: actions/setup-node@v4
        with: { node-version: 24 }
      - run: pnpm install --frozen-lockfile
      - run: pnpm typecheck
      - run: pnpm build
      - run: pnpm verify:cli
      - name: Run a durable workflow
        shell: pwsh
        env:
          CI_API_TOKEN: ${{ secrets.CI_API_TOKEN }}
        run: |
          node lib/cli.js --workspace . --actor "ci:${{ github.run_id }}" --json run ci-smoke.json --no-triggers
          if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
```

`pnpm verify:cli` is `node --test scripts/cli.test.mjs && node scripts/cli-headless-smoke.mjs`. The first suite spawns the built CLI as real child processes against temporary workspaces and a real SQLite store. The second exercises `dsh.headless` through the installed DSH CLI and Loader with the repository's deterministic fixture model. For an installed package, skip the build steps and call `dsh-agent-teams` directly. Keep real secrets in the CI secret store and map them to environment variables; never commit them to templates or workflow files. Linux/macOS runners should use the Bash example above; the checked-in workflow and verified host are Windows.

## Exit codes and machine-readable output

| Exit | Meaning |
| --- | --- |
| `0` | Command succeeded; for `run`, the target run completed without tick errors; for `worker`, the requested cycles ended without tick errors or lost lease. |
| `1` | Target run or a claimed step failed; target run was cancelled; tick errors occurred; run timeout aborted work and left a failed target. |
| `2` | Usage, argument, template validation, or configuration error. Also literal credentials in CLI-owned template inputs. |
| `3` | Run is incomplete and nonterminal: queued/paused, waiting for approval, step budget exhausted, or run timeout before settlement. |
| `4` | State conflict: missing resource, stale revision, disabled trigger, lease lost, immutable or conflicting template, or another engine conflict. |
| `5` | Internal or filesystem/I/O failure. |
| `130` / `143` | Process received SIGINT / SIGTERM. |

With `--json`, stdout is newline-delimited JSON. Progress records are events; the terminal record is either `{ "type": "result", "command": "...", "ok": true|false, "exitCode": N, ...payload }` or `{ "type": "error", "command": "...", "ok": false, "exitCode": N, "error": { "code": "...", "message": "...", "details"?: ... } }`. Always inspect the process exit code and the last terminal record. A failed run is not an exception in the output format: expect a `result` with `ok:false` and `finalRun`. Usage/validation failures before a run exists produce an `error` record. Without `--json`, human summaries go to stdout and errors to stderr. Warnings always go to stderr.

Run events include `run.created`, `run.started`, `step.started`, `step.finished`, `run.finished`, `steps.recovered`, `lease.lost`, `schedule.runs_created`, `tick.error`, `worker.started`, and `worker.finished` as applicable. Each `step.finished` names the actual `runId` and `stepId`. Consumers should tolerate additional fields and should not parse human output.

`--request-id ID` on mutating commands is passed to the automation engine for idempotent retry. Reusing the same request id with the same operation can replay its original result. Generate a fresh id for a new intent. `--revision N` is optimistic concurrency. Commands documented as defaulting to the current revision read it before sending, which is convenient interactively but is not a substitute for passing the revision observed by an automated caller.

## Commands

### Run, stage, and lifecycle

| Command | Behavior and options |
| --- | --- |
| `run <template.json|-> [--no-wait] [--no-triggers] [--max-steps N] [--timeout-ms N] [--lease-ms N] [--worker-id ID] [--request-id ID]` | Reads JSON from a file or stdin (`-`). Creates a run, promotes it to the front of the queue, and drives the real scheduler one claimed step at a time with a heartbeat. Without `--no-wait`, exits only after the target settles, awaits approval, pauses, or hits the runner budget/timeout. With `--no-wait`, only queues the run and exits `0`. |
| `stage <template.json|->` | Stores the run as `staged`; it is not queued and nothing executes. Use `start` to enqueue it. |
| `start <runId> [--revision N] [--request-id ID] [--front]` | Starts a `staged` run by moving it into the queue; `--front` places it first. Other statuses fail with exit `4`. |
| `pause <runId> [--revision N] [--request-id ID] [--reason TEXT]` | Durably pauses the run; it is no longer claimable from the queue. |
| `resume <runId> [--revision N] [--request-id ID] [--front]` | Returns a paused run to the queue (or to `running` if one of its steps is still in flight); `--front` places it first when queued. It does not take `--reason`. |
| `cancel <runId> [--revision N] [--request-id ID] [--reason TEXT]` | Requests durable cancellation. A process currently executing the target aborts its in-flight step cooperatively; an already-completed in-flight attempt is not erased. |
| `status [runId] [--events] [--limit N] [--after-seq N]` | Without `runId`, prints the engine snapshot (runs, queue, triggers, config). With `runId`, prints that run; `--events` includes its event history. `--after-seq` requires a run id. Read-only. |

Run defaults: `--max-steps 1000`, `--timeout-ms 1800000`, one lease timeout from engine config unless `--lease-ms` is supplied. `--timeout-ms 0` disables the run's overall timer. Valid integer ranges: max steps `1..100000`, timeout `0..86400000`, lease `1000..3600000`. `--worker-id` matches `^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`; otherwise a host/pid-based id is generated. The `run` result record contains `exitCode`, `run` (the final target snapshot), `replayed`, `ticks` (tick calls), `processed`, `errors`, optional `errorsTruncated`, `recoveredSteps`, `schedulesCreated`, `timedOut`, `cancelled`, `signal`, and `leaseLost`.

**Shared scheduler:** a tick claims steps from the shared automation queue, not exclusively from the named target. `run` may therefore also advance other already-queued or running runs while waiting for its target. Events report the real `runId`/`stepId`; they are not mislabelled as the target's steps. `processed` counts all steps this invocation handled. Use separate workspaces/state roots when independent jobs must not share capacity. The runner never claims an approval-gated step for execution before approval.

**Cancellation, timeout, and signals:** `cancel` or Ctrl+C during `run` first records cancellation for the target, then aborts only an in-flight step belonging to that target. Ctrl+C/SIGTERM during `worker` stops the worker without cancelling durable runs; unfinished leased steps become recoverable through the engine's lease/recovery rules. A `run --timeout-ms` expiry aborts the runner's controller, which aborts its in-flight child and can fail the attempt; it is not a durable `cancel` mutation, and a failed attempt follows the step's normal engine policy. Review `timedOut`, `finalRun`, and exit code together. On Windows, aborting a child uses `taskkill /pid <pid> /T /F`; this is real process termination, not a simulation.

### Approval and unknown-step resolution

Set `"approvalPolicy": "always"` on a template to require a human approval for each step. A driving `run` reconciles the queued run to `waiting_approval` and exits `3`; polling or ticking a `worker` does not approve it. Inspect the run, then approve the exact step:

```powershell
node lib/cli.js --workspace . --json status run_example
node lib/cli.js --workspace . --actor human:release-owner --json approve run_example stepId --revision 2 --approval-id CHG-123 --note "reviewed evidence"
node lib/cli.js --workspace . --json worker --once --no-triggers
```

`approve <runId> <stepId> [--revision N] [--request-id ID] [--note TEXT] [--approval-id ID]` records audit metadata and moves the approved run back to `running`; it does not itself execute the step. A worker or another `run` can then claim it. `--revision` defaults to the current revision; pass the revision you inspected, because a stale explicit revision fails with exit `4` and does not approve. Approval is only for an operator with authority to approve; neither the CLI nor its fixture tests approve automatically.

`resolve <runId> <stepId> --resolution completed|failed|retry [--revision N] [--request-id ID] [--output JSON] [--error TEXT] [--note TEXT]` resolves an `unknown` step after a crash/ambiguous external effect. `--output` is valid only for `completed` and is parsed as JSON; `--error` is valid only for `failed`. Use this only after checking what the external process actually did: `retry` can duplicate a side effect, and `completed` marks a step done without running it.

### Queue

`queue list [--limit N] [--offset N]` shows queued runs; limit is `1..2000` (default `100`), offset is `0` or greater. `queue reorder <runId> (--position N | --before RUNID | --after RUNID) [--revision N] [--request-id ID]` changes order only for a `queued` run; a running, paused, staged, or terminal run fails with exit `4`. `--revision` defaults to the current value; explicit is safer in automation. `--position 0` is the front.

### Schedules and triggers

| Command | Purpose |
| --- | --- |
| `schedule save <trigger.json|-> [--revision N] [--request-id ID]` | Create or update a trigger. Without `--revision`, an existing trigger uses its current revision and a new trigger expects `0`. Pass `--revision` for optimistic concurrency. |
| `schedule list` | List triggers. |
| `schedule tick [--max N]` | Materialize due scheduled occurrences into queued runs. `--max` is `1..10000`; result reports `createdRunIds`, processed triggers and `nextRunAt`. |
| `schedule fire <id> [--revision N] [--request-id ID]` | Queue a run from an enabled manual trigger. A disabled trigger fails with exit `4` (`trigger_disabled`). |
| `schedule enable|disable <id> [--revision N] [--request-id ID]` | Toggle a trigger, preserving its definition and advancing revision. |
| `schedule delete <id> [--revision N] [--request-id ID]` | Delete a trigger. |

A manual trigger embeds a run template:

```json
{
  "name": "nightly-smoke",
  "type": "manual",
  "run": {
    "name": "nightly smoke run",
    "steps": [
      { "id": "check", "action": "exec", "input": { "command": "node", "args": ["scripts/smoke.mjs"], "inheritEnv": false } }
    ]
  }
}
```

A scheduled trigger adds `intervalMs`, `startAt` (epoch milliseconds), and `"type": "schedule"`, for example `"intervalMs": 3600000, "startAt": 1798830000000`. `schedule save` also accepts the engine's `github` trigger type; GitHub event ingestion is an engine/integration concern, not a webhook server in this CLI. `schedule tick` materializes only due `schedule` occurrences. `run` and `worker` materialize due schedules on each tick unless `--no-triggers` is supplied; the latter is recommended for a single-task CI job so it does not also fire unrelated schedules. A natural period is two processes: one `worker` for execution and one schedule tick (or a worker cycle with trigger processing enabled). There is no hidden timer thread or daemon.

### Worker

`worker [--once | --ticks N | --follow] [--interval-ms N] [--max-steps N] [--lease-ms N] [--worker-id ID] [--no-triggers] [--request-id ID]` drives the shared scheduler without singling out a target run. `--once` is the default and runs one cycle. `--ticks N` (`1..10000000`) runs N cycles; `--follow` runs until signalled, lease loss, or tick errors. `--interval-ms` (`100..3600000`, default `1000`) waits between cycles that processed no steps when more cycles remain. `--max-steps` (`1..100000`, default `100` for a worker cycle) bounds claimed steps per cycle; it is not a total across `--ticks`. `--lease-ms` overrides the lease for claimed steps and the runner heartbeats at roughly one third of it. `--no-triggers` skips schedule materialization.

Once the queue is drained a cycle ends even if fewer than max steps ran. Worker exit `0` means no tick errors/lease loss; `1` records tick errors; `4` means lease loss; `130`/`143` report signals. Worker JSON emits `worker.started`, step and recovery events, `worker.finished`, and a final summary result (`workerId`, `cycles`, `ticks` (tick calls), `processed`, `errors`, optional `errorsTruncated`, `recoveredSteps`, `schedulesCreated`, `interrupted`, `signal`, `leaseLost`), plus the common envelope `exitCode`. A long-lived worker should be supervised externally and its durable state checked after restart; `--follow` is not a claim of exactly-once external side effects.

### Reports

`report export <teamId> [--format markdown|json|view|export] [--out FILE]` renders the recorded team report from the state root. It is read-only and does not need to mutate a team. Default format is `markdown`. `json` is the canonical recorded JSON with its SHA-256 digest; `view` is the presentation view; `export` is a bundle descriptor containing JSON, markdown, and a PDF descriptor. `--out` creates parent directories and writes bytes; otherwise content goes to stdout (raw text for non-`--json`, or wrapped for `--json`). The digest identifies the generated content; `--out` results carry `out`, `bytes`, `digest`, and `lifecycleState`. PDF is a descriptor (`producedByEngine:false`), not a rendered PDF binary. Recorded reports require existing team history; an unknown team is exit `4`.

### Templates

`template list [--store FILE]`, `template export <id> [--store FILE] [--out FILE]`, and `template import <FILE> [--store FILE] [--on-collision error|rename|overwrite|skip] [--name NAME] [--id ID]` manage portable templates in the template store, not live automation runs. The default store is `$DSH_HOME/agent-teams/templates.json`, otherwise `~/.dsh/agent-teams/templates.json`; it is never the workspace state. Relative `--store`/`--out` paths resolve from the invocation directory.

Built-in templates are present in every store. Exporting a built-in and importing it into a fresh store is therefore a conflict, not creation of a custom template. To seed a custom template, import a built-in package with a custom `--id` (and optionally `--name`); a non-reserved custom id is allocated. Importing a custom export preserves its id when free. Collision modes: `error` (default, exit `4`), `rename` (allocates a free id/name and reports `renamedFrom`), `skip` (`action:"skipped"`), and `overwrite` for custom templates. Overwriting a built-in is rejected as immutable, exit `4`. Invalid input or collision mode is exit `2`. Results carry the action, collision flag, view, and warnings; they never contain credentials. Template packages are redacted by the template subsystem before export.

## Bounded executor actions

Only `exec` and `dsh.headless` are built in for this runner. Any other action is rejected by the executor as unsupported; agents/tools that need another action require a different executor supplied by the host, not a CLI flag that pretends to execute it.

### `exec`

Input fields: `command` (required executable name or path), `args` (array of strings), `cwd` (optional, relative to the run workspace or absolute inside it; must exist and be a directory), `env`, `secretEnv`, `inheritEnv` (default `true`), `timeoutMs` (`100..3600000`, default `120000`), `maxOutputBytes` (`256..49152`, default `16384`). Unknown fields are rejected. `command` is spawned without a shell. A relative `cwd` is confined to the workspace lexically; symlink escapes are not realpath-resolved, so do not expose a workspace containing hostile symlinks to untrusted templates. Stdout/stderr are captured separately and truncated at the byte cap. On success a completed step's `output` contains `{exitCode, signal, stdout, stderr, truncated:{stdout,stderr}}`.

### `dsh.headless`

Input fields: `prompt` (required nonblank string, 1..200000 characters), `profile` (optional, default `headless`, `^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$`), `sessionId` (optional, `^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`), `dshHome` (optional DSH home; relative values resolve inside the workspace, then become the child's `DSH_HOME`), `dshBin` (optional entry override), plus `cwd`, `env`, `secretEnv`, `inheritEnv`, `timeoutMs` (`100..3600000`, default `600000`), `maxOutputBytes` (same bounds as `exec`). Unknown fields are rejected.

Resolution order for the DSH entry is step `input.dshBin`, global `--dsh-bin`, environment `DSH_BIN`, then the installed `@deepseek-ai/dsh` package's `lib/bin.js` resolved from this CLI. Explicitly configured missing paths fail closed; there is no silent fallback to a different installation. `.cmd`, `.bat`, and `.ps1` shims are rejected. A `.js`/`.mjs`/`.cjs` entry is run with the current Node executable; a native executable is spawned directly. The runner invokes `<entry> --profile <profile> [--session-id <id>] -` and writes `prompt` to stdin, so the task is not exposed as a command-line argument. A completed step's redacted `output` includes `action:"dsh.headless"`, `profile`, `exitCode`, `signal`, `stdout`, `stderr`, and truncation flags. A non-zero DSH exit fails the step as nonretryable.

`dsh.headless` uses the real DSH CLI and its configured profile. Provider/model credentials stay in the environment or profile where DSH expects them; the CLI does not accept or persist API keys. The profile must already work for the chosen `dshHome`/environment. The fixture smoke is deliberately not proof of a live provider answer.

### Credentials, environment, redaction, and failure policy

- In `exec`/`dsh.headless` inputs, `env` maps a child variable name to `{ "fromEnv": "SOURCE" }`. `SOURCE` is read from the CLI process environment. Literal values are rejected. For `run`, `stage`, and `schedule save`, the CLI preflights CLI-owned steps and exits `2` before persisting or echoing a template with literal env values. Missing/empty source variables are not persisted as secrets either; the run may be created, but the step fails at execution as nonretryable with `required environment variable is not set: SOURCE`.
- `env` accepts at most 64 references. Values of all referenced variables are treated as sensitive and redacted, as are values named in `secretEnv` (up to 64 names, read from the child environment after inheritance/reference assignment), and inherited or referenced variables whose names look secret (`key`, `token`, `secret`, `passw`, `credential`, `auth`, `cookie`, `private`) with value length at least four. `secretEnv` marks values for redaction; it does not inject a value. Redaction replaces occurrences in captured stdout/stderr and error text before they are emitted or stored as step output.
- Redaction is exact-value replacement, not a guarantee against encoded, split, transformed, or very short secrets. Do not print credentials intentionally. Environment names/values exist in the OS process environment of the child by design; a malicious executable can exfiltrate whatever it receives. Only run trusted templates and commands.
- `inheritEnv:true` (default) copies the runner's environment to the child, including credentials the profile or tools may need; known secret-looking values are redacted from captured output. `inheritEnv:false` copies only a small platform allowlist (`PATH`, `PATHEXT`, `SYSTEMROOT`, `WINDIR`, `COMSPEC`, `HOME`, `USERPROFILE`, `TEMP`, `TMP`, `TMPDIR`, `LANG`, `LC_ALL`, `LC_CTYPE`, `SHELL`, `TERM`, `OS`, `NUMBER_OF_PROCESSORS`, `PROCESSOR_ARCHITECTURE`, `PROGRAMFILES`, `PROGRAMFILES(X86)`, `PROGRAMDATA`, `APPDATA`, `LOCALAPPDATA`, `HOMEDRIVE`, `HOMEPATH`, `NODE_ENV`, when present) plus explicit `env` references. Use it for ordinary commands that do not need the full environment.
- Plain non-zero child exit or spawn error is a nonretryable failed attempt. Timeout or abort is reported as retryable and also failed for that attempt. Invalid input is nonretryable. The durable engine decides whether further attempts are allowed; `exec` defaults to a bounded attempt policy from the template/engine and respects `maxAttempts` when supplied.

## Limits and evidence boundary

- This is a real local runner: the test suite launches the built CLI as a child process, uses real OS child processes for `exec`, and persists to the real SQLite automation store in temporary workspaces. Those are host-process and durable-state facts, not a mock of the CLI.
- `dsh.headless` was smoke-tested on this Windows host through the actually installed `@deepseek-ai/dsh` `0.2.1-rc.2` CLI and Loader, a real temporary `headless` profile, and a real durable AgentTeams run. The only LLM adapter in that smoke is the deterministic `runtime-lab` fixture from the repository; it proves plugin/profile loading, prompt dispatch over stdin, structured DSH output, and CLI integration, not a live model/provider response. No paid provider/model call or real credential use is claimed by that smoke.
- The runner does not implement an interactive GUI, a long-lived service manager, a webhook receiver, a PDF rendering engine, or arbitrary scripted/agent step actions. Use one of the two bounded actions or the engine's programmatic executor seam. Report `export` emits a PDF descriptor only. GitHub triggers are stored by the automation engine; delivering GitHub events to them is outside this CLI.
- Approval is never inferred. An external process may still complete a side effect before cancellation/lease recovery is observed; inspect `unknown` steps and use `resolve` deliberately. Exactly-once external effects are not guaranteed.
- Tested host: Windows, Node `v24.24.0`, the installed DSH version above. Linux shell examples are provided for portability of invocation but were not executed on a Linux host in this task.

## Related contracts

See [`automation-contract.md`](automation-contract.md) for durable run/step status, queue, lease, recovery, approvals, triggers, and action capability semantics; [`template-library-contract.md`](template-library-contract.md) and [`templates-v2-contract.md`](templates-v2-contract.md) for template packages, store, and redaction; [`verification-guide.md`](verification-guide.md) for the broader verification setup. When this page and generated `--help` differ on syntax, `dsh-agent-teams --help` is authoritative for the built artifact.
