# Non-Interactive Mode

SC-Agent CLI can be used in non-interactive mode, allowing other tools to invoke it programmatically with a single prompt.

---

## Usage

### Basic Syntax

```bash
sc <prompt>
```

or

```bash
sc chat <prompt>
```

### With Auto-Approve

```bash
sc -y <prompt>
```

Auto-approves all tool executions (use with caution).

### Quiet Mode

```bash
sc -q <prompt>
```

Suppresses UI decorations for cleaner output.

### Combined Flags

```bash
sc -yq <prompt>
```

Auto-approve + quiet mode (fully non-interactive).

---

## Examples

### 1. Get File Summary

```bash
sc "summarize the contents of README.md"
```

**Output:**
```
┌─ Prompt ──────────────────────────────────────────────────┐
│ summarize the contents of README.md
└───────────────────────────────────────────────────────────┘

┌─ Assistant ───────────────────────────────────────────────┐
  ┌─ Tools ─────────────────────────────────────────────────┐
  │ 🔧 Using tool: read_file
  │    Args: {"path":"README.md"}
  │ ✓ Tool completed
  └─────────────────────────────────────────────────────────┘

The README.md file contains:
- Project title: SC-Agent CLI
- Description: Provider-agnostic CLI agent
- Installation instructions
- Usage examples
- License: Apache 2.0
└───────────────────────────────────────────────────────────┘
```

---

### 2. Code Analysis

```bash
sc "analyze src/cli.ts and list all exported functions"
```

---

### 3. File Operations

```bash
sc -y "create a file called test.txt with content 'Hello World'"
```

**Note:** `-y` flag auto-approves the write operation.

---

### 4. Integration with Other Tools

#### Shell Scripts

```bash
#!/bin/bash
result=$(sc -yq "count the number of .ts files in src/")
echo "TypeScript files: $result"
```

#### GitHub Actions

```yaml
- name: Analyze code changes
  run: |
    sc -yq "summarize changes in the last commit"
```

#### CI/CD Pipeline

```bash
# Run tests via SC-Agent
sc -yq "run npm test and report results"
```

---

## Flags

| Flag | Description | Use Case |
|------|-------------|----------|
| `-y, --yes` | Auto-approve all tool executions | Automation, trusted environments |
| `-q, --quiet` | Suppress UI decorations | Piping output, logging |
| `-yq` | Combined: auto-approve + quiet | Fully automated scripts |
| `--output-format json` | Emit *only* the JSON run manifest on stdout | Machine consumers (CI workers, dashboards) |
| `--summary-file <path>` / `--output-file <path>` | Also write the manifest to a file | Artifact collection, cost accounting |
| `--telemetry-fd <n>` | Write the content-free run summary v2 to a launcher-owned descriptor on exit (env: `SC_TELEMETRY_FD`) | Engine performance metrics for evaluation (an unauthenticated self-report, never a gate) |
| `--devcontainer` | Run the agent inside the repo `.devcontainer` image | CI/prod parity, toolchain drift prevention |
| `--role <planner\|executor\|reviewer>` | Pin the headless run to a single orchestration phase (env: `SC_ROLE`) | Running one pipeline step under a role-specific model |

---

## Run Manifest (JSON)

In batch mode, the last stdout line is always a single-line JSON manifest — parse with `tail -1 | jq`. With `--output-format json` it is the *only* stdout output: the model's streamed answer is suppressed (carried in `final_message`), and status markers (`SCC_NO_CHANGES`, `SC_BUDGET_EXCEEDED`), warnings, and errors go to **stderr** so stdout stays a single parseable JSON object.

```bash
sc chat -yq --output-format json --output-file run.json "add input validation"
```

```json
{"v":1,"version":"0.4.2","success":true,"model":"gpt-4o","session_id":"<id>",
 "exit_reason":"success","iterations":14,
 "tool_calls":{"read_file":5,"edit_file":3,"run_shell":2},"tool_calls_total":10,
 "tokens_in":41230,"tokens_out":3180,"estimated_cost_usd":0.1284,
 "duration_ms":84210,"final_message":"Added zod validation to ...",
 "checkpoint":"/home/u/.sc-agent/checkpoints/<id>.json","error":null,
 "provider":"openai/gpt-4o","resolution":"completed"}
```

`exit_reason` is one of `success | error | no_changes | budget_exceeded | interrupted`. `checkpoint` points to the resumable state file when one exists (see `--resume`; `session_id` is also a valid resume ref). `error` carries the failure description on non-success exits, else `null`.

