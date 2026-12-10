# Arka

`arka` is an agent harness for Pi: it runs long tasks as a sequence of fresh Pi sessions in a shared workspace, carrying forward a host-owned notebook of short handoffs rather than the preceding conversation.

The CLI collects the task, validates its settings, and starts one detached tmux session per run. `--foreground` executes the loop directly. The tmux child receives the resolved task and caller environment through a private, one-use launch file; the bootstrap removes that file and imports the CLI in the same process. Only the newly created pane gets `remain-on-exit`, so finished output and startup failures remain visible without changing other tmux sessions.

With no arguments in a terminal, or with `arka ui`, Pi's TUI components provide a small dashboard. It edits settings for the next run and calls the same tmux launcher. Its run list reads tmux state, supports attach/switch-client, and sends one graceful interrupt after rechecking the selected pane's identity. Closing the dashboard does not stop background runs.

The headless CLI runs agent file and shell operations inside Linux bubblewrap. The notebook and verification policy belong to the host controller.

## Control flow

```text
CLI → resolve workspace, limits, model, and operator policy
    → prepare external state → acquire writer lock
    → sandbox preflight (failure stops the run)
    → fresh Pi session → bounded work (operator may steer; `done` is verified at once) → handoff → isolated check → append record
    → repeat until verified, reviewed, blocked, interrupted, or budget exhausted
```

`done` is the model's claim, and it is verified before the generation ends (see Goal mode). A successful `--check` is an independent verdict; without one, a read-only reviewer's acceptance is the best available. The CLI prints `VERIFIED` or `REVIEWED (no check)` accordingly. A verifier's quality still depends on what it checks.

## Modules

| Module | Responsibility |
|---|---|
| `src/cli.ts` | Parse operator flags, `doctor`, `--config` YAML, `suite`, `report`, and task; run upfront preflight before launching tmux. |
| `src/preflight.ts` | Shared workspace safety checks, scratch workspace creation, `fd`/`fdfind` + `rg` + `bwrap` namespace probing, default-model check, and `arka doctor`. |
| `src/config.ts` | TypeBox-validated YAML loader for single runs (`--config`) and matrix/batch experiment suites (`arka suite`). |
| `src/suite.ts` | Bounded-concurrency suite orchestrator with workspace copy isolation, tmux or headless execution, and graceful abort. |
| `src/report.ts` | Token/cost extractor from Pi session logs plus `results.jsonl`, `summary.md`, and self-contained HTML-escaped `report.html` writer. |
| `src/limits.ts` | Default generation/budget limits and validation. |
| `src/tui.ts` | Workspace/task/settings menus and tmux run controls, using Pi's terminal components. |
| `src/presets.ts` | Built-in time presets and named workspace-agnostic configurations saved outside workspaces. |
| `src/tmux.ts`, `src/tmux-run.ts` | Start a detached run, preserve its caller environment, and retain the finished pane. A run writes its workspace, control socket, task, session progress, and outcome as tmux pane options (`@arka-*`), which the run list reads in one `list-panes` call. |
| `src/harness.ts` | `AgentSessionRuntime` generation loop, work timer, terminal provider errors, handoff, checks, and crash recovery. |
| `src/live-tui.ts` | Mounts Pi's native `InteractiveMode` onto the live `AgentSessionRuntime`, keeps `!` bash sandboxed, guards generation switches and handoffs, and adds `/detach`, `/continue`, and `/arka`. |
| `src/control.ts` | Live operator steering, pause/resume queue, graceful stop, and private Unix-domain control socket for dashboard IPC. |
| `src/prolong.ts` | Bundled PRO-LONG recorder, loaded as an explicit Pi extension; session IDs and append-only history. |
| `src/sandbox.ts` | OS boundary, tool dispatch, cancellation, serialized file mutations, and isolated check execution. |
| `src/sandbox-worker.ts` | Execute one existing Pi built-in tool inside the boundary; return structured results. |
| `src/state.ts` | External lineage paths and kernel-backed per-lineage writer locking. |
| `src/notebook.ts` | Load, validate, recover, append, and render generation records. |
| `src/extension.ts` | Host-controlled `note`, `done`, `blocked`, and inert `end_handoff` tools. |
| `src/review.ts` | The reviewer / LLM judge: a read-only Pi session (same model by default, or `--judge-model` + optional `--judge-prompt`) that judges `done` claims (including reading images when vision-capable). |
| `src/prompts.ts` | Generation brief, continuation request, review prompt, and handoff request. |
| `src/model.ts` | Pi model registry or explicit OpenAI-compatible endpoints (worker and optional judge, with `--vision` support). |
| `src/web-search.ts` | Advanced web search through Exa, with bounded highlights. |
| `src/credentials.ts` | Host-side search key and shared agent environment keys from Arka's private configuration. |
| `src/pi-extension.ts` | Interactive notebook commands and real session replacement. See the separate scope below. |

