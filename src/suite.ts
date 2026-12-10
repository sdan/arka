/**
 * Programmatic experiment suite runner (`arka suite experiment.yaml`).
 *
 * Runs trials up to `concurrency`, isolating each trial's workspace copy and stateDir, launching in
 * detached tmux sessions by default (so `arka` / `arka ui` monitors them live and you can attach/steer),
 * or headless direct child processes when `mode: headless` / `--foreground` is requested.
 * Writes `results.jsonl`, `summary.md`, and `report.html` incrementally as trials finish.
 */
import { spawn } from "node:child_process";
import { cpSync, createWriteStream, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ResolvedSuiteConfig, type SuiteTrialSpec, trialToCliInvocation } from "./config.ts";
import { loadNotebook, type GenerationRecord } from "./notebook.ts";
import {
	emptyUsage,
	extractSessionUsage,
	formatDuration,
	inferTrialOutcome,
	type SuiteMeta,
	type SuiteTrialResult,
	writeSuiteReports,
} from "./report.ts";
import { type ArkaRun, foregroundArgs, launchInTmux, listArkaRuns, stopArkaRun } from "./tmux.ts";

export interface SuiteRunnerDeps {
	cliPath?: string;
	pollMs?: number;
	launchTmux?: (options: { label: string; cwd: string; argv: string[]; env?: NodeJS.ProcessEnv }) => string;
	listRuns?: () => ArkaRun[];
	stopRun?: (run: ArkaRun) => void | Promise<void>;
	/** Override headless process spawning in tests. */
	runHeadless?: (options: {
		argv: string[];
		cwd: string;
		env: NodeJS.ProcessEnv;
		logFile: string;
		signal?: AbortSignal;
	}) => Promise<number | null>;
	log?: (line: string) => void;
}

export interface SuiteRunSummary {
	meta: SuiteMeta;
	results: SuiteTrialResult[];
	outputDir: string;
	resultsPath: string;
	summaryPath: string;
	htmlPath: string;
}

