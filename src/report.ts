/**
 * Experiment reporting: extracts token/cost/tool usage from Pi session transcripts, reads Arka
 * notebooks, and writes machine-readable `results.jsonl`, `summary.md`, and a self-contained static
 * `report.html` (zero external assets, strict HTML escaping).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { StopReason } from "./harness.ts";
import { loadNotebook, type GenerationRecord } from "./notebook.ts";

export interface UsageStats {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	costUsd: number;
	turns: number;
	toolCalls: number;
}

export interface SuiteMeta {
	name: string;
	configPath?: string;
	startedAt: string;
	finishedAt?: string;
	concurrency: number;
	mode: "tmux" | "headless" | "single";
	totalTrials: number;
}

export interface SuiteTrialResult {
	id: string;
	name: string;
	taskName?: string;
	variantName?: string;
	repeatIndex?: number;
	model?: string;
	judgeModel?: string;
	check?: string;
	workspace: string;
	stateDir: string;
	tmuxSession?: string;
	logFile?: string;
	startedAt: string;
	endedAt: string;
	durationMs: number;
	exitCode: number | null;
	success: boolean;
	stopReason: StopReason | "error" | "unknown";
	generations: GenerationRecord[];
	usage: UsageStats;
	launchError?: string;
}

export function emptyUsage(): UsageStats {
	return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costUsd: 0, turns: 0, toolCalls: 0 };
}

function addUsage(target: UsageStats, usage: unknown): void {
	if (!usage || typeof usage !== "object") return;
	const u = usage as Record<string, unknown>;
	const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : 0;
	const input = num(u.input);
	const output = num(u.output);
	const cacheRead = num(u.cacheRead);
	const cacheWrite = num(u.cacheWrite);
	const total = num(u.totalTokens) || (input + output + cacheRead + cacheWrite);
	target.inputTokens += input;
	target.outputTokens += output;
	target.cacheReadTokens += cacheRead;
	target.cacheWriteTokens += cacheWrite;
	target.totalTokens += total;
	if (u.cost && typeof u.cost === "object") {
		target.costUsd += num((u.cost as Record<string, unknown>).total);
	}
}

/** Aggregate assistant token usage, cost, turn count, and tool calls from `<stateDir>/sessions/*.jsonl`. */
export function extractSessionUsage(stateDir: string): UsageStats {
	const stats = emptyUsage();
	const sessionsDir = join(stateDir, "sessions");
	if (!existsSync(sessionsDir)) return stats;
	let files: string[];
	try {
		files = readdirSync(sessionsDir).filter((name) => name.endsWith(".jsonl")).sort();
	} catch {
		return stats;
	}
	for (const file of files) {
		let text: string;
		try { text = readFileSync(join(sessionsDir, file), "utf8"); } catch { continue; }
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			let entry: Record<string, unknown>;
			try { entry = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
			if (entry.type === "message" && entry.message && typeof entry.message === "object") {
				const msg = entry.message as Record<string, unknown>;
				if (msg.role === "assistant") {
					stats.turns += 1;
					addUsage(stats, msg.usage);
					if (Array.isArray(msg.content)) {
						for (const block of msg.content) {
							if (block && typeof block === "object" && (block as Record<string, unknown>).type === "toolCall") {
								stats.toolCalls += 1;
							}
						}
					}
				}
			} else if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") {
				addUsage(stats, entry.usage);
			}
		}
	}
	return stats;
}

