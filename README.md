# Arka

Agent harness for Pi: timed agent generations with notebook handoffs, read-only verification, and bubblewrap tool isolation.

Run `arka` to open the terminal dashboard: choose a workspace and settings, then type a task and press Enter to start a run. The run list lets you watch, steer, or stop existing runs. You can also launch from the command line:

```sh
arka setup                                                    # interactive checklist & quick-fix setup
arka doctor                                                   # non-interactive prerequisite check
arka "Summarize the test failures and fix the regression"
arka -w ~/my-project "Implement the parser and add unit tests"
arka --scratch "Prototype the CLI tool"                       # creates a fresh workspace in ~/arka-work
arka -w ~/my-project --task-file TASK.md
arka --config run.yaml
arka suite experiment.yaml
```

The console uses [Pi's terminal components](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/tui.md), with a task prompt and slash commands inspired by [OpenCode](https://opencode.ai/docs/tui/). Type a task and press Enter to launch it in tmux. Use `/setup` to verify prerequisites and configure a default model or scratch workspace, `/workspace` to change the target directory, `/scratch` to create a fresh scratch workspace in `~/arka-work`, `/model` to search and pick from Pi's model registry, `/settings` for run options, `/preset` for saved configurations, and `/runs` to preview output, attach, steer, or stop. `/quit` closes the console while background runs continue. If launched from an unusable directory such as `$HOME`, or if prerequisites/model aren't configured yet, the console warns immediately and points you to `/setup`.

Type `/` to see commands and descriptions. Arrow keys select a suggestion, Tab completes it, Enter opens it, and Escape dismisses the menu. Alt+Enter adds a line to your task; pasting preserves multiple lines. Up/Down recall submitted tasks while this UI stays open. `/start` can run the last task again. If launch fails, your task remains in the editor.

The run list shows the newest run first: its start time and workspace label, status, progress (`session 2/4`), elapsed time, and task. Runs that stopped unsolved say why: **Blocked · needs you**, **Out of time**, **Out of sessions**, or **Stopped**. Every log line in a run's pane starts with the local time.

Completed runs show **Verified** when their checker passed, or **Reviewed** when a reviewer accepted the agent's work on a run without a checker. Runs from older Arka versions may show **Claimed done**: the agent's word only. Open a run to read its saved completion message; **Full summary** lets you scroll longer messages. If no matching result is available, Arka keeps the exit code and recorded output.

Use `/preset` for **Quick** (one 15-minute session), **Standard** (four 90-minute sessions), or **Long** (eight 90-minute sessions). These change the time limits while keeping your selected workspace and other settings. **Deep research** allows three 360-minute sessions with an 18-hour run budget, requests maximum thinking, and enables Host networking, Advanced web search, and Codemode. It keeps your selected workspace, model, and checker. PRO-LONG is always enabled.

`/save` stores your current configuration under a name (model, limits, network, search, and checker settings); workspace and task stay separate. Load it later with `/preset`. Named presets live in `~/.config/arka/presets.json` (or under `XDG_CONFIG_HOME`). `arka ui` opens the console explicitly.

Arka starts the task in a new **detached tmux session** running Pi's native coding-agent TUI, and returns your terminal. It prints the exact command to attach, such as `tmux attach -t arka-my-project-a1b2c3d4`. One tmux session holds the whole run, including all of its fresh Pi sessions.

- Attach (live Pi TUI): use the printed `tmux attach` command (or **Watch in tmux** in the dashboard). `tmux ls` lists sessions.
- Steer natively: once attached, type in Pi's editor and press **Enter** to steer mid-turn (or **Alt+Enter** for a follow-up) without interrupting or restarting the session. Press **Esc** to pause an active turn so you can type a correction; `/continue` resumes autonomously. `!cmd` runs inside the same bubblewrap sandbox. From the dashboard, **Steer** sends a message over the run's private Unix control socket without attaching.
- Detach and keep working: run `/detach` or press **Ctrl-b**, then **d**. You can close your terminal after detaching.
- Stop gracefully: run `/quit`, press **Ctrl-D**, or press **Ctrl-C** twice (or use **Stop gracefully** in the dashboard); Arka writes its handoff before stopping. Requesting stop a second time exits immediately.
- Finished output stays in its tmux pane. Remove a finished session with `tmux kill-session -t SESSION_NAME`.
- Use `--foreground` to keep the run in your current terminal and receive its final exit status directly.

Arka drives Pi's `AgentSessionRuntime` from code: it sends the task, nudges the agent when it stalls, verifies `done`, writes the handoff, and swaps to a fresh Pi session (`runtime.newSession()`) for the next generation while keeping Pi's live TUI attached across generations. Non-TTY runs fall back to plain timestamped log output. A successful launch means tmux was created; attach or open the dashboard to inspect progress or startup errors.

## Workspaces and generations

Arka works directly in the selected workspace (`--workspace DIR`, `-w DIR`, or the current working directory). Every generation of a run shares that directory; after each generation, the agent writes a short handoff and a fresh Pi session continues in the same workspace with its notebook. A generation is one agent session.

Re-running Arka on the same workspace continues its notebook and history lineage. A kernel-backed lock allows one writer per lineage at a time.

```text
arka/
  src/              the generation harness, sandbox, CLI, TUI, and Pi extension
  skills/history/   built-in instructions for searching saved history (PRO-LONG's retrieval skill)
  test/
```

Default run limits in `src/limits.ts`:

```ts
minutesPerGeneration: 90,
maxGenerations: 4,
totalMinutes: 360,
```

This allows up to four new agent sessions per invocation. The run stops early when a check passes, or, with no check configured, when a reviewer accepts the agent's `done`. It also stops when the agent reports it is blocked (below). The total budget controls starting another generation; setup, handoff, and checker time can extend elapsed time. Override limits for one run:

```sh
arka -w ~/my-project --gen-minutes 30 --max-generations 3 --total-minutes 90 "your task"
```

The checker is optional and task-specific. It runs when the agent calls `done`, and again when a generation ends without one: exit 0 stops as `VERIFIED`. A failure at `done` sends the output back to the same agent to fix; after two failures, or at the end of a generation, a failure starts another generation if budget remains. Supply `--grader-dir /path/to/checks --check 'python3 -I /path/to/checks/check.py'` for one run. Without a checker, a reviewer verifies each `done`: a fresh session that can only read the workspace (`read`, `ls`, `find`, `grep`, including images when using a vision-capable model) and must accept or list what is missing. Its findings go back to the agent the same way, and acceptance is labeled `REVIEWED`.

You can also assign a **separate LLM judge** (`--judge-model provider/id`, optional `--judge-thinking`, `--judge-base-url`, `--judge-vision`, and `--judge-prompt` / `--judge-prompt-file`). When `--judge-model` or `--judge-prompt` is set alongside `--check`, the check must exit 0 *and* the judge must accept. For custom OpenAI-compatible VLM servers (`--base-url`), pass `--vision` (or `--judge-vision`) so image attachments from `read` are sent to the model.

## YAML configs and experiment suites

Run a single configured job with `arka --config run.yaml` (any explicit CLI flags override values from the YAML), or run a batch/matrix experiment programmatically with `arka suite experiment.yaml`:

```yaml
name: parser-eval
concurrency: 2
output: ./runs/parser-eval

defaults:
  gen_minutes: 60
  max_generations: 4
  judge_model: anthropic/claude-opus-4-6

matrix:
  tasks:
    - name: fix-parser
      workspace: ./fixtures/repo-a
      task_file: ./tasks/fix-parser.md
      check: pytest -q
  variants:
    - name: sonnet
      model: anthropic/claude-sonnet-4-6
    - name: local-vlm
      base_url: http://127.0.0.1:8001/v1
      model: qwen-vl
      vision: true
```

Each trial gets an isolated workspace copy (`copy_workspace: true` by default) and its own `stateDir`. By default (`mode: tmux`), trials launch as detached tmux runs so `arka` (the dashboard) monitors them live and lets you attach, steer, or stop any trial mid-suite; use `--foreground` (or `mode: headless`) for direct child processes without tmux, and `--dry-run` to preview expanded trials. As trials finish, Arka writes `results.jsonl`, `summary.md`, and a self-contained static `report.html` into the suite output directory. Regenerate reports anytime with `arka report DIR`. See [YAML configs and field reference](CONFIGURATION.md#yaml-configs---config-and-arka-suite) and starter templates in [examples/run.yaml](examples/run.yaml) and [examples/suite.yaml](examples/suite.yaml).

### When the agent needs you

If the agent cannot continue without you (missing external resources, access it lacks, or a decision only you can make), it calls `blocked` with what it needs and what it tried. The run stops after that session's handoff instead of spending its remaining sessions on the same wall; the run list shows **Blocked · needs you**, and the pane ends with `Needs you:` and the request. Resolve the blocker, then run Arka on the same workspace again; the next session reads the blocker in its notebook. While a run is still live, a steering message cancels a pending blocker the same way it reopens a `done`.

## History (PRO-LONG)

Every Arka run loads [PRO-LONG](https://github.com/alexisfox7/PRO-LONG)'s recorder and retrieval skill. The recorder saves messages, tool calls, results, and session boundaries in a separate log for each workspace lineage. The agent can search it at `/arka/history/log.jsonl`; the built-in `history` skill (`skills/history/SKILL.md`) explains how. The log survives fresh sessions and context compaction. No extra flag or project installation is needed.

The log is stored under the lineage's state directory at `history/log.jsonl` and is read-only to agent tools. Full Pi transcripts remain searchable at `/harness-history`. Short notebook handoffs still guide each new session. Additional skills can be supplied with `--skills DIR`.

The small PRO-LONG recorder and skill are bundled from upstream commit `9d2f2d46fea8759ed494ce5b0166c7004a2e97c4`, with its MIT license. Arka adapts the paths, includes Pi session IDs, and omits repeated output from direct history lookups so searches do not copy the log back into itself. Original Pi transcripts remain complete.

## Isolation and credentials

Agent tools have the full selected workspace and no network by default. `--sandbox-network host` lets their commands use this computer's network, including Internet destinations, local network services, and localhost. Model API calls happen outside that tool sandbox. Advanced web search is separate: enable it in settings or with `--web-search`. Arka automatically reads its key from `~/.config/arka/exa-api-key`; an exported `EXA_API_KEY` takes precedence. The saved file contains only the key and should have permissions `600`. Arka honors `XDG_CONFIG_HOME` and does not load workspace `.env` files. API keys you want the agent's own commands to use go in `~/.config/arka/agent-env/shared.env`; see [CONFIGURATION.md](CONFIGURATION.md#api-keys-for-the-agent).

Default sandboxed runs require Linux `bubblewrap`, `fd-find`/`fd`, and `ripgrep`, plus `tmux` for detached launches. Arka verifies these (including a bubblewrap namespace probe, workspace safety, and model configuration) before creating a tmux session, and `arka doctor` runs the full checklist on demand. On macOS, Docker containers without user namespaces, or dedicated boxes where you don't want `bubblewrap`, pass `--no-sandbox` (or `sandbox: none` in YAML) to run Pi's tools directly on the host. Notebooks and transcripts live under `~/.local/state/arka/`, outside every workspace.

See [all settings](CONFIGURATION.md), or use `arka --help`. See [ARCHITECTURAL.md](ARCHITECTURAL.md) for the loop and runtime details.
