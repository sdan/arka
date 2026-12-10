/**
 * Tests YAML run config (`--config`), YAML experiment suites (`loadSuiteConfig`, `runSuite`),
 * workspace isolation, concurrency control, token/cost extraction, and Markdown/HTML report output.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { loadRunConfig, loadSuiteConfig } from "../src/config.ts";
import { appendRecord } from "../src/notebook.ts";
import { extractSessionUsage, regenerateReportFromDir, type SuiteTrialResult } from "../src/report.ts";
import { runSuite } from "../src/suite.ts";
import type { ArkaRun } from "../src/tmux.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

test("loadRunConfig resolves relative paths, env API keys, and rejects unknown keys or conflicts", (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "arka-run-cfg-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cfgDir = join(root, "configs"), ws = join(root, "repo"), tasksDir = join(root, "tasks");
	mkdirSync(cfgDir); mkdirSync(ws); mkdirSync(tasksDir);
	writeFileSync(join(tasksDir, "goal.md"), "Build the widget\n");
	writeFileSync(join(tasksDir, "rubric.md"), "Check screenshots in out/\n");

	const yamlPath = join(cfgDir, "run.yaml");
	writeFileSync(yamlPath, [
		"workspace: ../repo",
		"task_file: ../tasks/goal.md",
		"base_url: http://127.0.0.1:8001/v1",
		"model: qwen-vl",
		"api_key_env: TEST_WORKER_KEY",
		"vision: true",
		"judge_model: anthropic/claude-opus-4-6",
		"judge_prompt_file: ../tasks/rubric.md",
		"gen_minutes: 30",
		"max_generations: 2",
	].join("\n"));

	const loaded = loadRunConfig(yamlPath, { TEST_WORKER_KEY: "secret-worker-token" });
	assert.equal(loaded.workspace, ws);
	assert.equal(loaded.task, "Build the widget\n");
	assert.equal(loaded.vision, true);
	assert.equal(loaded.apiKey, "secret-worker-token");
	assert.equal(loaded.judgeModel, "anthropic/claude-opus-4-6");
	assert.equal(loaded.judgePrompt, "Check screenshots in out/\n");
	assert.equal(loaded.genMinutes, 30);
	assert.equal(loaded.maxGenerations, 2);

	// Unknown property is rejected loudly.
	const badTypo = join(cfgDir, "typo.yaml");
	writeFileSync(badTypo, "judge_modle: anthropic/claude-opus-4-6\n");
	assert.throws(() => loadRunConfig(badTypo), /Invalid config/);

	// Missing env var is rejected loudly.
	assert.throws(() => loadRunConfig(yamlPath, {}), /unset or empty environment variable: TEST_WORKER_KEY/);

	// Mutually exclusive task + task_file is rejected.
	const conflict = join(cfgDir, "conflict.yaml");
	writeFileSync(conflict, "task: inline\ntask_file: ../tasks/goal.md\n");
	assert.throws(() => loadRunConfig(conflict), /only one of task or task_file/);
});

test("loadSuiteConfig expands defaults, matrix (tasks x variants), repeats, and catches shared in-place workspaces", (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "arka-suite-cfg-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const wsA = join(root, "ws-a"), wsB = join(root, "ws-b");
	mkdirSync(wsA); mkdirSync(wsB);

	const suiteYaml = join(root, "exp.yaml");
	writeFileSync(suiteYaml, [
		"name: matrix-exp",
		"concurrency: 2",
		"output: ./out",
		"repeat: 2",
		"defaults:",
		"  gen_minutes: 15",
		"  max_generations: 2",
		"  judge_model: anthropic/claude-opus-4-6",
		"matrix:",
		"  tasks:",
		"    - name: task-a",
		"      workspace: ./ws-a",
		"      task: Solve A",
		"      check: test -f a.ok",
		"    - name: task-b",
		"      workspace: ./ws-b",
		"      task: Solve B",
		"  variants:",
		"    - name: sonnet",
		"      model: anthropic/claude-sonnet-4-6",
		"    - name: local-vl",
		"      base_url: http://127.0.0.1:8001/v1",
		"      model: qwen-vl",
		"      vision: true",
	].join("\n"));

	const suite = loadSuiteConfig(suiteYaml);
	assert.equal(suite.name, "matrix-exp");
	assert.equal(suite.concurrency, 2);
	assert.equal(suite.outputDir, join(root, "out"));
	assert.equal(suite.trials.length, 8, "2 tasks x 2 variants x 2 repeats = 8 trials");
	assert.deepEqual(
		suite.trials.slice(0, 4).map((tr) => tr.id),
		["task-a__sonnet__r1", "task-a__sonnet__r2", "task-a__local-vl__r1", "task-a__local-vl__r2"],
	);
	assert.equal(suite.trials[2].vision, true);
	assert.equal(suite.trials[2].judgeModel, "anthropic/claude-opus-4-6");

	// Filter narrows expanded trials cleanly.
	const filtered = loadSuiteConfig(suiteYaml, { filter: /local-vl__r1$/ });
	assert.deepEqual(filtered.trials.map((tr) => tr.id), ["task-a__local-vl__r1", "task-b__local-vl__r1"]);

	// copy_workspace: false with concurrency > 1 on the same workspace is rejected.
	const unsafeYaml = join(root, "unsafe.yaml");
	writeFileSync(unsafeYaml, [
		"concurrency: 2",
		"copy_workspace: false",
		"runs:",
		"  - name: one",
		"    workspace: ./ws-a",
		"    task: First",
		"  - name: two",
		"    workspace: ./ws-a",
		"    task: Second",
	].join("\n"));
	assert.throws(() => loadSuiteConfig(unsafeYaml), /share workspace/);
});

test("runSuite runs headless trials with bounded concurrency, isolates workspaces, redacts keys, and generates Markdown + escaped HTML reports", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "arka-suite-run-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const ws = join(root, "fixture-ws");
	mkdirSync(ws);
	writeFileSync(join(ws, "seed.txt"), "original\n");

	const suiteYaml = join(root, "suite.yaml");
	writeFileSync(suiteYaml, [
		"name: headless-eval",
		"concurrency: 2",
		"mode: headless",
		"output: ./results",
		"defaults:",
		"  workspace: ./fixture-ws",
		"  api_key_env: SUITE_SECRET_KEY",
		"  judge_model: openai/gpt-5",
		"matrix:",
		"  tasks:",
		"    - name: fix-bug",
		"      task: Fix the bug",
		"      check: echo ok",
		"    - name: add-docs",
		"      task: Add docs",
		"  variants:",
		"    - name: v1",
		"      base_url: http://127.0.0.1:8001/v1",
		"      model: model-a",
		"      vision: true",
		"    - name: v2",
		"      base_url: http://127.0.0.1:8001/v1",
		"      model: model-b",
	].join("\n"));

	const suite = loadSuiteConfig(suiteYaml, {}, { SUITE_SECRET_KEY: "top-secret-key-999" });

	let inFlight = 0;
	let maxInFlight = 0;
	const seenWorkspaces = new Set<string>();
	const logs: string[] = [];

	const summary = await runSuite(suite, {
		deps: {
			log: (line) => logs.push(line),
			runHeadless: async ({ argv, cwd, env }) => {
				inFlight++;
				maxInFlight = Math.max(maxInFlight, inFlight);
				// API keys must travel via env, never argv.
				assert.equal(env.ARKA_API_KEY, "top-secret-key-999");
				assert.ok(!argv.some((arg) => arg.includes("top-secret-key-999")), "API key must not appear in argv");
				assert.ok(existsSync(join(cwd, "seed.txt")), "copied workspace must include seed files");
				assert.notEqual(cwd, ws, "copy_workspace: true must isolate each trial from fixture workspace");
				seenWorkspaces.add(cwd);

				const stateArg = argv.find((a) => a.startsWith("--state-dir="))!;
				const stateDir = stateArg.slice("--state-dir=".length);
				const modelArg = argv.find((a) => a.startsWith("--model="))!;
				const passed = modelArg.endsWith("model-a");

				// Simulate work duration so concurrency overlaps.
				await new Promise((r) => setTimeout(r, 30));

				// Write fake Pi session transcript with token + cost + toolCall usage.
				mkdirSync(join(stateDir, "sessions"), { recursive: true });
				writeFileSync(join(stateDir, "sessions", "gen1.jsonl"), [
					JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-01-01T00:00:00Z", cwd }),
					JSON.stringify({
						type: "message", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:05Z",
						message: {
							role: "assistant",
							content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }, { type: "text", text: "done" }],
							usage: { input: 1000, output: 250, cacheRead: 500, cacheWrite: 0, totalTokens: 1750, cost: { input: 0.003, output: 0.004, cacheRead: 0.001, cacheWrite: 0, total: 0.008 } },
						},
					}),
				].join("\n") + "\n");

				// Write notebook record (with hostile HTML string to verify report escaping!).
				appendRecord(join(stateDir, "notebook.jsonl"), {
					generation: 1,
					startedAt: "2026-01-01T00:00:00.000Z",
					endedAt: "2026-01-01T00:00:10.000Z",
					endReason: "done",
					summary: "Summary with <script>alert('xss')</script> payload",
					notes: ["Checked <b>note</b>"],
					doneClaim: "Finished task",
					...(argv.some((a) => a.startsWith("--check=")) ? { check: { passed, output: passed ? "all ok" : "failed test" } } : {}),
					review: { accepted: passed, feedback: passed ? "Verified!" : "Missing edge case", model: "openai/gpt-5" },
				});

				inFlight--;
				return passed ? 0 : 1;
			},
		},
	});

	assert.equal(maxInFlight, 2, "suite must respect concurrency: 2");
	assert.equal(seenWorkspaces.size, 4, "each of the 4 trials must get its own workspace copy");
	assert.equal(summary.results.length, 4);
	assert.equal(summary.results.filter((r) => r.success).length, 2);

	// Usage aggregation check
	const sampleUsage = extractSessionUsage(summary.results[0].stateDir);
	assert.deepEqual(sampleUsage, {
		inputTokens: 1000, outputTokens: 250, cacheReadTokens: 500, cacheWriteTokens: 0,
		totalTokens: 1750, costUsd: 0.008, turns: 1, toolCalls: 1,
	});

	// Verify redacted suite.json & generated reports.
	const suiteJson = readFileSync(join(summary.outputDir, "suite.json"), "utf8");
	const resultsJsonl = readFileSync(summary.resultsPath, "utf8");
	const summaryMd = readFileSync(summary.summaryPath, "utf8");
	const reportHtml = readFileSync(summary.htmlPath, "utf8");
	for (const content of [suiteJson, resultsJsonl, summaryMd, reportHtml]) {
		assert.ok(!content.includes("top-secret-key-999"), "API keys must never be written to suite artifacts");
	}
	assert.match(summaryMd, /## By Variant/);
	assert.match(summaryMd, /\| v1 \| 2\/2 \| 100% \|/);
	assert.match(summaryMd, /\| v2 \| 0\/2 \| 0% \|/);
	assert.ok(!reportHtml.includes("<script>alert('xss')</script>"), "report.html must HTML-escape agent output");
	assert.ok(reportHtml.includes("&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;"));

	// Regenerating report from both suite dir and a single stateDir succeeds.
	const regenSuite = regenerateReportFromDir(summary.outputDir);
	assert.equal(regenSuite.results.length, 4);
	const regenSingle = regenerateReportFromDir(summary.results[0].stateDir);
	assert.equal(regenSingle.results.length, 1);
	assert.equal(regenSingle.results[0].success, true);
});

test("runSuite in tmux mode polls panes to completion and forwards AbortSignal to stopRun", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "arka-suite-tmux-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const ws = join(root, "ws");
	mkdirSync(ws);
	const yamlPath = join(root, "tmux-suite.yaml");
	writeFileSync(yamlPath, [
		"name: tmux-eval",
		"concurrency: 1",
		"mode: tmux",
		"output: ./out",
		"runs:",
		"  - name: first",
		"    workspace: ./ws",
		"    task: Do first",
		"  - name: second",
		"    workspace: ./ws",
		"    task: Do second",
	].join("\n"));

	const suite = loadSuiteConfig(yamlPath);
	const abort = new AbortController();
	let polls = 0;
	let exited = false;
	const stopped: string[] = [];
	const launched: string[] = [];

	const summary = await runSuite(suite, {
		signal: abort.signal,
		deps: {
			pollMs: 5,
			log() {},
			launchTmux: ({ label }) => {
				const name = `arka-${label}-deadbeef`;
				launched.push(name);
				return name;
			},
			listRuns: (): ArkaRun[] => {
				polls++;
				const active = launched.at(-1);
				if (!active) return [];
				if (exited) return [{ name: active, pane: "%1", kind: "exited", exitCode: 1, outcome: "interrupted" }];
				if (polls === 2) queueMicrotask(() => abort.abort());
				return [{ name: active, pane: "%1", kind: "running" }];
			},
			stopRun: (run) => {
				stopped.push(run.name);
				exited = true;
			},
		},
	});

	assert.deepEqual(launched, ["arka-first-deadbeef"], "aborted suite must not start queued second trial");
	assert.deepEqual(stopped, ["arka-first-deadbeef"], "abort must request graceful stop on active tmux trial");
	assert.equal(summary.results.length, 1);
	assert.equal((summary.results[0] as SuiteTrialResult).stopReason, "interrupted");
});

test("CLI `arka suite --dry-run` validates and lists expanded trials without launching", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "arka-suite-cli-")));
	try {
		const ws = join(root, "ws");
		mkdirSync(ws);
		const yamlPath = join(root, "exp.yaml");
		writeFileSync(yamlPath, [
			"name: dry-run-check",
			"runs:",
			"  - name: alpha",
			"    workspace: ./ws",
			"    task: Say hi",
			"    model: anthropic/claude-sonnet-4-6",
			"    judge_model: anthropic/claude-opus-4-6",
		].join("\n"));
		const res = spawnSync(process.execPath, [cli, "suite", yamlPath, "--dry-run"], { encoding: "utf8", timeout: 15_000 });
		assert.equal(res.status, 0, res.stderr);
		assert.match(res.stdout, /Suite: dry-run-check \(1 trial\(s\)/);
		assert.match(res.stdout, /- alpha: model=anthropic\/claude-sonnet-4-6 judge=anthropic\/claude-opus-4-6/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
