#!/usr/bin/env node
/** Command-line entry point: parse flags, check prerequisites, resolve the model, run the lineage, print the outcome. */
import { readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { loadRunConfig, loadSuiteConfig, THINKING_LEVELS, type ThinkingLevel } from "./config.ts";
import { type HarnessConfig, runHarness } from "./harness.ts";
import { DEFAULT_LIMITS, resolveRunLimits } from "./limits.ts";
import { resolveModels } from "./model.ts";
import {
	assertLaunchReady,
	checkDefaultModelConfigured,
	checkPrerequisites,
	collectSetupChecks,
	createScratchWorkspace,
	formatDoctorReport,
	formatPreflightFailures,
} from "./preflight.ts";
import { regenerateReportFromDir } from "./report.ts";
import { runSuite } from "./suite.ts";
import { workspaceStateDir } from "./state.ts";
import { foregroundArgs, labelArkaPane, launchInTmux } from "./tmux.ts";
import { getExaApiKey, loadAgentEnv } from "./credentials.ts";
import { RunControl } from "./control.ts";
import { formatRunResult } from "./run-result.ts";

const USAGE = `arka: agent harness for Pi (timed agent generations with notebook handoffs)

usage: arka                              open the dashboard
       arka ui                           open the dashboard explicitly
       arka setup                        open interactive setup checklist (or print checklist when non-TTY)
       arka doctor                       check prerequisites (bubblewrap, fd, rg, tmux, model, workspace)
       arka "<task>"                     run in the current directory
       arka -w DIR "<task>"              run in DIR
       arka --scratch "<task>"           create a fresh scratch workspace in ~/arka-work and run there
       arka --task-file TASK.md          run a task from a file
       arka --config run.yaml            run from a YAML config (CLI flags override YAML)
       arka suite experiment.yaml        run a YAML experiment suite (results.jsonl + summary.md + report.html)
       arka report DIR                   regenerate summary.md and report.html for a suite or state directory

Runs start detached in a new tmux session; Arka prints the command to attach.

      --config FILE        YAML config for a single run (CLI flags override file values)
      --foreground         run in this terminal instead of starting tmux (for suites: headless child processes)
      --task TEXT          explicit task text (also accepted as a quoted argument)
      --task-file FILE     read the task from a file
  -w, --workspace DIR      shared workspace for every generation, edited in place (default: cwd)
      --scratch            create a fresh workspace directory under ~/arka-work/
      --state-dir DIR      host-owned lineage directory (default: ~/.local/state/arka/workspaces/...)
      --no-sandbox         run agent tools and checks directly on the host without bubblewrap
                           (enables macOS and container runs; disables OS tool isolation)
      --sandbox-network MODE  none (default) or host (explicit unrestricted network access)
      --grader-dir DIR     trusted check files, mounted read-only for checks only
  -m, --model ID           provider/id from Pi's registry, or the served name with --base-url
      --base-url URL       OpenAI-compatible server, e.g. http://127.0.0.1:8001/v1
      --api-key KEY        key for --base-url (default: ARKA_API_KEY env or none)
      --context N          context window for --base-url models (default: 131072)
      --vision             enable image input for --base-url models (Pi registry models already know)
      --thinking LEVEL     off|minimal|low|medium|high|xhigh|max (default: Pi settings)
                           (max uses the highest level supported by the selected model)
      --check CMD          grader run in the workspace after each generation, exit 0 = solved
                           (keep the grader's files outside the workspace: the agent can edit them)
      --judge-model ID     separate LLM judge (provider/id, or served name with --judge-base-url);
                           when set alongside --check, requires both check exit 0 and judge acceptance
      --judge-base-url URL OpenAI-compatible server for the judge model
      --judge-api-key KEY  key for --judge-base-url (default: ARKA_JUDGE_API_KEY env or none)
      --judge-context N    context window for --judge-base-url (default: 131072)
      --judge-vision       enable image input for --judge-base-url models
      --judge-thinking LVL thinking level for the judge model
      --judge-prompt TEXT  additional acceptance criteria / rubric for the LLM judge
      --judge-prompt-file  read additional judge criteria from a file
      --codemode           add Pi's codemode tool: scripts that batch and filter tool calls (off by default)
      --web-search         enable advanced web search; uses Arka's saved key or EXA_API_KEY
      --skills DIR         additional skills alongside built-in PRO-LONG: <name>/SKILL.md directories
                           (keep it outside the workspace, or the agent can rewrite them)
      --gen-minutes N      override minutes per generation (default: 90)
      --total-minutes N    override invocation time budget (default: 360)
      --max-generations N  override new generations this invocation (default: 4)

Suite options (with \`arka suite experiment.yaml\`):
      --concurrency N      override max parallel trials
      --output DIR         override suite output directory
      --filter REGEX       only run trials whose ID or name matches REGEX
      --dry-run            validate and print expanded trials without launching

Default sandboxed runs require Linux bubblewrap; pass --no-sandbox for macOS or containers.
State lives outside the workspace. Re-running the same workspace continues its lineage.`;

const { values: flags, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		config: { type: "string" },
		workspace: { type: "string", short: "w" },
		scratch: { type: "boolean" },
		foreground: { type: "boolean" },
		task: { type: "string" },
		"state-dir": { type: "string" },
		"no-sandbox": { type: "boolean" },
		"sandbox-network": { type: "string" },
		"grader-dir": { type: "string" },
		model: { type: "string", short: "m" },
		"base-url": { type: "string" },
		"api-key": { type: "string" },
		context: { type: "string" },
		vision: { type: "boolean" },
		thinking: { type: "string" },
		check: { type: "string" },
		"judge-model": { type: "string" },
		"judge-base-url": { type: "string" },
		"judge-api-key": { type: "string" },
		"judge-context": { type: "string" },
		"judge-vision": { type: "boolean" },
		"judge-thinking": { type: "string" },
		"judge-prompt": { type: "string" },
		"judge-prompt-file": { type: "string" },
		codemode: { type: "boolean" },
		"web-search": { type: "boolean" },
		skills: { type: "string" },
		"task-file": { type: "string" },
		"gen-minutes": { type: "string" },
		"total-minutes": { type: "string" },
		"max-generations": { type: "string" },
		// Suite options
		concurrency: { type: "string" },
		output: { type: "string" },
		filter: { type: "string" },
		"dry-run": { type: "boolean", default: false },
		help: { type: "boolean", short: "h" },
	},
});