/** Infer completion status and stop reason from exit code, tmux outcome label, and notebook records. */
export function inferTrialOutcome(options: {
	exitCode: number | null;
	paneOutcome?: StopReason;
	generations: GenerationRecord[];
	hasCheck: boolean;
	hasExplicitJudge: boolean;
	launchError?: string;
}): { success: boolean; stopReason: SuiteTrialResult["stopReason"] } {
	if (options.launchError) return { success: false, stopReason: "error" };
	const last = options.generations.at(-1);
	if (options.paneOutcome) {
		const success = options.paneOutcome === "check_passed" || options.paneOutcome === "reviewed";
		return { success: success && options.exitCode === 0, stopReason: options.paneOutcome };
	}
	if (last) {
		if (options.hasCheck) {
			if (last.check?.passed && (!options.hasExplicitJudge || last.review?.accepted) && options.exitCode === 0) {
				return { success: true, stopReason: "check_passed" };
			}
		} else if (last.endReason === "done" && last.review?.accepted && options.exitCode === 0) {
			return { success: true, stopReason: "reviewed" };
		}
		if (last.endReason === "blocked") return { success: false, stopReason: "blocked" };
		if (last.endReason === "interrupted") return { success: false, stopReason: "interrupted" };
		if (last.endReason === "error") return { success: false, stopReason: "error" };
	}
	if (options.exitCode === 0) return { success: true, stopReason: options.hasCheck ? "check_passed" : "reviewed" };
	return { success: false, stopReason: last?.endReason === "timeout" ? "time" : "unknown" };
}

export function formatDuration(ms: number): string {
	const totalSec = Math.max(0, Math.round(ms / 1000));
	const h = Math.floor(totalSec / 3600);
	const m = Math.floor((totalSec % 3600) / 60);
	const s = totalSec % 60;
	if (h > 0) return `${h}h ${m}m ${s}s`;
	if (m > 0) return `${m}m ${s}s`;
	return `${s}s`;
}

export function formatTokens(count: number): string {
	if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
	if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
	return String(count);
}

export function formatCost(usd: number): string {
	if (usd <= 0) return "—";
	if (usd < 0.01) return `$${usd.toFixed(4)}`;
	return `$${usd.toFixed(2)}`;
}

