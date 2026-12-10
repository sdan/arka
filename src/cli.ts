#!/usr/bin/env node
/** Command-line entry point: parse flags, resolve the model, run the lineage, print the outcome. */
import { readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { type HarnessConfig, runHarness } from "./harness.ts";
import { DEFAULT_LIMITS, resolveRunLimits } from "./limits.ts";
import { resolveModel } from "./model.ts";
import { workspaceStateDir } from "./state.ts";
import { foregroundArgs, labelArkaPane, launchInTmux } from "./tmux.ts";
import { getExaApiKey, loadAgentEnv } from "./credentials.ts";
import { formatRunResult } from "./run-result.ts";
import { type OperatorSessionRequest, runOperatorSession } from "./dropin.ts";
import { Steering } from "./steering.ts";

const USAGE = `arka: agent harness for Pi (timed agent generations with notebook handoffs)

usage: arka                              open the dashboard
       arka ui                           open the dashboard explicitly
       arka "<task>"                     run in the current directory
       arka -w DIR "<task>"              run in DIR
       arka --task-file TASK.md          run a task from a file

Runs start detached in a new tmux session; Arka prints the command to attach.

      --foreground         run in this terminal instead of starting tmux
      --task TEXT          explicit task text (also accepted as a quoted argument)
      --task-file FILE     read the task from a file
  -w, --workspace DIR      shared workspace for every generation, edited in place (default: cwd)
      --state-dir DIR      host-owned lineage directory (default: ~/.local/state/arka/workspaces/...)
      --sandbox-network MODE  none (default) or host (explicit unrestricted network access)
      --grader-dir DIR     trusted check files, mounted read-only for checks only
  -m, --model ID           provider/id from Pi's registry, or the served name with --base-url
      --base-url URL       OpenAI-compatible server, e.g. http://127.0.0.1:8001/v1
      --api-key KEY        key for --base-url (default: none)
      --context N          context window for --base-url models (default: 131072)
      --thinking LEVEL     off|minimal|low|medium|high|xhigh|max (default: Pi settings)
                           (max uses the highest level supported by the selected model)
      --check CMD          grader run in the workspace after each generation, exit 0 = solved
                           (keep the grader's files outside the workspace: the agent can edit them)
      --codemode           add Pi's codemode tool: scripts that batch and filter tool calls (off by default)
      --web-search         enable advanced web search; uses Arka's saved key or EXA_API_KEY
      --skills DIR         additional skills alongside built-in PRO-LONG: <name>/SKILL.md directories
                           (keep it outside the workspace, or the agent can rewrite them)
      --gen-minutes N      override minutes per generation (default: 90)
      --total-minutes N    override invocation time budget (default: 360)
      --max-generations N  override new generations this invocation (default: 4)

Tools require Linux bubblewrap; sandbox setup failures stop the run. Host credentials are not inherited.
State lives outside the workspace. Re-running the same workspace continues its lineage.`;

// Pi clamps a requested thinking level to the selected model's supported levels.
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const { values: flags, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		workspace: { type: "string", short: "w" },
		foreground: { type: "boolean", default: false },
		task: { type: "string" },
		"state-dir": { type: "string" },
		"sandbox-network": { type: "string", default: "none" },
		"grader-dir": { type: "string" },
		model: { type: "string", short: "m" },
		"base-url": { type: "string" },
		"api-key": { type: "string" },
		context: { type: "string", default: "131072" },
		thinking: { type: "string" },
		check: { type: "string" },
		codemode: { type: "boolean", default: false },
		"web-search": { type: "boolean", default: false },
		skills: { type: "string" },
		"task-file": { type: "string" },
		"gen-minutes": { type: "string" },
		"total-minutes": { type: "string" },
		"max-generations": { type: "string" },
		help: { type: "boolean", short: "h" },
	},
});

if (flags.help) {
	console.log(USAGE);
	process.exit(0);
}
const explicitUi = positionals.length === 1 && positionals[0] === "ui" && flags.task === undefined && !flags["task-file"];
if (explicitUi || (process.argv.length === 2 && process.stdin.isTTY && process.stdout.isTTY)) {
	if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Arka's dashboard needs a terminal. Pass a task for command-line runs.");
	const { openArkaTui } = await import("./tui.ts");
	await openArkaTui({ workspace: flags.workspace ? resolve(flags.workspace) : undefined });
	process.exit(0);
}

let task = flags.task ?? (flags["task-file"] ? readFileSync(flags["task-file"], "utf8") : positionals.join(" "));
if (!task.trim() && process.stdin.isTTY && process.stdout.isTTY && !flags["task-file"] && flags.task === undefined) {
	const input = createInterface({ input: process.stdin, output: process.stdout });
	try { task = (await input.question("Task: ")).trim(); } finally { input.close(); }
}
if (!task.trim()) {
	console.log(USAGE);
	process.exit(flags["task-file"] || flags.task !== undefined ? 2 : 0);
}
const thinking = flags.thinking as (typeof THINKING_LEVELS)[number] | undefined;
if (thinking && !THINKING_LEVELS.includes(thinking)) throw new Error(`--thinking must be one of ${THINKING_LEVELS.join("|")}`);