## Headless isolation

The default sandboxed CLI requires Linux, `bubblewrap`, `fd-find` (or `fd`), and `ripgrep`. It reuses Pi's native implementations of **read, write, edit, bash, grep, find, and ls** inside a restricted worker. There is no implicit fallback when `bubblewrap` fails; operators on macOS, containers without unprivileged user namespaces, or dedicated boxes can explicitly opt into host tool execution via `--no-sandbox` (`sandbox: none` in YAML). File writes and edits are serialized in both modes so concurrent tool calls do not overwrite one another.

Each worker gets:

- The selected workspace at its canonical host pathname, writable.
- Read-only system binaries/libraries, the Node binary, and the installed Pi dependencies.
- A private temporary directory shared across that generation's tool calls, then cleared before the next generation.
- Read-only prior Pi transcripts at `/harness-history` for targeted lookup.
- Read-only PRO-LONG memory at `/arka/history/log.jsonl`, plus the built-in retrieval skill `history` at `skills/history/SKILL.md` under the Arka installation.
- Explicit `--skills` files read-only, when configured.

The rest of the host home and harness state are not mounted. The workspace's project `.pi` path is masked with an empty read-only mount. Host environment variables are not passed into tool processes. The only exception is the keys you list in `~/.config/arka/agent-env/shared.env`: bwrap is spawned with exactly those as its environment (never as command-line flags, which `ps` would show), so the agent can read and use them by design. The worker has separate process, user, mount, and network namespaces; cancellation kills its process group and descendants. Detached jobs cannot outlive their tool invocation; long-running work must remain attached. This uses [bubblewrap's OS boundary](https://github.com/containers/bubblewrap), not filename guards.

Tool network access defaults to **none**. `--sandbox-network host` deliberately grants unrestricted host networking; it is not a domain allowlist. Model-provider requests remain in the host controller. `--web-search` separately grants the host-controlled Exa tool access to that service.

Workspace settings, discovered executable extensions, MCP, ambient context files, and prompt templates do not configure headless generations. Model and thinking defaults are read from trusted user settings; task-specific constraints belong in the task or explicit skills. Arka loads its inline tools, PRO-LONG recorder and retrieval skill, and explicitly enabled codemode/search or additional skills. Codemode calls the same sandboxed file tools.

**Checks also run in a restricted process.** `--grader-dir` exposes trusted grading code read-only to the check process, but never to agent tools. The host controller owns the check command and records the result. A check that imports or executes submitted code therefore does not run that code directly on the host.

This is tool-process isolation, not a VM or resource-quota system. Files already inside the mounted workspace and published transcript history are readable; neither is a secret store. Writable mounted files can affect any pre-existing hard-link aliases. Host networking can reach exposed host services when explicitly enabled. These are limits of the access granted, not permissions the model may change through workspace configuration.

## State and resume

The default state directory is:

```text
~/.local/state/arka/
  workspaces/<folder-name>-<canonical-path-hash>/
    notebook.jsonl          completed generation records
    history/log.jsonl       PRO-LONG events across sessions; visible at /arka/history/log.jsonl
    notes/gen-N.txt         immediate working notes
    sessions/*.jsonl        full Pi transcripts
    writer.lock             kernel lock; PID is diagnostic only
```

`--state-dir` selects another directory outside the workspace; Arka refuses one that is, or resolves through a symlink to, a path inside it.

The Linux `flock` lock is retained by a parent-owned file descriptor. A crashed process releases it automatically; a leftover lock file does not block resume. Headless runs hold the lock for the lineage; interactive notebook operations acquire it around state access.

`loadNotebook()` preserves valid records before an interrupted final append and saves the incomplete fragment in a private `.partial-<uuid>` file. It repairs the log atomically. Invalid complete records or interior corruption are errors. Appends are flushed, and a valid final record without a newline gets a separator before another record is written.

A notes file without a completed record is recovered as a `crashed` generation on headless resume. Provider failures that arrive as terminal assistant events are recorded as `error`, with details, and do not trigger the idle continuation loop. A successful SDK retry is not mistaken for an unresolved earlier error.

## Notebook policy

`renderNotebook()` is used by every headless generation and by the interactive extension. It formats all completed records: handoff summary, ending reason, check or review result, unverified done claim, a bounded tail of failed-check output, the reviewer's rejection, and any blocker. It does not inject complete transcripts.

Keeping the full handoff history is intentional until task comparisons establish a better selection policy. Raw histories remain available for evaluating future policies; no extra summarizer or speculative memory system is added.

## Live Pi TUI and Steering

Each interactive TTY/tmux run mounts Pi's native `InteractiveMode` (`src/live-tui.ts`) directly onto the run's live `AgentSessionRuntime` via `InteractiveMode.init()` (leaving Arka's generation loop in charge of prompts, timers, verification, and `runtime.newSession()`). Attaching to the tmux session opens Pi's real coding-agent TUI with live streaming, tool diffs, thinking toggles, sandboxed `!` bash (`user_bash` → `ToolSandbox.shell`), `--base-url` models, and `codemode` all active in-process.

Every run also listens on a private Unix-domain control socket (`@arka-control`, mode `0600` inside a `0700` temp directory) owned by `RunControl` (`src/control.ts`). The dashboard's **Steer** and **Stop gracefully** actions send JSON commands (`steer`, `follow_up`, `stop`, `status`) directly over this socket instead of injecting tmux keystrokes.

| When operator input arrives | Delivery |
|---|---|
| Typing + Enter in Pi TUI while streaming | Pi's native `session.prompt(text, { streamingBehavior: "steer" })` (Alt+Enter queues `followUp`) |
| Dashboard **Steer** over control socket while streaming | `session.steer()` directly on the live session |
| Pressing **Esc** in Pi TUI while streaming | Aborts the active turn and pauses the autonomous loop until the operator sends a message or runs `/continue` |
| Between turns or while verifying `done` | Captured in `RunControl`, becomes the next prompt, and clears any earlier `done` claim, accepted review, or blocker |
| During handoff or startup | Intercepted by the `input` hook / detached `RunControl`, held, and added to the next generation's first prompt (`withOperatorMessage`) |
| After the last session | Logged as not delivered |

`arkaTuiExtension` refuses manual `/new`, `/resume`, `/fork`, and `/clone` while allowing Arka's own `runtime.newSession()` generation transitions (which automatically rebind `InteractiveMode` to generation N+1). `/detach` runs `tmux detach-client`, and `/quit`, Ctrl-D, or double Ctrl-C routes into Arka's graceful handoff-and-stop flow instead of exiting abruptly. Non-TTY runs skip `InteractiveMode` and emit plain timestamped logs.

## Goal mode

Arka is goal mode by construction: the task is the goal, the work loop keeps the agent going, and a session ends only when time runs out, it stalls, or a claim survives verification. What other goal modes do with one long, compacted conversation (Codex `/goal`, Claude Code `/goal`, the Pi extensions pi-goal-x and pi-goal), Arka does with fresh sessions and a notebook. Two parts make it trustworthy:

**Verify `done` when it is claimed (`verifyDone` in harness.ts).** The agent's `done` ends its turn; before the session ends, the claim is checked:

| Run has | Verifier | On failure |
|---|---|---|
| `--check` only | the check command, in its isolated process | its output tail is the agent's next prompt (`rejectedPrompt`) |
| no `--check` | `reviewClaim()`: a fresh read-only session (`read ls find grep verdict` only) on the worker's model or `--judge-model` | its findings are the agent's next prompt |
| `--check` + `--judge-model` / `--judge-prompt` | `--check` runs first; once it exits 0, `reviewClaim()` inspects the workspace against the task and rubric | failure output or judge findings become the agent's next prompt; both must pass to finish |

After `MAX_REJECTIONS` (2) failures the session ends anyway: a fresh agent with the findings in its notebook is likelier to break a pattern than one arguing with the same evidence. A passing check at `done` is reused as the generation's verdict (the handoff cannot change files); any further work invalidates it. An unfinished review (timeout, provider error, no `verdict` call) is a rejection, never a pass. The reviewer gets no write, edit, or bash tool at all (`sandbox.extension(only)` registers only the read-only ones), so it cannot repair the work it judges, and text planted in the workspace cannot make it run anything. The agent's claim reaches it fenced as `<claim>` data.

**Stop on a real blocker (`blocked` tool).** The agent reports what it needs and what it tried; the generation ends with `endReason: "blocked"` and the run stops with `stopReason: "blocked"` instead of spending its remaining sessions. The record keeps `blocked: { need, tried }`, the pane prints `Needs you:`, and the next session (after the operator resolves it and resumes on the same workspace) sees it in the notebook. The prompt reserves it for missing external resources, access, or decisions only the operator has; unlike Codex/pi-goal there is no turn-count gate, because a premature `blocked` costs one restart, while burning sessions on a hard external wall costs hours.

Not adopted: token budgets (wall-clock limits already bound a run), `/goal` commands (a run is the goal; steering covers edits), and task trees (notes and the notebook cover them).

## Interactive Pi extension

```bash
cd ~/my-project
pi --extension ~/arka/src/pi-extension.ts
```

This standalone extension manages the notebook and session lifecycle; **it does not sandbox the surrounding Pi process or its tools**. Use the headless `arka` CLI for the isolation described above. Other Pi extensions remain the operator's responsibility.

`/arka-handoff` requests a summary and temporarily leaves only the inert handoff tool active. `/arka-record` waits for that requested reply, saves it during a successful `ctx.newSession()` transition, and creates a fresh Pi session. Ordinary work replies, failed/unfinished handoffs, and handoffs followed by more work are not recorded. A cancelled reset writes no record and restores the work tools. `/arka-notebook` and `/arka-status` inspect state. The actual session working directory is used.

## Run and verify

```bash
sudo apt-get install bubblewrap fd-find ripgrep
npm install
npm test
npm run typecheck

# Use the model selected in trusted Pi settings, or add -m provider/model.
# Keep the verifier code in a separate directory.
arka -w ~/my-project --grader-dir ~/graders \
  --check 'python3 -I /path/to/graders/grade.py' 'Complete the task and verify it'

# Explicitly permit networking when the task needs it:
arka -w ~/my-project --sandbox-network host 'Fetch the docs and update the implementation'
```

Tests use scripted local models and temporary workspaces. They cover generation timeout/handoff, codemode routing, skill isolation, mocked search, provider-error events, interactive cancellation and actual SDK session replacement, notebook recovery, state locking, all seven sandboxed tools, symlink confinement, read-only history, network policy, concurrent edits, and descendant cancellation.

No live-model quality benchmark is part of these checks. Existing long-running clients do not acquire new behavior until relaunched. `totalMs` remains a generation-admission budget: setup, handoff, and verification can extend elapsed wall time; records include check completion in `endedAt`.