The manifest is emitted on **every** exit path — success, error, no-changes (`SCC_NO_CHANGES`), budget exhaustion (`SC_BUDGET_EXCEEDED`), and signal interruption (`SIGINT` → exit 130, `SIGTERM` → exit 143, e.g. CI `timeout` kills) — always as the last stdout line, with `success:false` on failure exits.

The manifest also carries a `context_budget` block (#422) with per-source context spend — the assembled system-prompt injection (`system`, `shell`, `repo_profile`, `project_context`, `memory`, `non_interactive`) plus a cumulative `tool_outputs` line for tool results injected during the run:

```json
"context_budget": {"budget_tokens": 8000, "requested_tokens": 12140,
  "injected_tokens": 11440, "over_budget": true,
  "sources": [
    {"source":"system","tokens_requested":5400,"tokens_injected":5400,"truncated":false,"dropped":false},
    {"source":"project_context","tokens_requested":3000,"tokens_injected":2600,"truncated":true,"dropped":false},
    {"source":"memory","tokens_requested":300,"tokens_injected":0,"truncated":true,"dropped":true},
    {"source":"tool_outputs","tokens_requested":3440,"tokens_injected":3440,"truncated":false,"dropped":false}]}
```

When `SC_CONTEXT_BUDGET_TOKENS` is set and the assembly exceeds it, sources are trimmed in the documented priority order (`memory` first, `system` last — never fully dropped) and `over_budget` is `true` with per-source `truncated`/`dropped` flags. Unset = no cap (`budget_tokens: null`); spend is still accounted. See `docs/environment-variables.md`.

`--output-format json` requires a prompt (or `--prompt-file`); it is rejected for interactive sessions.

When `--devcontainer` is used the manifest also carries a `devcontainer` block recording the resolved execution path:

```json
"devcontainer": {"requested": true, "exec_path": "devcontainer", "status": "devcontainer",
  "marker": "SC_DEVCONTAINER=1", "hostname": "b3f1a2c4d5e6",
  "config_path": ".devcontainer/devcontainer.json"}
```

or, on fallback:

```json
"devcontainer": {"requested": true, "exec_path": "host",
  "status": "devcontainer_unavailable", "reason": "cli_missing",
  "config_path": ".devcontainer/devcontainer.json"}
```

---

## Run Summary v2 (`--telemetry-fd`)

`--telemetry-fd <n>` (or `SC_TELEMETRY_FD=<n>`) names a descriptor that the
launcher opened and owns: a pipe, a memfd or a file. When scc exits, by any
path (success, a budget stop, livelock, no changes, a provider, auth or usage
error, or `SIGINT`/`SIGTERM`), it writes exactly one JSON line there. The line
validates against
[`schemas/run-telemetry.v2.schema.json`](../schemas/run-telemetry.v2.schema.json)
(`schemaVersion: 2`). Unlike the run manifest, it never touches the workspace.
It is still an unauthenticated self-report: see the trust model and consumer
contract below.

```bash
scc chat -yq --prompt-file task.md --telemetry-fd 5 5>telemetry.jsonl
```

| Field | Meaning |
| --- | --- |
| `exitCode`, `exitKind` | The real exit status and its kind (`success`, `no_changes`, `not_actionable`, `budget_exceeded`, `livelock`, `provider_error`, `provider_exhausted`, `auth_error`, `error`, `interrupted`) |
| `budgetKind` | `steps`, `seconds` or `tokens` on exit 22, else `none`; exit 22 alone does not say which budget fired. `none` on exit 22 means the budget was not recorded |
| `noChangeCause` | On exit 10/11: `not_actionable`, `blocked`, `review_completed`, `explicit_verdict`, `writes_refused`, `writes_failed` or `no_write_attempted` |
| `errorClass`, `signal`, `runStarted` | Closed error class (failover class, `empty_response`, `auth`), the signal on 130/143, and whether the agent loop started |
| `tools.byTool` | Per registered tool: `ok`, `error` and `refused` counts. Unregistered names count under `_unknown`, every MCP tool under `_mcp`, and names beyond the first 48 under `_other` |
| `refusedWrites` | Policy-refused calls that were workspace mutations |
| `steps[]` | Per model call: `promptTokens`, `completionTokens`, `cachedTokens`, `usageReported`, `requestBytes`, `modelWaitMs`, `toolCalls`, `failed`; the first 128 calls (`stepsDropped` counts the rest, totals cover all) |
| `tokens`, `requestBytes` | Totals; request bytes as `max`, `p50` and `total` |
| `timing` | `modelWaitMs` (provider wait, including retries) vs `runMs` (agent loop) vs `totalMs` (engine start to the write) |
| `files` | `filesWritten` (distinct files written by `write_file`/`edit_file`) and `rewritesPerFile` (rewrite count to number of files; no paths) |
| `engine` | `version` and `revision`, the git commit when scc runs from a source checkout, else `null` |

Guarantees:

- **Content-free.** Only counts, durations, closed enums, the engine version
  and revision, and registered tool names. It never carries paths, arguments,
  file contents, prompts, model text, environment values or secrets.
- **Bounded.** The line is at most 32 KiB, below the default Linux pipe
  capacity.
  Larger summaries shed per-step records first and set `truncated: true`.
- **Never fatal.** Each of these is one stderr note, and the run and its
  exit code are unchanged:
  - an invalid value;
  - a descriptor that is not open, or that fails to accept the write;
  - a descriptor that is the config file (`SC_CONFIG_PATH`); never pass the
    same descriptor for both;
  - on Linux, a runtime-internal descriptor that a number the launcher did
    not pass can name (an anonymous inode, the read end of a pipe, or a
    pipe whose read end scc holds; another write end of the launcher's
    pipe, as with `--telemetry-fd 3 3>&1`, is fine).

  On other platforms scc cannot tell an inherited pipe from a
  runtime-internal one, so pass only a descriptor you opened.
- **Launcher-owned, not tamper-proof.** On Linux, scc opens at startup a
  private non-blocking, close-on-exec copy of an inherited pipe or file,
  closes the inherited number, and writes through the copy. Tool and MCP
  children therefore inherit neither, whatever the number. Node cannot set
  `FD_CLOEXEC` on an inherited descriptor (it has no `fcntl()`), and libuv
  marks only descriptors 0–15, plus any contiguous run of open descriptors
  after them, close-on-exec at startup; closing the number is what keeps a
  higher one, such as `--telemetry-fd 40`, out of children. Do not also name
  the telemetry number elsewhere on the command line: it is closed at
  startup, and the number can be reused for one of scc's own descriptors.
  An artifact path that names it (`--summary-file`, `--output-file` or
  `--audit-log` resolving, as the kernel would, to `/dev/fd/<n>` or
  `/proc/<scc pid or thread id>/fd/<n>`, including through symlinks and
  `..`) is refused with a stderr note, such as `scc: --summary-file
  /dev/fd/4 names the telemetry descriptor 4 (--telemetry-fd); refused,
  nothing is written there`; the run and the other artifacts are unchanged
  (#654). This holds even when telemetry refuses the descriptor (for
  example because it is the config file, which stays open), and a
  `--devcontainer` run drops every occurrence of a refused option from the
  inner run's arguments. The check runs once at startup: a symlink swapped
  in afterwards is not covered. It is not a security boundary (see the
  trust model below).
  - Pipes must be write-only. A descriptor that can also read, such as a
    FIFO opened with `exec 5<>fifo` (`O_RDWR`), is refused with a stderr
    note. A refused descriptor is never closed.
  - A pipe copy cannot block exit. A pipe that cannot be reopened
    non-blocking is skipped with a stderr note.
  - A read-only descriptor is never made writable.
  - Sockets and character devices keep their own number and flags, and so
    does any descriptor on macOS or Windows. A Node launcher's
    `stdio: 'pipe'` is a socketpair. The write to these can block until the
    launcher reads, so read concurrently (consumer contract, item 1). On
    Linux, if such a descriptor, or a kept read-only file, is still
    inheritable (a number above 15 after a gap), scc says so on stderr and
    children can inherit it: pass a write-only pipe or a writable file, or a
    number below 16.
- **Delegation.** With `--devcontainer`, a host process that delegates the
  run into the container writes no summary (record it as unavailable).
- **Additive.** The stdout manifest and `--summary-file` keep their v1 shape.

### Trust model

Code running as the same uid as scc, which includes tool children inside the
sandbox, can open `/proc/<scc pid>/fd/<n>` for reading and writing whatever
mode the launcher chose. It can read, replace or append to the line. It can
also hold the pipe open, for example after `setsid`, and delay the launcher's
EOF well past scc's exit. The line is therefore an **unauthenticated
self-report for evaluation only**.

### Consumer contract

A launcher that reads the summary must:

1. **Read concurrently, with a deadline after exit.** Read the descriptor
   while scc runs, and stop reading a bounded time after scc's own exit
   (a held-open pipe must not stall the launcher).
2. **Accept exactly one line.** Accept it only if it is a single
   newline-terminated line of at most 32768 bytes that validates against the
   schema. Treat anything else as tampered or unavailable: no line, a second
   line, a missing trailing newline, an oversized or invalid line. A partial
   line can also result from a reader that stays full for more than about a
   second, or from `SIGKILL` mid-write.
3. **Cross-check `exitCode`** against the exit status the launcher observed
   from `wait`. A mismatch means the line is tampered or unavailable.
4. **Never gate on it.** Use it for metrics and evaluation, never for merge,
   release, security or pass/fail decisions.

---

## Devcontainer Execution (`--devcontainer`)

Repos that declare a `.devcontainer.json` (repo root) or `.devcontainer/devcontainer.json` already pin their toolchain. `--devcontainer` runs the agent loop inside that image instead of on the host:

```bash
scc chat -yq --devcontainer --output-file run.json "implement issue #42"
```

How it works (all via the [Dev Container CLI](https://github.com/devcontainers/cli), which must be on `PATH` together with `docker`):

1. Detect the devcontainer config (`sc probe` reports it as `devcontainer: true` + `devcontainerPath`).
2. `devcontainer up --workspace-folder .` — build/start the container.
3. `devcontainer exec --workspace-folder . --remote-env SC_DEVCONTAINER=1 scc chat <original args>` — the full argv is forwarded verbatim, and the `SC_DEVCONTAINER` remote-env marker tells the in-container run to record itself in the manifest (`marker` + container `hostname`) instead of re-orchestrating. The in-container exit code propagates to the caller.

**Fallback — never hard-fails.** If the `devcontainer`/`docker` CLIs are missing, no devcontainer config exists, or `devcontainer up`/`exec` fails for any reason, the run continues on the host and is classified `devcontainer_unavailable` with a `reason` of `no_config | cli_missing | docker_missing | up_failed | exec_failed`. The decision is written to the audit log (`--audit-log`, `type: "devcontainer"` events record the exec path and command) and to the run manifest.

Env knobs: `SC_DEVCONTAINER_AGENT_CMD` overrides the in-container command (default `scc`). `SC_DEVCONTAINER` is set automatically inside the container — do not set it on the host.

Failover contract fields (#425):

- `resolution` — `"completed"` on success; otherwise mirrors `exit_reason`
- `provider` — `provider/model` label of the failover candidate that served the run (the configured model unless the cascade advanced; see `SC_FAILOVER`)
- `terminalResolution` — present on error exits; `"provider_error"` when the provider chain was exhausted (exit 24), `"engine_protocol"` when the chain died on a self-inflicted protocol rejection (malformed `tool_calls[].function.arguments`, #537 — distinct from provider outages), otherwise mapped from the exit taxonomy (`auth_error`, `loop_abort`, `error`)
- `errorClass` — failure class of the terminal candidate (`timeout`, `transport`, `rate_limit`, `server_error`, `auth`, `client`, `engine_protocol`)
- `attempts` — per-candidate attempt log: `[{candidate, attempt, errorClass, retryable, status, error, durationMs}]`

```json
{"v":1,"success":false,"model":"gpt-4o","provider":null,"resolution":"error",
 "terminalResolution":"provider_error","errorClass":"rate_limit",
 "attempts":[{"candidate":"openai/gpt-4o","attempt":4,"errorClass":"rate_limit",
   "retryable":true,"status":429,"error":"API Error 429: rate limited","durationMs":312},
   {"candidate":"anthropic/claude-sonnet-4-6","attempt":4,"errorClass":"rate_limit",
   "retryable":true,"status":429,"error":"API Error 429: rate limited","durationMs":280}],
 "exit_reason":"error", ...}
```

---

## Multi-Model Orchestration (`roles`, #424)

Different phases of a run have different intelligence needs — planning wants the strongest model, mechanical edits can run on a cheap/fast model, and review benefits from a different provider entirely (adversarial diversity). `config.roles` maps each phase role to a `provider/model` alias using the same resolution rules as `SC_FAILOVER` (profile name → known provider → model id on the configured endpoint):

```json
{
  "roles": {
    "planner":  "anthropic/claude-sonnet-4-6",
    "executor": "openai/gpt-4o-mini",
    "reviewer": "nvidia/llama-3.3-70b-instruct"
  }
}
```

**All roles are optional.** When `roles` is present, a headless run expands into a `planner → executor → reviewer` pipeline: the planner inspects the workspace read-only and emits a plan, the executor applies the changes with the full tool set, and the reviewer audits the work read-only and emits a verdict. Absent or invalid role mappings are never fatal — the phase falls back to the run's default model and is listed in `role_fallback`. Without `roles`, the classic single-phase run is preserved unchanged.

Phase policies:

- **planner / reviewer** — read-only: `write_file`/`edit_file`/`memory_write` are dropped from the tool schema and other mutating calls (e.g. a mutating `git` op or `run_shell` command) are rejected at dispatch. Completion guards (self-heal, zero-mutation, livelock) are suppressed — prose plans and verdicts are the correct output.
- **executor** — full tool set and the normal completion guards.

Pin a single phase instead of the whole pipeline with `--role` (or `SC_ROLE`):

```bash
sc chat -yq --role executor "implement issue #42"          # executor phase only
SC_ROLE=reviewer sc chat -yq --output-format json "…"       # reviewer phase only
```

Each phase re-roots the provider chain at its role's candidate — `SC_FAILOVER` still cascades behind it, and a role candidate never forwards the primary model's API key to a different host (same credential isolation as the cascade).

### Reviewer consensus loop (#462)

The reviewer phase is a *judge*: its prompt requires a terminal verdict line — `VERDICT: approve` or `VERDICT: request_changes`. On `request_changes` the reviewer comments are sent back to the executor for a rework round, after which the reviewer re-reviews the updated workspace — bounded by `SC_ROLE_MAX_FIXES` (default `3`; `0` disables the loop, the review still runs once). Reviewer output without a marker falls back to bottom-up prose signal detection; unparseable output defaults to `approve` (`explicit: false` in the manifest) — rework is never forced without affirmative defect evidence.

Review benefits from *provider diversity*: when the reviewer role resolves to the same provider+model as the executor — including both falling back to the default model — the run emits a one-time **stderr** warning (a model grading its own work). It is a warning, not a failure.

A `--role`/`SC_ROLE` pin never loops: the single phase runs once and the reviewer verdict is still parsed into the manifest `review` block.

### Manifest fields

```json
{"v":1,"success":true,"model":"llama3.2","provider":"openai/gpt-4o-mini",
 "phases":[
   {"role":"planner","provider":"anthropic","model":"claude-sonnet-4-6","iterations":3},
   {"role":"executor","provider":"openai","model":"gpt-4o-mini","iterations":11},
   {"role":"executor","provider":"ollama","model":"llama3.2","iterations":2},
   {"role":"reviewer","provider":"ollama","model":"llama3.2","iterations":1}],
 "role_fallback":["reviewer"],
 "tokens":{"byRole":{"planner":{"in":8300,"out":1200},
                     "executor":{"in":41000,"out":5300,"cached":9000},
                     "reviewer":{"in":26000,"out":800}},
           "total":{"in":75300,"out":7300,"cached":9000}},
 "review":{"verdict":"approve","explicit":true,"fix_rounds":1,"max_fixes":3},
 "iterations":17,"exit_reason":"success", ...}
```

- `phases` — append-only segment log: each entry records `role`, serving `provider`/`model`, and completed LLM `iterations`. Phase retries and mid-phase `SC_FAILOVER` cascades **append** entries (above, the executor cascaded to Ollama mid-phase) rather than overwriting — rework rounds and re-reviews append executor/reviewer segments the same way (#462).
- `role_fallback` — roles whose configured mapping was absent or invalid and ran on the default model.
- `tokens.byRole` — input/output (and `cached`, when the provider reports it) attributed per role — `tokens.byRole.reviewer` aggregates usage across the initial review and every re-review; `tokens.total` mirrors `tokens_in`/`tokens_out`. `estimated_cost_usd` prices each role at its serving model.
- `review` — #462 consensus outcome, present when a reviewer phase produced a verdict: `verdict` (`approve`/`request_changes`), `explicit` (false = verdict inferred from prose), `fix_rounds` (executor rework passes consumed), `max_fixes` (the `SC_ROLE_MAX_FIXES` bound).
- `iterations` — total LLM iterations across all phases.

Usage capture: when `stream` is enabled the provider is asked for `stream_options.include_usage`, and a reported `usage` object (streamed or not) supersedes the chars/4 heuristic in the tracker. Providers that don't report usage keep the estimate.

---

## Output Formats

### Normal Mode

```bash
$ sc "what is the current date"
```

**Output:**
```
╔════════════════════════════════════════════════════════════╗
  🤖 SC-Agent CLI
╠════════════════════════════════════════════════════════════╣
  Workspace: D:\git\sc-agent-cli
  Model:     claude-3-5-sonnet-20240620
  Provider:  https://api.anthropic.com/v1
  Storage:   1.2 MB / 1.00 GB (0.1%)
╠════════════════════════════════════════════════════════════╣
╚════════════════════════════════════════════════════════════╝

┌─ Prompt ──────────────────────────────────────────────────┐
│ what is the current date
└───────────────────────────────────────────────────────────┘

┌─ Assistant ───────────────────────────────────────────────┐
Today is June 28, 2026.
└───────────────────────────────────────────────────────────┘
```

### Quiet Mode (`-q`)

```bash
$ sc -q "what is the current date"
```

**Output:**
```
Today is June 28, 2026.
```

---

## Environment Variables

All standard SC-Agent environment variables apply:

```bash
export SC_API_KEY="your-api-key"
export SC_MODEL="gpt-4"
export SC_BASE_URL="https://api.openai.com/v1"

sc "analyze this code"
```

---

## Exit Codes

Batch runs terminate with the documented, machine-consumable contract in
[`docs/exit-codes.md`](exit-codes.md) — `0` success, `1` generic error,
`10`/`11` zero-mutation terminals, `20`–`24` failure classes, `130`/`143`
signal exits. Wrappers should branch on `$?` alone; see the full table and
marker contract there (section "Exit-Code Contract" below for usage).

---

## Best Practices

### ✅ DO:

- Use `-yq` for fully automated scripts
- Set `SC_MAX_ITERATIONS` for long-running tasks
- Validate prompt before passing to `sc`
- Handle exit codes in scripts
- Use quotes around multi-word prompts

### ❌ DON'T:

- Use `-y` in untrusted environments
- Pass sensitive data in prompts (use files instead)
- Run without error handling in production
- Pipe untrusted input directly to `sc`

---

## Automation Examples

### Daily Code Summary

```bash
#!/bin/bash
# Generate daily code summary

DATE=$(date +%Y-%m-%d)
OUTPUT="summary-$DATE.md"

sc -yq "summarize all changes in the last 24 hours" > "$OUTPUT"

echo "Summary saved to $OUTPUT"
```

### Pre-Commit Hook

```bash
#!/bin/bash
# .git/hooks/pre-commit

# Check for TODO comments
todos=$(sc -yq "count TODO comments in staged files")

if [ "$todos" -gt 10 ]; then
  echo "Too many TODOs ($todos). Please address some before committing."
  exit 1
fi
```

### Slack Bot Integration

```javascript
const { exec } = require('child_process');

// Slack command handler
app.command('/analyze', async ({ command, ack, respond }) => {
  await ack();

  const prompt = command.text;
  exec(`sc -yq "${prompt}"`, (error, stdout, stderr) => {
    if (error) {
      respond(`Error: ${stderr}`);
    } else {
      respond(stdout);
    }
  });
});
```

---

## Troubleshooting

### Issue: Prompt not recognized

```bash
$ sc analyze this code
Error: Unknown command 'analyze'
```

**Solution:** Wrap prompt in quotes:
```bash
$ sc "analyze this code"
```

### Issue: Tool requires approval

```bash
$ sc "delete temp files"
⚠️  run_shell requires approval (rm -rf /tmp/*.tmp)
[Waiting for user input...]
```

**Solution:** Use `-y` flag:
```bash
$ sc -y "delete temp files"
```

### Issue: Too much output

```bash
$ sc "analyze entire codebase"
[Hundreds of lines of output...]
```

**Solution:** Use `-q` to suppress decorations:
```bash
$ sc -q "analyze entire codebase" | head -20
```

---

## Comparison: Interactive vs Non-Interactive

| Feature | Interactive Mode | Non-Interactive Mode |
|---------|------------------|---------------------|
| **Invocation** | `sc` | `sc "prompt"` |
| **UI** | Full UI with status bar | Minimal (or none with `-q`) |
| **Approval** | Prompts for each tool | Auto (with `-y`) or one-time |
| **Exit** | User types `exit` | Auto after response |
| **Use Case** | Development, exploration | Automation, scripting |

---

## See Also

- [README.md](../README.md) - Main documentation
- [QUICKSTART.md](../QUICKSTART.md) - Getting started guide
- [permissions.md](permissions.md) - Permission system

---

## Changelog

### v0.3.3 (2026-06-28)
- ✅ Added non-interactive prompt parameter
- ✅ Added `-q, --quiet` flag for minimal output
- ✅ Auto-exit after processing single prompt
- ✅ Compatible with all existing flags (`-y`)

---

## Resuming a Checkpoint

```bash
sc chat -yq --resume latest "CI failed on test X, fix it"
sc chat -yq --resume <sessionId> "continue"
sc chat -yq --resume ~/.sc-agent/checkpoints/<id>.json "…"
```

Restores the checkpoint's conversation history and reuses its session id (checkpoints keep saving under the same id, so remediation runs stay chainable). `--resume` with no value resolves the latest checkpoint for the current workspace.

## Exit-Code Contract (stable, machine-consumable)

Batch runs terminate with a documented exit code — wrappers branch on `$?`
alone. The canonical, normative contract lives in
[`docs/exit-codes.md`](exit-codes.md): every code, its trigger paths, its
stdout/stderr marker, and the failover nuance (HTTP failures — including a
live `401` or `500` — surface as `24` provider-chain-exhausted, not `20`/`21`).

Reserved: 2-9 clean terminals, 12-19 run outcomes (`11` = not-actionable /
blocked, `SCC_NOT_ACTIONABLE`/`SCC_BLOCKED`), 25+ fatal. Codes are stable
across releases and asserted end-to-end by `test/e2e/chat-exit-codes.test.ts`.

```bash
scc chat -yq --max-steps 50 'implement issue #42'
case $? in
  0)  echo "PR-ready changes" ;;
  10) echo "no-op run — check the issue spec" ;;
  21) echo "rotate the provider key" ;;
  22) echo "raise the budget or split the task" ;;
esac
```

## Zero-Mutation Completion Guard

In unattended runs (`-y` / `--permissions unlimited`), a prompt that requests workspace changes must not end its turn having executed zero mutating tools. When the model answers with prose only — a narrated plan, a patch pasted as text, or a premature "done" — the agent blocks the turn completion and re-prompts the model to apply the change via `write_file`/`edit_file`/`git`/`run_shell`.

- **Budget:** `SC_ZERO_MUTATION_REPROMPTS` (default `2`; `0` disables the guard).
- **Worktree check:** the guard also compares git status before/after the run, so writes made through unclassified shell paths still count as mutations and are never re-prompted.
- **No-change verdict honored:** an explicit verdict ("no changes required", "already implemented", "nothing to commit") completes the turn immediately — `SCC_NO_CHANGES` / exit `10` remains the contract for genuine no-op runs.
- **Scope:** only mutation-scoped prompts in unattended mode. Interactive sessions and read-only prompts (summarize, explain, list) complete without re-prompting.
- **Embedded tool-call recovery:** models routed through non-OpenAI-protocol shims (devin/swe-2-class gateways, llama.cpp, Anthropic-style adapters) may deliver invocations as `tool_call`/`invoke`/`function*` markup inside `content` — or as non-canonical wire shapes (non-array/index-less `tool_calls`, legacy `function_call`, `tool_use` content parts). The provider normalizes those payloads and the agent recovers markup calls, so they count as real mutations instead of ending the turn empty (#533).

## Exploration Guard

In the same unattended, mutation-scoped runs, a model can keep calling read tools without ever attempting a change. It trips neither the livelock guard (it does call tools) nor the zero-mutation guard (its turn never ends), and it exhausts `--max-steps` (os-santiago/ai-sdlc#1845). The opt-in exploration guard bounds that:

- **Opt-in:** off unless `SC_EXPLORATION_TURNS` is set to a positive integer K.
- **Steer once:** after K model turns that called tools (a batch of parallel calls is one turn) with no workspace-mutating call and at least two thirds of the tool calls reads, one steer is appended to the last tool result (so the role sequence holds): make the change now, re-reading only the region to edit if earlier results were shortened, or end the turn stating that no change is required, with evidence.
- **Worktree:** after every tool turn, while the guard is armed, a content fingerprint of the worktree (HEAD, status, tracked diff, untracked entries' own sizes, mtimes and ctimes (a symlink is not followed), read with NUL-separated paths) is compared with the run's start. Any difference, even a rewrite of an already modified file or one reverted later, disarms the guard for good. The agent's own audit log is left out (its directory is compared by its listing of names, not its times), so `--audit-log` may point inside the worktree. Files git ignores are not in the fingerprint; before each steer or stop, scc checks the repository root and the directories that held ignored entries at the start and hold them now, then walks the ignored entries (up to 200,000), all root-relative even when scc runs from a subdirectory. Any file or directory created, written or removed since the run started disarms the guard, and so does an entry that cannot be inspected. Without a usable fingerprint (no git repository, no commit yet, git failing) or a walk that cannot finish, the guard stays off.
- **Stop:** if a third of K more tool-calling turns pass still without a mutating call or a worktree change, and no budget is exhausted by the same turn (budgets win, exit `22`), the run ends with `Error: [SC_EXPLORATION_BUDGET] …` and exit `23`. The audit log records `{"type":"guard","guard":"exploration","action":"steer"|"stop","turns","reads"}`; the run summary v2 reports `exitKind: "livelock"` (schema unchanged).
- **Scope:** only exploration before the first change. Any mutating attempt, even a failed edit, turns the guard off for the rest of the run; planner/reviewer phases, interactive sessions and read-only prompts are never guarded. A prompt is read-only when the mutation-intent heuristic does not match, when it opens by asking for an explanation or analysis ("Explain how to fix …"), when it explicitly forbids all changes, or when it says "read-only", "read only" or "solo lectura" anywhere outside a listed descriptive context. Forbidding all changes means "do not"/"don't"/"never"/"without" followed by modify, change, edit, alter, update, delete, create, rewrite, write or touch and then anything, any files, the code, these files, the workspace or the repository; the same after "you must not/should not/cannot/may not" (addressed to the agent, so "the CLI must not change files" in an issue body does not count); "avoid …", "refrain from …" or "leave the code unchanged" as an instruction (at a sentence or line start, or after "and"/"please"/"just"); "don't make any changes" or "without making any changes". The newer forms must cover everything: "you must not modify the code in tests/a.ts", "avoid editing files in vendor/" and "without making changes to the public API" keep an editing task guarded; "no code changes"; or a Spanish global prohibition ("sin modificar archivos", "no modifiques nada", "no hagas cambios", "sin cambios"). Only two descriptive contexts do not count, both needed by ai-sdlc's generation prompt: "toolchain, read-only" (with the comma) and "read only what/the files/…" used as a verb at the start of a clause or after "and"/"to" ("Spend them on the change: read only what you need"; not "Treat this as read only what …" or "read only this time"). Every other mention errs toward read-only, including descriptions such as ai-sdlc's review prompt ("The candidate is mounted read-only."), "the directory is read-only", "the --read-only flag is ignored" or "el modo solo lectura no se respeta"; those only leave the guard off (fail safe), as does requirement text such as "the job should never delete the files" (#664). A partial restriction such as "do not push commits" or "do not modify the tests" keeps an editing task guarded.

## Unattended Git Guard

In unattended runs (`-y` / `--permissions unlimited`) the dedicated `git` tool owns repo state: `run_shell` refuses git-mutating commands (`git checkout --`, `git restore`, `git reset --hard`, `git clean -f`, `git stash`, `git commit`, `git push`, `git pull`, `git rebase`, `git merge`, `git switch`, …) with a refusal routed back to the model. This prevents the model from silently reverting its own edits — e.g. interpreting "do not commit" as `git checkout -- .` — and keeps all repo-state operations on the audited `git` tool (`status`/`diff`/`log`/`show`/`branch`/`add`/`commit`/`format`).

Corollary: the manifest's `files_changed` counts the **real worktree diff** — `git status --porcelain` after the run plus files in commits created during the run — excluding engine artifacts (`--summary-file`, `--output-file`, `--audit-log` paths inside the worktree). A run that reverted all its edits, or only produced session artifacts, reports `files_changed: 0`.

Interactive sessions are unaffected: commands still prompt a human supervisor. To hard-block git mutations in every mode (orchestrators that own git state externally), use `--no-commit` / `permissions.denyGitMutation`.