if (flags.help) {
	console.log(USAGE);
	process.exit(0);
}

// Subcommand: `arka setup` (interactive checklist in TTY, plain report in non-TTY) or `arka doctor` (always plain report)
if (positionals.length === 1 && (positionals[0] === "doctor" || positionals[0] === "setup") && flags.task === undefined && !flags["task-file"] && !flags.config) {
	if (positionals[0] === "setup" && process.stdin.isTTY && process.stdout.isTTY) {
		const { openArkaTui } = await import("./tui.ts");
		const ws = flags.scratch ? createScratchWorkspace() : (flags.workspace ? resolve(flags.workspace) : undefined);
		await openArkaTui({ workspace: ws, initialScreen: "setup" });
		process.exit(0);
	}
	const network = (flags["sandbox-network"] ?? "none") as "none" | "host";
	if (network !== "none" && network !== "host") throw new Error("--sandbox-network must be none or host");
	const checks = collectSetupChecks({
		workspace: flags.workspace ? resolve(flags.workspace) : resolve(process.cwd()),
		stateDir: flags["state-dir"] ? resolve(flags["state-dir"]) : undefined,
		graderDir: flags["grader-dir"] ? resolve(flags["grader-dir"]) : undefined,
		skillsDir: flags.skills ? resolve(flags.skills) : undefined,
		sandbox: !flags["no-sandbox"],
		needsTmux: !flags.foreground,
		network,
		model: flags.model,
		baseUrl: flags["base-url"],
		probeBwrap: true,
	});
	console.log(formatDoctorReport(checks));
	process.exit(checks.every((c) => c.ok || c.optional) ? 0 : 1);
}

