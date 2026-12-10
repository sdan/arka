# Arka settings

Run `arka` or `arka ui` to open the terminal dashboard. Its settings apply to the next run. Command-line runs remain available, and `arka --help` lists their flags.

Choose the workspace and settings, then type a task and press Enter to launch it in a new tmux session. `/setup` runs a live checklist of prerequisites, model, and workspace (with one-click fixes or confirmation that everything is ready), `/workspace` sets the target directory (default: current directory), `/scratch` creates a fresh workspace in `~/arka-work`, `/model` searches and picks a model from Pi's registry, `/preset` loads a configuration, `/save` saves the current configuration under a name, `/settings` edits the next run, `/runs` shows live output and watch/stop controls, and `/quit` closes the dashboard. `/start` runs the last task again.

Type `/` for command suggestions with descriptions. Use Up/Down to select, Tab to complete without executing, Enter to open, or Escape to dismiss. Alt+Enter inserts a newline. Up/Down recall submitted tasks while the dashboard stays open; launch failures leave the task in the editor.

Runs default to 90 minutes per Pi session, up to four new sessions, a 360-minute run budget, and no success checker. Each workspace path has its own lineage state under `~/.local/state/arka/workspaces/`; running Arka again on the same workspace continues that lineage with a new invocation budget.

## Run presets

The TUI offers these presets through `/preset` or the Preset setting:

| Preset | Session time | Maximum sessions | Run budget |
|---|---|---|---|
| Quick | 15 minutes | 1 | 15 minutes |
| Standard | 90 minutes | 4 | 360 minutes |
| Long | 90 minutes | 8 | 720 minutes |
| Deep research | 360 minutes | 3 | 1080 minutes (18 hours) |

Quick, Standard, and Long change only the time limits. Deep research also requests `max` thinking and enables Host networking, Advanced web search, and Codemode. Host networking includes Internet, local network, and localhost access. All built-in presets preserve the selected workspace, model, checker, and paths; PRO-LONG recording and retrieval are always enabled. A run can finish earlier when its success criterion is met; handoff and checker overhead can extend elapsed time beyond the run budget.

Use `/save` or **Save as preset** to name your current configuration. Presets are workspace-agnostic: a saved preset stores harness settings only, leaving both the workspace directory and task text separate, and the search API key remains in its own credential file. Changing a saved configuration shows **Custom** until you load or save a matching preset.

Saved presets persist in `~/.config/arka/presets.json`, or `$XDG_CONFIG_HOME/arka/presets.json`. Every launch from the dashboard is also remembered: `/preset` lists your last eight configurations under **Recent**, newest first and one entry per distinct configuration, named from their settings (for example `3×360m · offline · web search`) with when you last used them and the start of that task. Loading one restores its harness settings, never its workspace or task. They live in `~/.local/state/arka/recent-presets.json` (or under `$XDG_STATE_HOME`); a damaged file just means no recents. Names must be unique, including the built-in names. Each TUI opens with the default limits; use `/preset` to load a saved configuration. Command-line runs continue to use their existing flags and defaults.

## Network access

| Tools network | What it permits |
|---|---|
| `none` — default | Agent commands and checker commands have no host/network access. They can work only with workspace files. |
| `host` | Agent commands and checkers use this computer's network: Internet destinations, local network services, and localhost. |

`host` grants unrestricted host network access, not a domain allowlist. Model API calls run in Arka's host process, outside the tools' network sandbox. Advanced web search also runs there when explicitly enabled. Both can work with tools network set to `none`.

```sh
arka -w ~/my-project --sandbox-network host "Fetch the latest spec and update the parser"
```

## Command-line configuration