function defaultRunHeadless(options: {
	argv: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	logFile: string;
	signal?: AbortSignal;
}): Promise<number | null> {
	return new Promise((resolve, reject) => {
		const logStream = createWriteStream(options.logFile, { flags: "a", mode: 0o600 });
		const child = spawn(process.execPath, options.argv, {
			cwd: options.cwd,
			env: options.env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		child.stdout?.pipe(logStream, { end: false });
		child.stderr?.pipe(logStream, { end: false });

		const onAbort = () => {
			try { child.kill("SIGINT"); } catch {}
		};
		if (options.signal?.aborted) onAbort();
		else options.signal?.addEventListener("abort", onAbort, { once: true });

		child.once("error", (error) => {
			options.signal?.removeEventListener("abort", onAbort);
			logStream.end();
			reject(error);
		});
		child.once("close", (code) => {
			options.signal?.removeEventListener("abort", onAbort);
			logStream.end(() => resolve(code));
		});
	});
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function prepareTrialDirs(suite: ResolvedSuiteConfig, trial: SuiteTrialSpec): { trialDir: string; workspace: string; stateDir: string } {
	const trialDir = join(suite.outputDir, "trials", trial.id);
	mkdirSync(trialDir, { recursive: true, mode: 0o700 });
	const stateDir = trial.stateDir ?? join(trialDir, "state");
	mkdirSync(stateDir, { recursive: true, mode: 0o700 });

	let workspace = trial.workspace;
	if (trial.copyWorkspace) {
		workspace = join(trialDir, "workspace");
		if (!existsSync(workspace)) {
			cpSync(trial.workspace, workspace, { recursive: true, verbatimSymlinks: true });
		}
	}
	return { trialDir, workspace, stateDir };
}

function redactTrialForMeta(trial: SuiteTrialSpec) {
	const { apiKey: _k, judgeApiKey: _jk, ...safe } = trial;
	return safe;
}

/** Run every trial in `suite` with bounded concurrency and write incremental + final reports. */
export async function runSuite(
	suite: ResolvedSuiteConfig,
	options: { signal?: AbortSignal; deps?: SuiteRunnerDeps } = {},
): Promise<SuiteRunSummary> {
	const deps = options.deps ?? {};
	const cliPath = deps.cliPath ?? fileURLToPath(new URL("./cli.ts", import.meta.url));
	const pollMs = deps.pollMs ?? 500;
	const launchTmux = deps.launchTmux ?? launchInTmux;
	const listRuns = deps.listRuns ?? listArkaRuns;
	const stopRun = deps.stopRun ?? stopArkaRun;
	const runHeadless = deps.runHeadless ?? defaultRunHeadless;
	const log = deps.log ?? ((line: string) => console.log(line));

	mkdirSync(suite.outputDir, { recursive: true, mode: 0o700 });
	const meta: SuiteMeta = {
		name: suite.name,
		configPath: suite.configPath,
		startedAt: new Date().toISOString(),
		concurrency: suite.concurrency,
		mode: suite.mode,
		totalTrials: suite.trials.length,
	};
	writeFileSync(
		join(suite.outputDir, "suite.json"),
		JSON.stringify({ ...meta, trials: suite.trials.map(redactTrialForMeta) }, null, 2) + "\n",
		{ mode: 0o600 },
	);

	const resultsByIndex: Array<SuiteTrialResult | undefined> = Array(suite.trials.length);
	const orderedResults = () => resultsByIndex.filter((r): r is SuiteTrialResult => r !== undefined);

	// Track active tmux sessions so an interrupt signal can request graceful stop on each of them.
	const activeTmuxSessions = new Set<string>();
	const onSignalAbort = () => {
		if (suite.mode !== "tmux" || activeTmuxSessions.size === 0) return;
		let runs: ArkaRun[] = [];
		try { runs = listRuns(); } catch { return; }
		for (const run of runs) {
			if (activeTmuxSessions.has(run.name) && run.kind === "running") {
				void Promise.resolve(stopRun(run)).catch(() => {});
			}
		}
	};
	options.signal?.addEventListener("abort", onSignalAbort, { once: true });

	const executeOne = async (trial: SuiteTrialSpec, index: number): Promise<void> => {
		const startedAt = new Date().toISOString();
		const startedMs = Date.now();
		let workspace = trial.workspace;
		let stateDir = trial.stateDir ?? join(suite.outputDir, "trials", trial.id, "state");
		let tmuxSession: string | undefined;
		let logFile: string | undefined;
		let exitCode: number | null = null;
		let paneOutcome: ArkaRun["outcome"];
		let launchError: string | undefined;

		try {
			const dirs = prepareTrialDirs(suite, trial);
			workspace = dirs.workspace;
			stateDir = dirs.stateDir;
			const { flags, envOverrides } = trialToCliInvocation(trial, { workspace, stateDir });
			const argv = [cliPath, ...foregroundArgs(flags, trial.task)];
			const env: NodeJS.ProcessEnv = { ...process.env, ...envOverrides };

			if (suite.mode === "tmux") {
				tmuxSession = launchTmux({ label: trial.id, cwd: workspace, argv, env });
				activeTmuxSessions.add(tmuxSession);
				log(`[suite] started ${trial.name} (${index + 1}/${suite.trials.length}) → tmux attach -t ${tmuxSession}`);
				let seen = false;
				let missingAfterSeen = 0;
				while (true) {
					await sleep(pollMs);
					const match = listRuns().find((run) => run.name === tmuxSession);
					if (match) {
						seen = true;
						missingAfterSeen = 0;
						if (match.kind === "exited") {
							exitCode = match.exitCode;
							paneOutcome = match.outcome;
							break;
						}
					} else if (seen) {
						// Pane was closed/killed externally after being observed.
						if (++missingAfterSeen >= 2) break;
					} else if (options.signal?.aborted) {
						break;
					}
				}
				activeTmuxSessions.delete(tmuxSession);
			} else {
				logFile = join(dirs.trialDir, "run.log");
				log(`[suite] started ${trial.name} (${index + 1}/${suite.trials.length}) [headless]`);
				exitCode = await runHeadless({ argv, cwd: workspace, env, logFile, signal: options.signal });
			}
		} catch (error) {
			if (tmuxSession) activeTmuxSessions.delete(tmuxSession);
			launchError = error instanceof Error ? error.message : String(error);
		}

		const endedAt = new Date().toISOString();
		const durationMs = Math.max(0, Date.now() - startedMs);
		let generations: GenerationRecord[] = [];
		try { generations = loadNotebook(join(stateDir, "notebook.jsonl")); } catch {}
		const usage = launchError ? emptyUsage() : extractSessionUsage(stateDir);
		const { success, stopReason } = inferTrialOutcome({
			exitCode,
			paneOutcome,
			generations,
			hasCheck: Boolean(trial.check),
			hasExplicitJudge: Boolean(trial.judgeModel || trial.judgePrompt),
			launchError,
		});

		const result: SuiteTrialResult = {
			id: trial.id,
			name: trial.name,
			taskName: trial.taskName,
			variantName: trial.variantName,
			repeatIndex: trial.repeatIndex,
			model: trial.model,
			judgeModel: trial.judgeModel,
			check: trial.check,
			workspace,
			stateDir,
			tmuxSession,
			logFile,
			startedAt,
			endedAt,
			durationMs,
			exitCode,
			success,
			stopReason,
			generations,
			usage,
			launchError,
		};
		resultsByIndex[index] = result;
		writeSuiteReports(suite.outputDir, meta, orderedResults());
		log(`[suite] ${success ? "PASS" : "FAIL"} ${trial.name} (${stopReason}, ${generations.length} gen, ${formatDuration(durationMs)})`);
	};

	let nextIndex = 0;
	const worker = async () => {
		while (!options.signal?.aborted) {
			const i = nextIndex++;
			if (i >= suite.trials.length) return;
			await executeOne(suite.trials[i], i);
		}
	};

	try {
		const workerCount = Math.min(suite.concurrency, suite.trials.length);
		await Promise.all(Array.from({ length: workerCount }, () => worker()));
	} finally {
		options.signal?.removeEventListener("abort", onSignalAbort);
	}

	meta.finishedAt = new Date().toISOString();
	writeFileSync(
		join(suite.outputDir, "suite.json"),
		JSON.stringify({ ...meta, trials: suite.trials.map(redactTrialForMeta) }, null, 2) + "\n",
		{ mode: 0o600 },
	);
	const results = orderedResults();
	const written = writeSuiteReports(suite.outputDir, meta, results);
	return { meta, results, outputDir: suite.outputDir, ...written };
}