// Subcommand: `arka suite <experiment.yaml>`
if (positionals[0] === "suite" && flags.task === undefined && !flags["task-file"] && !flags.config) {
	const suiteFile = positionals[1];
	if (!suiteFile) {
		console.error("usage: arka suite <experiment.yaml> [--concurrency N] [--output DIR] [--foreground] [--no-sandbox] [--filter REGEX] [--dry-run]");
		process.exit(2);
	}
	const concurrency = flags.concurrency !== undefined ? Number(flags.concurrency) : undefined;
	if (concurrency !== undefined && (!Number.isSafeInteger(concurrency) || concurrency < 1)) {
		throw new Error("--concurrency must be a positive integer");
	}
	const filter = flags.filter ? new RegExp(flags.filter) : undefined;
	const suite = loadSuiteConfig(suiteFile, {
		concurrency,
		outputDir: flags.output,
		mode: flags.foreground ? "headless" : undefined,
		sandbox: flags["no-sandbox"] ? "none" : undefined,
		filter,
	});
	if (flags["dry-run"]) {
		console.log(`Suite: ${suite.name} (${suite.trials.length} trial(s), concurrency=${suite.concurrency}, mode=${suite.mode})`);
		console.log(`Output: ${suite.outputDir}`);
		for (const trial of suite.trials) {
			const judge = trial.judgeModel ? ` judge=${trial.judgeModel}` : trial.judgePrompt ? " judge=rubric" : "";
			const check = trial.check ? ` check=${JSON.stringify(trial.check)}` : "";
			const sandboxTag = trial.sandbox === "none" ? " sandbox=none" : "";
			console.log(`  - ${trial.id}: model=${trial.model ?? "(default)"}${judge}${check}${sandboxTag} workspace=${trial.workspace}${trial.copyWorkspace ? " (copy)" : " (in-place)"}`);
		}
		process.exit(0);
	}
	const needsSandbox = suite.trials.some((t) => t.sandbox !== "none");
	const prereqs = checkPrerequisites({
		sandbox: needsSandbox,
		needsTmux: suite.mode === "tmux",
		network: suite.trials.some((t) => t.sandboxNetwork === "host") ? "host" : "none",
		probeBwrap: needsSandbox,
	});
	if (suite.trials.some((t) => !t.model && !t.baseUrl)) {
		prereqs.push(checkDefaultModelConfigured({}));
	}
	if (prereqs.some((c) => !c.ok)) {
		throw new Error(formatPreflightFailures(prereqs));
	}
	const suiteAbort = new AbortController();
	const onSuiteSignal = () => {
		if (suiteAbort.signal.aborted) process.exit(130);
		console.error("\n[suite] stopping active trials gracefully (Ctrl-C again to kill)…");
		suiteAbort.abort();
	};
	process.on("SIGINT", onSuiteSignal);
	process.on("SIGTERM", onSuiteSignal);
	console.log(`[suite] ${suite.name}: ${suite.trials.length} trial(s), concurrency=${suite.concurrency}, mode=${suite.mode}`);
	console.log(`[suite] output: ${suite.outputDir}`);
	if (suite.mode === "tmux") console.log("[suite] monitor live in another terminal with: arka");
	const summary = await runSuite(suite, { signal: suiteAbort.signal });
	const passed = summary.results.filter((r) => r.success).length;
	console.log(`\n[suite] done: ${passed}/${summary.results.length} passed`);
	console.log(`  summary: ${summary.summaryPath}`);
	console.log(`  report:  ${summary.htmlPath}`);
	console.log(`  results: ${summary.resultsPath}`);
	process.exit(summary.results.length === suite.trials.length && passed === summary.results.length ? 0 : 1);
}

// Subcommand: `arka report <dir>`
if (positionals[0] === "report" && flags.task === undefined && !flags["task-file"] && !flags.config) {
	const dir = positionals[1];
	if (!dir) {
		console.error("usage: arka report <suite-or-state-dir>");
		process.exit(2);
	}
	const regenerated = regenerateReportFromDir(dir);
	console.log(`summary: ${regenerated.summaryPath}`);
	console.log(`report:  ${regenerated.htmlPath}`);
	process.exit(0);
}