const limits = resolveRunLimits(DEFAULT_LIMITS, {
	minutesPerGeneration: flags["gen-minutes"],
	totalMinutes: flags["total-minutes"],
	maxGenerations: flags["max-generations"],
});
const checkCommand = flags.check;
const graderDir = flags["grader-dir"];
const workspace = resolve(flags.workspace ?? process.cwd());
if (!statSync(workspace, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Workspace does not exist: ${workspace}`);
const network = flags["sandbox-network"];
if (network !== "none" && network !== "host") throw new Error("--sandbox-network must be none or host");

const exaApiKey = flags["web-search"] ? getExaApiKey() : undefined;
if (flags["web-search"] && !exaApiKey) throw new Error("Advanced web search needs a key in ~/.config/arka/exa-api-key or EXA_API_KEY.");
const skillsDir = flags.skills ? resolve(flags.skills) : undefined;
if (skillsDir && !statSync(skillsDir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`--skills: not a directory: ${skillsDir}`);

if (!flags.foreground) {
	const name = launchInTmux({
		label: basename(workspace), cwd: process.cwd(),
		argv: [fileURLToPath(import.meta.url), ...foregroundArgs({ ...flags, workspace }, task)],
	});
	console.log(`Created tmux session: ${name}`);
	console.log(`Watch: tmux attach -t ${name}`);
	console.log("Detach and keep running: Ctrl-b, then d. Stop from the attached session: Ctrl-C.");
	console.log("Finished output stays in tmux. This confirms launch; check the pane for progress or startup errors.");
	process.exit(0);
}

// Every log line starts with the local time, so the pane reads as a log and a slow step is visibly in progress.
const pad = (n: number) => String(n).padStart(2, "0");
const log = (line: string) => {
	const now = new Date();
	console.error(`${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())} ${line}`);
};
const userTask = task;
// Shown by the dashboard's run list (no-op outside tmux).
labelArkaPane({ workspace, task: userTask, maxGenerations: limits.maxGenerations });
// Keys you chose to give the agent. Tell it the names; the values are only in its environment.
const agentEnv = loadAgentEnv();
const keyNames = Object.keys(agentEnv);
if (keyNames.length) task = `${task}\n\nAPI keys available to your commands as environment variables: ${keyNames.join(", ")}.`;
// Keep the search key in the host-side tool closure, outside the agent's tool environment.
delete process.env.EXA_API_KEY;

// First Ctrl-C: let the current generation write its handoff, then stop. Second: exit now.
const interrupt = new AbortController();
process.on("SIGINT", () => {
	if (interrupt.signal.aborted) process.exit(130);
	console.error("");
	log("[arka] stopping after this generation's handoff (Ctrl-C again to kill)");
	interrupt.abort();
});

// Each line typed into this pane steers the agent. `terminal: false` leaves the terminal in its normal line mode:
// the kernel echoes and edits the line, and Ctrl-C still sends SIGINT to the handler above.
const steering = new Steering(log);
const typed = process.stdin.isTTY ? createInterface({ input: process.stdin, terminal: false }).on("line", (line) => steering.send(line)) : undefined;
// `/in`: Pi's chat screen takes this terminal until the operator leaves, so stop reading it here meanwhile.
const operatorSession = typed && (async (request: OperatorSessionRequest) => {
	typed.pause();
	try { return await runOperatorSession(request); }
	finally { typed.resume(); }
});

const stateDir = flags["state-dir"] ? resolve(flags["state-dir"]) : workspaceStateDir(workspace);
const config: HarnessConfig = {
	task,
	workspace,
	stateDir,
	sandbox: { network, graderDir: graderDir ? resolve(graderDir) : undefined, env: agentEnv },
	...(await resolveModel({
		model: flags.model,
		baseUrl: flags["base-url"],
		apiKey: flags["api-key"],
		contextWindow: Number(flags.context),
	})),
	thinkingLevel: thinking,
	generationMs: limits.minutesPerGeneration * 60_000,
	totalMs: limits.totalMinutes * 60_000,
	maxGenerations: limits.maxGenerations,
	handoffMs: 5 * 60_000,
	checkCommand,
	codemode: flags.codemode,
	exaApiKey,
	skillsDir,
	signal: interrupt.signal,
	log,
	onGeneration: (generation) => labelArkaPane({ generation }),
	steering,
	operatorSession,
};

log(`[arka] workspace=${workspace}`);
log(`[arka] agent keys: ${keyNames.join(", ") || "none"}`);
log(`[arka] up to ${limits.maxGenerations} generations; ${limits.minutesPerGeneration} min each; ${limits.totalMinutes} min budget; check: ${checkCommand ? "configured" : "none"}`);
if (process.stdin.isTTY) log("[arka] to steer the agent, type a message here and press Enter; /in opens the conversation in Pi's chat screen");
const result = await runHarness(config);
const undelivered = steering.take();
if (undelivered) log(`[arka] not delivered, the run ended first: ${undelivered.replace(/\s+/g, " ")}`);
labelArkaPane({ outcome: result.stopReason });
for (const g of result.generations) {
	console.log(`  gen ${g.generation}: ${g.endReason}${g.check ? `, check ${g.check.passed ? "passed" : "failed"}` : ""}${g.review ? `, review ${g.review.accepted ? "accepted" : "rejected"}` : ""}`);
}
// Above the footer: the dashboard reads the run's result from the pane's last lines.
console.log(`\n${formatRunResult(result, join(config.stateDir, "notebook.jsonl"))}`);
process.exit(result.success ? 0 : 1);