| Setting | Flag or input | Default / meaning |
|---|---|---|
| Interactive setup | `arka setup` / `/setup` | Interactive checklist showing `✓`/`✗` boxes for every prerequisite, default model, workspace, and optional Exa key — with quick-fix actions or confirmation that you're ready. |
| Diagnostics | `arka doctor` | Non-interactive check of platform, `bwrap` namespace probe, `fd`/`fdfind`, `rg`, `flock`, `tmux`, default model, and workspace safety. |
| YAML run config | `--config FILE` | Load run settings from YAML (paths resolve relative to the YAML file; CLI flags override YAML). |
| Experiment suite | `arka suite FILE` | Run a YAML batch/matrix of trials (`--concurrency`, `--output`, `--foreground`, `--no-sandbox`, `--filter`, `--dry-run`) and write `results.jsonl`, `summary.md`, `report.html`. |
| Regenerate report | `arka report DIR` | Regenerate `summary.md` and `report.html` for a suite output directory or single run `stateDir`. |
| Workspace | `--workspace DIR`, `-w DIR` | Shared workspace edited in place across generations. Current directory by default (refuses `$HOME`, `/`, Arka's dir, and state overlaps). |
| Scratch workspace | `--scratch` | Create and use a fresh workspace directory under `~/arka-work/`. |
| Host execution opt-out | `--no-sandbox` | Run Pi's tools and checks directly on the host without `bubblewrap` (enables macOS and container runs; disables OS tool isolation). |
| Task | Quoted argument or `--task TEXT` | Required to run. The dashboard lets you enter it. |
| Task from a file | `--task-file FILE` | Read the task from this file. |
| Launch mode | `--foreground` | Otherwise start a detached tmux session. Foreground returns the run's final exit code; detached launch reports whether tmux was created. |
| Model | `--model provider/id`, `-m provider/id` | Pi's configured model. With `--base-url`, use the server's model name instead. |
| Thinking | `--thinking LEVEL` | Pi settings; choices: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Pi clamps the request to supported levels; `max` uses the highest supported level. |
| Session work time | `--gen-minutes N` | 90 minutes. Positive numbers, including fractions, are accepted. |
| Session count | `--max-generations N` | Up to four new Pi sessions per invocation. Nonnegative integer; zero starts no sessions. |
| Run budget | `--total-minutes N` | 360 minutes. Controls starting another session; setup, handoff, and checker overhead can extend elapsed time. |
| Tools network | `--sandbox-network none\|host` | `none`; see the network explanation above. |
| Advanced web search | `--web-search` | Off. Uses Exa; loads its saved key automatically, with `EXA_API_KEY` as an override. |
| Success checker | `--check COMMAND` | None. Runs at `done` and after each session; exit code zero means verified success (or prerequisite before an explicit judge). |
| Checker files | `--grader-dir DIR` | None. External checker files are mounted read-only for checker commands. |
| Separate LLM judge | `--judge-model ID` | Optional judge model (`provider/id`, or served name with `--judge-base-url`). Also runs after `--check` passes when both are set. |
| Judge server / key / vision | `--judge-base-url`, `--judge-api-key`, `--judge-context`, `--judge-vision`, `--judge-thinking` | Optional endpoint/settings for a custom OpenAI-compatible judge server (`ARKA_JUDGE_API_KEY` env var also supported). |
| Judge rubric | `--judge-prompt TEXT`, `--judge-prompt-file FILE` | Optional extra judging criteria appended to the reviewer prompt. |
| Additional skills | `--skills DIR` | Built-in PRO-LONG is always loaded. This adds a directory of `<name>/SKILL.md` folders. |
| Batched tool scripts | `--codemode` | Off. Enables Pi's codemode tool for batching ordinary tools. |
| State location | `--state-dir DIR` | `~/.local/state/arka/workspaces/<folder-name>-<path-hash>/`, outside the writable workspace. |
| Custom model server | `--base-url URL` | None. Select an API-compatible server; also supply `--model`. |
| Custom server key | `--api-key KEY` | `ARKA_API_KEY` env var or literal `none` when using `--base-url`. Normal providers use Pi's configured credentials or environment. |
| Custom server context / vision | `--context N`, `--vision` | 131072 tokens and text-only by default for `--base-url` models; pass `--vision` to allow image inputs on multimodal endpoints. |
| Help | `--help`, `-h` | Print usage without starting a run. |

Keep checker and additional skill files outside the writable workspace.

## API keys for the agent

Keys the agent's own commands may use live outside every workspace:

```text
~/.config/arka/agent-env/      (or $XDG_CONFIG_HOME/arka/agent-env/)
  shared.env                   loaded for every run
```

The file holds `NAME=value` lines; `#` comments and blank lines are ignored. Arka passes the keys to the agent's tools as environment variables and tells the agent their names, so a script can use `$HF_TOKEN`. Keep the folder at `700` and the file at `600`.

These keys are **visible to the agent**: it can print them, and with Host networking it could send them anywhere. Add a key only if you accept that, prefer scoped or low-limit keys, and avoid combining keys, Host networking, and web search in one run. Keys Arka uses itself never enter the sandbox: `exa-api-key` (Advanced web search) and model credentials from Pi. Do not keep keys in a workspace `.env`: Arka does not load workspace `.env` files.

## Built-in behavior

- PRO-LONG recording and its retrieval skill are enabled for every headless run. The searchable log appears at `/arka/history/log.jsonl` inside the tools' sandbox. Full Pi transcripts remain at `/harness-history`.
- Handoff generation has a five-minute allowance. Each tool invocation and each checker command has a ten-minute timeout. These are currently code constants rather than CLI settings.
- Arka asks an idle agent to continue up to three times before ending that session as stalled.
- Provider credentials and model defaults come from Pi. Advanced web search reads `~/.config/arka/exa-api-key` automatically, or `$XDG_CONFIG_HOME/arka/exa-api-key` when set. Store only the key in that file and keep its permissions at `600`. An exported `EXA_API_KEY` takes precedence. Arka does not load workspace `.env` files.

The dashboard manages the same detached tmux runs as the CLI. Closing the dashboard leaves those runs active. Attaching opens the run's live Pi coding-agent TUI directly (type + Enter to steer mid-turn, Esc to pause, `/detach` or Ctrl-b d to leave it running in the background); **Steer** and **Stop gracefully** in the dashboard talk to the run over its private Unix control socket without injecting keystrokes.

## YAML configs (`--config` and `arka suite`)

Arka validates YAML configs strictly (unknown keys fail immediately so typos are never ignored). All relative paths inside a YAML file (`workspace`, `task_file`, `state_dir`, `grader_dir`, `skills`, `judge_prompt_file`, `output`) resolve relative to the **YAML file's directory**, so configs stay portable regardless of where you invoke `arka`.

Starter templates live in [examples/run.yaml](examples/run.yaml) and [examples/suite.yaml](examples/suite.yaml).

### Single run: `arka --config run.yaml`

Put any run settings in a YAML file and override individual options on the CLI when needed:

```yaml
# examples/run.yaml
workspace: ../my-project        # or set `scratch: true` for a fresh ~/arka-work/run-... folder
task_file: ./tasks/fix-bug.md   # or inline `task: "..."` (mutually exclusive)

model: anthropic/claude-sonnet-4-6
thinking: high
gen_minutes: 60
max_generations: 4
total_minutes: 240

sandbox: bwrap                  # `bwrap` (default, Linux) or `none` (--no-sandbox for macOS/containers)
sandbox_network: none           # `none` (default) or `host`
check: pytest -q                # optional deterministic grader (exit 0 = passed)

# Optional separate LLM judge (when paired with `check`, both must pass):
judge_model: anthropic/claude-opus-4-6
judge_thinking: medium
judge_prompt: |
  Confirm all edge cases are tested and no unrelated files were modified.
```

```sh
arka --config run.yaml                                   # runs detached in tmux
arka --config run.yaml --foreground                      # run in current terminal
arka --config run.yaml -m openai/gpt-5 --gen-minutes 30  # CLI flags override YAML
```

### Experiment suites: `arka suite experiment.yaml`

Run multiple configurations, task sets, or `tasks × variants` matrices with isolated workspace copies, bounded concurrency, and live + static reporting:

```yaml
# examples/suite.yaml
name: parser-eval
concurrency: 2                  # max simultaneous trials (default: 1)
output: ./runs/parser-eval      # default: ./arka-suites/<name>-<timestamp>
mode: tmux                      # `tmux` (default: monitor live via `arka`) or `headless`
copy_workspace: true            # default: true (each trial gets its own workspace copy + stateDir)
repeat: 1                       # >1 runs pass@k repeats (adds __r1, __r2, ... suffixes)

defaults:
  gen_minutes: 45
  max_generations: 3
  total_minutes: 135
  judge_model: anthropic/claude-opus-4-6

# Option 1: explicit list of trials
runs:
  - name: baseline
    workspace: ./fixtures/repo-a
    task_file: ./tasks/fix-parser.md
    model: anthropic/claude-sonnet-4-6
    check: pytest -q

# Option 2: Cartesian product (tasks x variants) — can be used alone or alongside `runs`
matrix:
  tasks:
    - name: fix-parser
      workspace: ./fixtures/repo-a
      task_file: ./tasks/fix-parser.md
      check: pytest -q
    - name: ui-polish
      workspace: ./fixtures/repo-b
      task: "Fix layout alignment and save a screenshot to out/preview.png."
      judge_prompt: "Inspect out/preview.png with read and verify alignment."
  variants:
    - name: sonnet
      model: anthropic/claude-sonnet-4-6
      thinking: high
    - name: local-vlm
      base_url: http://127.0.0.1:8001/v1
      model: qwen-vl
      api_key_env: LOCAL_VLLM_KEY   # reads $LOCAL_VLLM_KEY without putting secrets in YAML
      vision: true
```

Useful suite commands:

```sh
arka suite experiment.yaml --dry-run                 # validate & list expanded trials without launching
arka suite experiment.yaml --concurrency 4           # override parallelism
arka suite experiment.yaml --filter "local-vlm"      # run only matching trial IDs/names
arka suite experiment.yaml --foreground              # headless child processes (no tmux)
arka suite experiment.yaml --no-sandbox              # host tools (macOS / containers)
arka report ./runs/parser-eval                       # regenerate summary.md & report.html anytime
```

**Layering precedence in suites:** `defaults` → `runs[i]` (or `matrix.tasks[i]` → `matrix.variants[j]`) → CLI flags (`--concurrency`, `--output`, `--foreground`, `--no-sandbox`, `--filter`). Exclusive pairs (`task`/`task_file`, `judge_prompt`/`judge_prompt_file`, `api_key`/`api_key_env`, `judge_api_key`/`judge_api_key_env`) override cleanly across layers.

**Workspace isolation:** `copy_workspace: true` (the default) copies each trial's workspace into `<output>/trials/<id>/workspace` and assigns `<output>/trials/<id>/state` so parallel trials never collide or mutate your fixture repo. If you set `copy_workspace: false` with `concurrency > 1`, Arka refuses to run two concurrent trials on the same workspace.

### Monitoring and suite outputs

- **Live monitoring (`mode: tmux`, default):** open `arka` in another terminal to watch all running trials, preview output, attach straight into any trial's live Pi TUI, steer over the control socket, or stop gracefully. Pressing `Ctrl-C` once on `arka suite` stops launching queued trials, requests graceful handoff-and-stop on active trials, and writes partial reports.
- **Output directory layout:**

```text
<output>/
  suite.json          resolved suite metadata & trial specs (API keys redacted)
  results.jsonl       one JSON record per completed trial (easy to load in jq/pandas/DuckDB)
  summary.md          Markdown scoreboard (+ By Variant rollup table for matrices)
  report.html         self-contained static HTML report (KPIs, pass/fail filters, generation diffs, judge verdicts, tokens & cost)
  trials/<trial-id>/
    workspace/        isolated workspace copy (when copy_workspace: true)
    state/            notebook.jsonl, sessions/*.jsonl, history/log.jsonl, notes/
    run.log           captured stdout/stderr (in headless mode)
```

`arka report <dir>` also works on any single run's `stateDir` (containing `notebook.jsonl`) to generate `summary.md` and `report.html`.

### YAML field reference

#### Run fields (valid in `run.yaml`, `suite.defaults`, `suite.runs[]`, `matrix.tasks[]`, `matrix.variants[]`)

| Key | Type | Default | Description |
|---|---|---|---|
| `workspace` | string | cwd (run) / required (suite) | Workspace directory (resolved relative to YAML file). |
| `scratch` | boolean | `false` | Single-run only: create a fresh workspace under `~/arka-work/` (cannot combine with `workspace`). |
| `task` / `task_file` | string | required | Inline task text or path to a task file (set one, not both). |
| `state_dir` | string | auto | Override host-owned lineage directory (must stay outside `workspace`). |
| `sandbox` | `"bwrap" \| "none"` | `"bwrap"` | Tool boundary (`"none"` = `--no-sandbox` for macOS/containers). |
| `sandbox_network` | `"none" \| "host"` | `"none"` | Tool network access (`"host"` allows internet/LAN/localhost). |
| `model` | string | Pi default | `provider/id` from Pi's registry, or served model name with `base_url`. |
| `base_url` | string | none | OpenAI-compatible endpoint URL (e.g. `http://127.0.0.1:8001/v1`). |
| `api_key` / `api_key_env` | string | none | Key for `base_url`, or name of an env var to read (preferred — never written to logs/reports/argv). |
| `context` | integer | `131072` | Context window for `base_url` models. |
| `vision` | boolean | `false` | Enable image input for `base_url` models (Pi registry models already declare vision support). |
| `thinking` | string | Pi default | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. |
| `check` | string | none | Shell grader command run in the workspace (`exit 0` = passed). |
| `grader_dir` | string | none | Trusted check files mounted read-only for `check` only. |
| `judge_model` | string | same as worker | Separate LLM judge (`provider/id`, or served name with `judge_base_url`). Setting this or `judge_prompt` also runs the judge after `check` passes. |
| `judge_base_url` | string | none | OpenAI-compatible endpoint URL for the judge. |
| `judge_api_key` / `judge_api_key_env` | string | none | Key or env var name for `judge_base_url`. |
| `judge_context` | integer | `131072` | Context window for `judge_base_url` models. |
| `judge_vision` | boolean | `false` | Enable image input for `judge_base_url` models. |
| `judge_thinking` | string | Pi default | Thinking level for the judge model. |
| `judge_prompt` / `judge_prompt_file` | string | none | Extra judging criteria / rubric appended to the judge prompt. |
| `codemode` | boolean | `false` | Enable Pi's `codemode` tool for batched tool scripts. |
| `web_search` | boolean | `false` | Enable Exa web search (requires saved key or `EXA_API_KEY`). |
| `skills` | string | none | Directory of additional `<name>/SKILL.md` skills alongside built-in PRO-LONG. |
| `gen_minutes` | number | `90` | Minutes per generation. |
| `total_minutes` | number | `360` | Total invocation budget (minutes). |
| `max_generations` | integer | `4` | Max new generations for this run. |
| `foreground` | boolean | `false` | Single-run (`run.yaml`) only: run in current terminal instead of detached tmux. |

#### Suite-only fields (top level of `experiment.yaml`)

| Key | Type | Default | Description |
|---|---|---|---|
| `name` | string | YAML filename | Suite label shown in logs and reports. |
| `concurrency` | integer | `1` | Max trials running at once. |
| `output` | string | `./arka-suites/<name>-<ts>` | Output directory for reports and trial dirs. |
| `mode` | `"tmux" \| "headless"` | `"tmux"` | Launch each trial in detached tmux (live monitoring) or as a headless child process. |
| `copy_workspace` | boolean | `true` | Copy each trial's workspace into `<output>/trials/<id>/workspace` (can also override per trial/axis). |
| `repeat` | integer | `1` | Number of repeats per run/matrix cell (can also override per entry in `runs[]`). |
| `defaults` | object | none | Shared run fields inherited by every trial. |
| `runs` | array | none | Explicit named trial entries (`name` + any run fields + optional `copy_workspace`, `repeat`). |
| `matrix` | `{ tasks, variants }` | none | Cartesian product of named `tasks` × named `variants` (each entry has `name` + run fields + optional `copy_workspace`). |