const explicitUi = positionals.length === 1 && positionals[0] === "ui" && flags.task === undefined && !flags["task-file"] && !flags.config;
if (explicitUi || (process.argv.length === 2 && process.stdin.isTTY && process.stdout.isTTY)) {
	if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Arka's dashboard needs a terminal. Pass a task for command-line runs.");
	const { openArkaTui } = await import("./tui.ts");
	const ws = flags.scratch ? createScratchWorkspace() : (flags.workspace ? resolve(flags.workspace) : undefined);
	await openArkaTui({ workspace: ws });
	process.exit(0);
}

const fileCfg = flags.config ? loadRunConfig(flags.config) : undefined;
const foreground = flags.foreground ?? fileCfg?.foreground ?? false;
const noSandbox = flags["no-sandbox"] ?? (fileCfg?.sandbox === "none");
const useScratch = Boolean(flags.scratch ?? fileCfg?.scratch);

let task = flags.task
	?? (flags["task-file"] ? readFileSync(flags["task-file"], "utf8") : undefined)
	?? (positionals.length ? positionals.join(" ") : undefined)
	?? fileCfg?.task
	?? "";
if (!task.trim() && process.stdin.isTTY && process.stdout.isTTY && !flags["task-file"] && flags.task === undefined && !flags.config) {
	const input = createInterface({ input: process.stdin, output: process.stdout });
	try { task = (await input.question("Task: ")).trim(); } finally { input.close(); }
}
if (!task.trim()) {
	console.log(USAGE);
	process.exit(flags["task-file"] || flags.task !== undefined || flags.config ? 2 : 0);
}

const thinking = (flags.thinking ?? fileCfg?.thinking) as ThinkingLevel | undefined;
if (thinking && !THINKING_LEVELS.includes(thinking)) throw new Error(`--thinking must be one of ${THINKING_LEVELS.join("|")}`);
const judgeThinking = (flags["judge-thinking"] ?? fileCfg?.judgeThinking) as ThinkingLevel | undefined;
if (judgeThinking && !THINKING_LEVELS.includes(judgeThinking)) throw new Error(`--judge-thinking must be one of ${THINKING_LEVELS.join("|")}`);

const parseContext = (raw: string | undefined, fallback: number, name: string) => {
	const value = raw !== undefined ? Number(raw) : fallback;
	if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
	return value;
};
const contextWindow = parseContext(flags.context, fileCfg?.context ?? 131_072, "--context");
const judgeContextWindow = parseContext(flags["judge-context"], fileCfg?.judgeContext ?? 131_072, "--judge-context");

const optStr = (v: string | number | undefined) => v === undefined ? undefined : String(v);
const limits = resolveRunLimits(DEFAULT_LIMITS, {
	minutesPerGeneration: flags["gen-minutes"] ?? optStr(fileCfg?.genMinutes),
	totalMinutes: flags["total-minutes"] ?? optStr(fileCfg?.totalMinutes),
	maxGenerations: flags["max-generations"] ?? optStr(fileCfg?.maxGenerations),
});
const checkCommand = flags.check ?? fileCfg?.check;
const graderDir = flags["grader-dir"] ? resolve(flags["grader-dir"]) : fileCfg?.graderDir;
const explicitStateDir = flags["state-dir"] ? resolve(flags["state-dir"]) : fileCfg?.stateDir;
const network = flags["sandbox-network"] ?? fileCfg?.sandboxNetwork ?? "none";
if (network !== "none" && network !== "host") throw new Error("--sandbox-network must be none or host");