function mdCell(text: string): string {
	return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function summarizeVerdict(trial: SuiteTrialResult): string {
	if (trial.launchError) return `Error: ${trial.launchError}`;
	const last = trial.generations.at(-1);
	if (!last) return trial.stopReason;
	if (last.blocked) return `Blocked: ${last.blocked.need}`;
	if (last.error) return `Error: ${last.error}`;
	if (last.review) return `${last.review.accepted ? "Judge accepted" : "Judge rejected"}: ${last.review.feedback}`;
	if (last.check) return last.check.passed ? "Check passed" : `Check failed`;
	return last.doneClaim || last.summary.split("\n")[0] || last.endReason;
}

/** Render a concise Markdown summary table for a suite. */
export function renderSummaryMarkdown(meta: SuiteMeta, results: readonly SuiteTrialResult[]): string {
	const passed = results.filter((r) => r.success).length;
	const totalTokens = results.reduce((sum, r) => sum + r.usage.totalTokens, 0);
	const totalCost = results.reduce((sum, r) => sum + r.usage.costUsd, 0);
	const totalDuration = results.reduce((sum, r) => sum + r.durationMs, 0);
	const passRate = results.length ? `${Math.round((passed / results.length) * 100)}%` : "0%";

	const lines: string[] = [
		`# Arka Suite: ${meta.name}`,
		"",
		`- **Progress:** ${results.length}/${meta.totalTrials} completed`,
		`- **Passed:** ${passed}/${results.length} (${passRate})`,
		`- **Total trial time:** ${formatDuration(totalDuration)}`,
		`- **Tokens:** ${formatTokens(totalTokens)}${totalCost > 0 ? ` · **Cost:** ${formatCost(totalCost)}` : ""}`,
		`- **Started:** ${meta.startedAt}${meta.finishedAt ? ` · **Finished:** ${meta.finishedAt}` : ""}`,
		"",
		"| Trial | Status | Outcome | Gens | Duration | Tokens | Cost | Model | Judge | Summary |",
		"| --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- | --- |",
	];

	for (const trial of results) {
		const status = trial.success ? "PASS" : "FAIL";
		const lastReviewModel = trial.generations.at(-1)?.review?.model;
		const judge = trial.judgeModel || lastReviewModel || (trial.check ? "check only" : "same model");
		const summary = summarizeVerdict(trial).slice(0, 120);
		lines.push(
			`| ${mdCell(trial.name)} | ${status} | ${mdCell(trial.stopReason)} | ${trial.generations.length} | ${formatDuration(trial.durationMs)} | ${formatTokens(trial.usage.totalTokens)} | ${formatCost(trial.usage.costUsd)} | ${mdCell(trial.model || "default")} | ${mdCell(judge)} | ${mdCell(summary)} |`,
		);
	}

	// If matrix variants exist, add a per-variant aggregate table.
	const variants = new Map<string, SuiteTrialResult[]>();
	for (const trial of results) {
		if (!trial.variantName) continue;
		const list = variants.get(trial.variantName) ?? [];
		list.push(trial);
		variants.set(trial.variantName, list);
	}
	if (variants.size > 1) {
		lines.push("", "## By Variant", "", "| Variant | Passed | Pass Rate | Avg Duration | Total Tokens | Total Cost |", "| --- | ---: | ---: | ---: | ---: | ---: |");
		for (const [variant, list] of variants) {
			const vPass = list.filter((r) => r.success).length;
			const avgMs = list.reduce((s, r) => s + r.durationMs, 0) / list.length;
			const vTok = list.reduce((s, r) => s + r.usage.totalTokens, 0);
			const vCost = list.reduce((s, r) => s + r.usage.costUsd, 0);
			lines.push(`| ${mdCell(variant)} | ${vPass}/${list.length} | ${Math.round((vPass / list.length) * 100)}% | ${formatDuration(avgMs)} | ${formatTokens(vTok)} | ${formatCost(vCost)} |`);
		}
	}

	return `${lines.join("\n")}\n`;
}

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function renderGenerationHtml(gen: GenerationRecord): string {
	const badges: string[] = [`<span class="chip">${escapeHtml(gen.endReason)}</span>`];
	if (gen.check) {
		badges.push(`<span class="chip ${gen.check.passed ? "pass" : "fail"}">check ${gen.check.passed ? "passed" : "failed"}</span>`);
	}
	if (gen.review) {
		const who = gen.review.model ? ` (${escapeHtml(gen.review.model)})` : "";
		badges.push(`<span class="chip ${gen.review.accepted ? "pass" : "fail"}">judge ${gen.review.accepted ? "accepted" : "rejected"}${who}</span>`);
	}
	const duration = (() => {
		const ms = Date.parse(gen.endedAt) - Date.parse(gen.startedAt);
		return Number.isFinite(ms) && ms >= 0 ? formatDuration(ms) : "";
	})();
	const blocks: string[] = [];
	if (gen.doneClaim) blocks.push(`<div><strong>Done claim</strong><pre>${escapeHtml(gen.doneClaim)}</pre></div>`);
	if (gen.review) blocks.push(`<div><strong>Judge verdict</strong><pre>${escapeHtml(gen.review.feedback)}</pre></div>`);
	if (gen.check && gen.check.output.trim()) blocks.push(`<div><strong>Check output (tail)</strong><pre>${escapeHtml(gen.check.output.slice(-1500))}</pre></div>`);
	if (gen.blocked) blocks.push(`<div><strong>Blocked</strong><pre>Need: ${escapeHtml(gen.blocked.need)}\nTried: ${escapeHtml(gen.blocked.tried)}</pre></div>`);
	if (gen.error) blocks.push(`<div><strong>Error</strong><pre>${escapeHtml(gen.error)}</pre></div>`);
	blocks.push(`<div><strong>Handoff summary</strong><pre>${escapeHtml(gen.summary)}</pre></div>`);
	if (gen.notes.length) {
		blocks.push(`<div><strong>Working notes (${gen.notes.length})</strong><ul>${gen.notes.map((n) => `<li>${escapeHtml(n)}</li>`).join("")}</ul></div>`);
	}
	return `<div class="gen-card"><div class="gen-head"><strong>Gen ${gen.generation}</strong> ${badges.join(" ")}${duration ? `<span class="muted">${duration}</span>` : ""}</div>${blocks.join("")}</div>`;
}

/** Render a self-contained static HTML report with zero external requests or dependencies. */
export function renderReportHtml(meta: SuiteMeta, results: readonly SuiteTrialResult[]): string {
	const passed = results.filter((r) => r.success).length;
	const failed = results.length - passed;
	const passRate = results.length ? `${Math.round((passed / results.length) * 100)}%` : "0%";
	const totalTokens = results.reduce((sum, r) => sum + r.usage.totalTokens, 0);
	const totalCost = results.reduce((sum, r) => sum + r.usage.costUsd, 0);
	const totalDuration = results.reduce((sum, r) => sum + r.durationMs, 0);

	const rowsHtml = results.map((trial) => {
		const statusClass = trial.success ? "pass" : "fail";
		const lastReviewModel = trial.generations.at(-1)?.review?.model;
		const judge = trial.judgeModel || lastReviewModel || (trial.check ? "check only" : "same model");
		const details = [
			`<div class="meta-grid">`,
			`<span><strong>Workspace:</strong> <code>${escapeHtml(trial.workspace)}</code></span>`,
			`<span><strong>State:</strong> <code>${escapeHtml(trial.stateDir)}</code></span>`,
			trial.tmuxSession ? `<span><strong>tmux:</strong> <code>${escapeHtml(trial.tmuxSession)}</code></span>` : "",
			trial.logFile ? `<span><strong>Log:</strong> <code>${escapeHtml(trial.logFile)}</code></span>` : "",
			`<span><strong>Turns / Tool calls:</strong> ${trial.usage.turns} / ${trial.usage.toolCalls}</span>`,
			`<span><strong>Exit code:</strong> ${trial.exitCode ?? "—"}</span>`,
			`</div>`,
			trial.launchError ? `<div class="gen-card"><strong>Launch error</strong><pre>${escapeHtml(trial.launchError)}</pre></div>` : "",
			...trial.generations.map(renderGenerationHtml),
		].join("");

		return `<details class="trial" data-status="${statusClass}">
	<summary>
		<span class="chip ${statusClass}">${trial.success ? "PASS" : "FAIL"}</span>
		<span class="trial-name">${escapeHtml(trial.name)}</span>
		<span class="chip">${escapeHtml(trial.stopReason)}</span>
		<span class="muted">gens: ${trial.generations.length}</span>
		<span class="muted">${formatDuration(trial.durationMs)}</span>
		<span class="muted">${formatTokens(trial.usage.totalTokens)} tok${trial.usage.costUsd > 0 ? ` · ${formatCost(trial.usage.costUsd)}` : ""}</span>
		<span class="muted">${escapeHtml(trial.model || "default")} · judge: ${escapeHtml(judge)}</span>
	</summary>
	<div class="trial-body">${details}</div>
</details>`;
	}).join("\n");

	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Arka Suite — ${escapeHtml(meta.name)}</title>
<style>
:root { color-scheme: light dark; --bg: #0f1115; --card: #171a21; --border: #262b36; --fg: #e6e9ef; --muted: #9aa3b2; --pass: #22c55e; --fail: #ef4444; --accent: #60a5fa; }
@media (prefers-color-scheme: light) { :root { --bg: #f8fafc; --card: #ffffff; --border: #e2e8f0; --fg: #0f172a; --muted: #64748b; --pass: #16a34a; --fail: #dc2626; --accent: #2563eb; } }
* { box-sizing: border-box; }
body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--fg); line-height: 1.5; }
main { max-width: 1120px; margin: 0 auto; padding: 24px 20px 60px; }
h1 { margin: 0 0 4px; font-size: 1.5rem; }
.sub { color: var(--muted); font-size: 0.9rem; margin-bottom: 20px; }
.kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 20px; }
.kpi { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
.kpi-label { font-size: 0.78rem; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); }
.kpi-val { font-size: 1.4rem; font-weight: 700; margin-top: 2px; }
.filters { display: flex; gap: 8px; margin-bottom: 14px; flex-wrap: wrap; align-items: center; }
.filters button { background: var(--card); color: var(--fg); border: 1px solid var(--border); border-radius: 8px; padding: 6px 12px; cursor: pointer; font-size: 0.85rem; }
.filters button.active { border-color: var(--accent); color: var(--accent); font-weight: 600; }
.trial { background: var(--card); border: 1px solid var(--border); border-radius: 10px; margin-bottom: 10px; overflow: hidden; }
.trial summary { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; padding: 12px 16px; cursor: pointer; list-style: none; }
.trial summary::-webkit-details-marker { display: none; }
.trial-name { font-weight: 600; }
.trial-body { border-top: 1px solid var(--border); padding: 14px 16px; display: flex; flex-direction: column; gap: 12px; }
.meta-grid { display: flex; flex-wrap: wrap; gap: 8px 18px; font-size: 0.85rem; color: var(--muted); }
.gen-card { border: 1px solid var(--border); border-radius: 8px; padding: 12px; display: flex; flex-direction: column; gap: 8px; }
.gen-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.chip { display: inline-block; font-size: 0.75rem; font-weight: 600; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--border); }
.chip.pass { color: var(--pass); border-color: color-mix(in srgb, var(--pass) 50%, transparent); }
.chip.fail { color: var(--fail); border-color: color-mix(in srgb, var(--fail) 50%, transparent); }
.muted { color: var(--muted); font-size: 0.85rem; }
pre { margin: 4px 0 0; padding: 10px; background: var(--bg); border: 1px solid var(--border); border-radius: 6px; overflow-x: auto; white-space: pre-wrap; word-break: break-word; font-size: 0.82rem; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.83rem; }
ul { margin: 4px 0 0; padding-left: 20px; font-size: 0.86rem; }
.hidden { display: none; }
</style>
</head>
<body>
<main>
	<h1>Arka Suite: ${escapeHtml(meta.name)}</h1>
	<div class="sub">Started ${escapeHtml(meta.startedAt)}${meta.finishedAt ? ` · Finished ${escapeHtml(meta.finishedAt)}` : ""} · Mode: ${escapeHtml(meta.mode)} · Concurrency: ${meta.concurrency}</div>
	<section class="kpis">
		<div class="kpi"><div class="kpi-label">Completed</div><div class="kpi-val">${results.length} / ${meta.totalTrials}</div></div>
		<div class="kpi"><div class="kpi-label">Pass Rate</div><div class="kpi-val">${passRate} (${passed}✓ / ${failed}✗)</div></div>
		<div class="kpi"><div class="kpi-label">Trial Time</div><div class="kpi-val">${formatDuration(totalDuration)}</div></div>
		<div class="kpi"><div class="kpi-label">Tokens / Cost</div><div class="kpi-val">${formatTokens(totalTokens)}${totalCost > 0 ? ` · ${formatCost(totalCost)}` : ""}</div></div>
	</section>
	<div class="filters">
		<button class="active" data-filter="all">All (${results.length})</button>
		<button data-filter="pass">Passed (${passed})</button>
		<button data-filter="fail">Failed (${failed})</button>
	</div>
	<section id="trials">${rowsHtml || `<p class="muted">No completed trials yet.</p>`}</section>
</main>
<script>
for (const btn of document.querySelectorAll('.filters button')) {
	btn.addEventListener('click', () => {
		for (const b of document.querySelectorAll('.filters button')) b.classList.toggle('active', b === btn);
		const f = btn.dataset.filter;
		for (const el of document.querySelectorAll('.trial')) {
			el.classList.toggle('hidden', f !== 'all' && el.dataset.status !== f);
		}
	});
}
</script>
</body>
</html>
`;
}

/** Write `results.jsonl`, `summary.md`, and `report.html` into `outputDir`. */
export function writeSuiteReports(
	outputDir: string,
	meta: SuiteMeta,
	results: readonly SuiteTrialResult[],
): { resultsPath: string; summaryPath: string; htmlPath: string } {
	mkdirSync(outputDir, { recursive: true });
	const resultsPath = join(outputDir, "results.jsonl");
	const summaryPath = join(outputDir, "summary.md");
	const htmlPath = join(outputDir, "report.html");
	writeFileSync(resultsPath, results.map((r) => JSON.stringify(r)).join("\n") + (results.length ? "\n" : ""), { mode: 0o600 });
	writeFileSync(summaryPath, renderSummaryMarkdown(meta, results), { mode: 0o600 });
	writeFileSync(htmlPath, renderReportHtml(meta, results), { mode: 0o600 });
	return { resultsPath, summaryPath, htmlPath };
}

/**
 * Regenerate `summary.md` and `report.html` for either:
 *   - a suite output directory (containing `results.jsonl` and optionally `suite.json`), or
 *   - a single Arka state directory (containing `notebook.jsonl`).
 */
export function regenerateReportFromDir(targetDir: string): { summaryPath: string; htmlPath: string; results: SuiteTrialResult[] } {
	const dir = resolve(targetDir);
	const resultsPath = join(dir, "results.jsonl");
	const suiteMetaPath = join(dir, "suite.json");

	if (existsSync(resultsPath)) {
		const results: SuiteTrialResult[] = [];
		for (const line of readFileSync(resultsPath, "utf8").split("\n")) {
			if (!line.trim()) continue;
			results.push(JSON.parse(line) as SuiteTrialResult);
		}
		let meta: SuiteMeta = {
			name: basename(dir),
			startedAt: results[0]?.startedAt ?? new Date().toISOString(),
			finishedAt: results.at(-1)?.endedAt,
			concurrency: 1,
			mode: "tmux",
			totalTrials: results.length,
		};
		if (existsSync(suiteMetaPath)) {
			const parsed = JSON.parse(readFileSync(suiteMetaPath, "utf8")) as Partial<SuiteMeta>;
			meta = { ...meta, ...parsed, totalTrials: parsed.totalTrials ?? results.length };
		}
		const written = writeSuiteReports(dir, meta, results);
		return { summaryPath: written.summaryPath, htmlPath: written.htmlPath, results };
	}

	const notebookPath = join(dir, "notebook.jsonl");
	if (existsSync(notebookPath)) {
		const generations = loadNotebook(notebookPath);
		const usage = extractSessionUsage(dir);
		const startedAt = generations[0]?.startedAt ?? new Date().toISOString();
		const endedAt = generations.at(-1)?.endedAt ?? startedAt;
		const durationMs = Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)) || 0;
		const last = generations.at(-1);
		const hasCheck = generations.some((g) => g.check !== undefined);
		const hasJudge = generations.some((g) => g.review !== undefined);
		const success = Boolean(
			(hasCheck && last?.check?.passed && (!hasJudge || last?.review?.accepted))
			|| (!hasCheck && last?.endReason === "done" && last?.review?.accepted),
		);
		const stopReason: SuiteTrialResult["stopReason"] = success
			? (hasCheck ? "check_passed" : "reviewed")
			: last?.endReason === "blocked" ? "blocked"
				: last?.endReason === "interrupted" ? "interrupted"
					: last?.endReason === "error" ? "error"
						: "unknown";
		const trial: SuiteTrialResult = {
			id: basename(dir),
			name: basename(dir),
			workspace: dir,
			stateDir: dir,
			startedAt,
			endedAt,
			durationMs,
			exitCode: success ? 0 : 1,
			success,
			stopReason,
			generations,
			usage,
		};
		const meta: SuiteMeta = { name: basename(dir), startedAt, finishedAt: endedAt, concurrency: 1, mode: "single", totalTrials: 1 };
		const summaryPath = join(dir, "summary.md");
		const htmlPath = join(dir, "report.html");
		writeFileSync(summaryPath, renderSummaryMarkdown(meta, [trial]), { mode: 0o600 });
		writeFileSync(htmlPath, renderReportHtml(meta, [trial]), { mode: 0o600 });
		return { summaryPath, htmlPath, results: [trial] };
	}

	throw new Error(`No results.jsonl or notebook.jsonl found in ${dir}`);
}