const webSearch = flags["web-search"] ?? fileCfg?.webSearch ?? false;
const exaApiKey = webSearch ? getExaApiKey() : undefined;
if (webSearch && !exaApiKey) throw new Error("Advanced web search needs a key in ~/.config/arka/exa-api-key or EXA_API_KEY.");
const skillsDir = flags.skills ? resolve(flags.skills) : fileCfg?.skills;
if (skillsDir && !statSync(skillsDir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`--skills: not a directory: ${skillsDir}`);

const modelName = flags.model ?? fileCfg?.model;
const baseUrl = flags["base-url"] ?? fileCfg?.baseUrl;
const vision = flags.vision ?? fileCfg?.vision ?? false;
const codemode = flags.codemode ?? fileCfg?.codemode ?? false;
const judgeModelName = flags["judge-model"] ?? fileCfg?.judgeModel;
const judgeBaseUrl = flags["judge-base-url"] ?? fileCfg?.judgeBaseUrl;
const judgeVision = flags["judge-vision"] ?? fileCfg?.judgeVision ?? false;
const judgePrompt = flags["judge-prompt"]
	?? (flags["judge-prompt-file"] ? readFileSync(flags["judge-prompt-file"], "utf8") : undefined)
	?? fileCfg?.judgePrompt;

const apiKey = flags["api-key"] ?? fileCfg?.apiKey ?? process.env.ARKA_API_KEY;
const judgeApiKey = flags["judge-api-key"] ?? fileCfg?.judgeApiKey ?? process.env.ARKA_JUDGE_API_KEY;

if (useScratch && (flags.workspace || fileCfg?.workspace)) {
	throw new Error("Pass either --workspace or --scratch, not both.");
}
const workspace = useScratch
	? createScratchWorkspace()
	: flags.workspace ? resolve(flags.workspace) : (fileCfg?.workspace ?? resolve(process.cwd()));

// Check workspace safety, platform, bwrap/fd/rg/flock/tmux, and default model BEFORE spawning tmux or locking state.
assertLaunchReady({
	workspace,
	stateDir: explicitStateDir,
	graderDir,
	skillsDir,
	sandbox: !noSandbox,
	needsTmux: !foreground,
	network,
	model: modelName,
	baseUrl,
	probeBwrap: !foreground && !noSandbox,
});

if (!foreground) {
	const launchEnv: NodeJS.ProcessEnv = { ...process.env };
	if (apiKey !== undefined) launchEnv.ARKA_API_KEY = apiKey;
	if (judgeApiKey !== undefined) launchEnv.ARKA_JUDGE_API_KEY = judgeApiKey;
	const mergedFlags: Record<string, string | boolean | undefined> = {
		workspace,
		"state-dir": explicitStateDir,
		"no-sandbox": noSandbox,
		"sandbox-network": network,
		"grader-dir": graderDir,
		model: modelName,
		"base-url": baseUrl,
		context: String(contextWindow),
		vision,
		thinking,
		check: checkCommand,
		"judge-model": judgeModelName,
		"judge-base-url": judgeBaseUrl,
		"judge-context": String(judgeContextWindow),
		"judge-vision": judgeVision,
		"judge-thinking": judgeThinking,
		"judge-prompt": judgePrompt,
		codemode,
		"web-search": webSearch,
		skills: skillsDir,
		"gen-minutes": String(limits.minutesPerGeneration),
		"total-minutes": String(limits.totalMinutes),
		"max-generations": String(limits.maxGenerations),
	};
	const name = launchInTmux({
		label: basename(workspace), cwd: process.cwd(),
		argv: [fileURLToPath(import.meta.url), ...foregroundArgs(mergedFlags, task)],
		env: launchEnv,
	});
	console.log(`Created tmux session: ${name}`);
	console.log(`Attach (live Pi TUI): tmux attach -t ${name}`);
	console.log("Detach and keep running: /detach or Ctrl-b, then d. Stop gracefully: /quit or Ctrl-D.");
	console.log("Finished output stays in tmux. This confirms launch; attach or check the dashboard for progress.");
	process.exit(0);
}

// Keep API keys and search keys strictly in host closures, never leaked via process.env.
delete process.env.EXA_API_KEY;
delete process.env.ARKA_API_KEY;
delete process.env.ARKA_JUDGE_API_KEY;

// Every log line starts with the local time, so the pane reads as a log and a slow step is visibly in progress.
const pad = (n: number) => String(n).padStart(2, "0");
const log = (line: string) => {
	const now = new Date();
	console.error(`${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())} ${line}`);
};
const userTask = task;
const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
// Keys you chose to give the agent. Tell it the names; the values are only in its environment.
const agentEnv = loadAgentEnv();
const keyNames = Object.keys(agentEnv);
if (keyNames.length) task = `${task}\n\nAPI keys available to your commands as environment variables: ${keyNames.join(", ")}.`;

// First stop request: let the current generation write its handoff, then stop. Second: exit now.
const interrupt = new AbortController();
let control: RunControl | undefined;
const requestStop = (force = false) => {
	if (force || interrupt.signal.aborted) {
		try { control?.close(); } catch {}
		process.exit(130);
	}
	if (!interactive) {
		console.error("");
		log("[arka] stopping after this generation's handoff (Ctrl-C again to kill)");
	}
	interrupt.abort();
};
process.on("SIGINT", () => requestStop(false));

const stateDir = explicitStateDir ?? workspaceStateDir(workspace);
control = new RunControl({
	log: interactive ? undefined : log,
	onStop: requestStop,
	status: { workspace, stateDir, maxGenerations: limits.maxGenerations, task: userTask },
});
const controlSocket = await control.listen();
// Shown by the dashboard's run list (no-op outside tmux).
labelArkaPane({ workspace, controlSocket, task: userTask, maxGenerations: limits.maxGenerations });

const resolvedModels = await resolveModels(
	{ model: modelName, baseUrl, apiKey, contextWindow, vision },
	judgeModelName || judgeBaseUrl
		? { model: judgeModelName, baseUrl: judgeBaseUrl, apiKey: judgeApiKey, contextWindow: judgeContextWindow, vision: judgeVision }
		: undefined,
);

const config: HarnessConfig = {
	task,
	workspace,
	stateDir,
	sandbox: { mode: noSandbox ? "none" : "bwrap", network, graderDir, env: agentEnv },
	...resolvedModels,
	thinkingLevel: thinking,
	judgeThinkingLevel: judgeThinking,
	judgePrompt,
	generationMs: limits.minutesPerGeneration * 60_000,
	totalMs: limits.totalMinutes * 60_000,
	maxGenerations: limits.maxGenerations,
	handoffMs: 5 * 60_000,
	checkCommand,
	codemode,
	exaApiKey,
	skillsDir,
	signal: interrupt.signal,
	log: interactive ? () => {} : log,
	onGeneration: (generation) => labelArkaPane({ generation }),
	control,
	interactive,
	onStop: requestStop,
};

if (!interactive) {
	log(`[arka] workspace=${workspace}`);
	log(`[arka] agent keys: ${keyNames.join(", ") || "none"}`);
	const judgeNote = judgeModelName ? `; judge: ${judgeModelName}` : judgePrompt ? "; judge: rubric" : "";
	log(`[arka] up to ${limits.maxGenerations} generations; ${limits.minutesPerGeneration} min each; ${limits.totalMinutes} min budget; check: ${checkCommand ? "configured" : "none"}${judgeNote}`);
}
let result;
try {
	result = await runHarness(config);
} finally {
	control.close();
}
const undelivered = control.take();
if (undelivered) log(`[arka] not delivered, the run ended first: ${undelivered.replace(/\s+/g, " ")}`);
labelArkaPane({ outcome: result.stopReason });
for (const g of result.generations) {
	console.log(`  gen ${g.generation}: ${g.endReason}${g.check ? `, check ${g.check.passed ? "passed" : "failed"}` : ""}${g.review ? `, review ${g.review.accepted ? "accepted" : "rejected"}` : ""}`);
}
// Above the footer: the dashboard reads the run's result from the pane's last lines.
console.log(`\n${formatRunResult(result, join(config.stateDir, "notebook.jsonl"))}`);
process.exit(result.success ? 0 : 1);
