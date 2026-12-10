/**
 * Tests separate LLM judge model routing, custom judge rubric, `--base-url --vision` model
 * capabilities, and combined check+judge result verification (runs on macOS & Linux).
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { resolveModelOnRuntime } from "../src/model.ts";
import { appendRecord, type GenerationRecord } from "../src/notebook.ts";
import { reviewClaim } from "../src/review.ts";
import { formatRunResult, readRunResult } from "../src/run-result.ts";
import type { ToolSandbox } from "../src/sandbox.ts";

test("resolveModelOnRuntime configures vision on --base-url models and isolates worker vs judge local providers", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "arka-model-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null });

	const textOnly = resolveModelOnRuntime(runtime, { model: "qwen-text", baseUrl: "http://127.0.0.1:8001/v1", contextWindow: 65536 });
	assert.deepEqual(textOnly?.input, ["text"]);
	assert.equal(textOnly?.provider, "local");

	const visionWorker = resolveModelOnRuntime(runtime, { model: "qwen-vl", baseUrl: "http://127.0.0.1:8001/v1", contextWindow: 65536, vision: true });
	assert.deepEqual(visionWorker?.input, ["text", "image"]);

	const visionJudge = resolveModelOnRuntime(
		runtime,
		{ model: "judge-vl", baseUrl: "http://127.0.0.1:8002/v1", contextWindow: 32768, vision: true },
		{ localProvider: "local-judge", flagPrefix: "--judge-" },
	);
	assert.equal(visionJudge?.provider, "local-judge");
	assert.deepEqual(visionJudge?.input, ["text", "image"]);
	assert.equal(runtime.getModel("local", "qwen-vl")?.id, "qwen-vl", "judge provider must not clobber worker provider");

	assert.throws(
		() => resolveModelOnRuntime(runtime, { baseUrl: "http://127.0.0.1:8002/v1", contextWindow: 32768 }, { flagPrefix: "--judge-" }),
		/--judge-base-url needs --judge-model/,
	);
	assert.throws(
		() => resolveModelOnRuntime(runtime, { model: "no-slash", contextWindow: 32768 }, { flagPrefix: "--judge-" }),
		/--judge-model must be provider\/id/,
	);
});

test("reviewClaim invokes a separate judge model with custom rubric and records judge model ID", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "arka-judge-"));
	const workspace = join(root, "workspace"), agentDir = join(root, "agent");
	mkdirSync(workspace);
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network disabled in judge test"); });

	const workerFaux = createFauxCore({ provider: "worker-fixture", models: [{ id: "worker-v1" }] });
	const judgeFaux = createFauxCore({ provider: "judge-fixture", models: [{ id: "judge-v2" }] });
	workerFaux.setResponses([() => { throw new Error("worker model must never be called when a separate judge model is set"); }]);

	let sawRubric = false;
	let judgeCalls = 0;
	judgeFaux.setResponses([
		(context: { messages: unknown[] }) => {
			judgeCalls++;
			const promptText = JSON.stringify(context.messages);
			sawRubric = promptText.includes("Additional judging criteria") && promptText.includes("Verify chart.png has legible axis labels");
			return fauxAssistantMessage(fauxToolCall("verdict", { accept: true, feedback: "Inspected chart.png and report.md; all criteria met." }), { stopReason: "toolUse" });
		},
	]);

	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
	modelRuntime.registerProvider("worker-fixture", {
		api: workerFaux.api, baseUrl: "http://worker.invalid", apiKey: "unused", streamSimple: workerFaux.streamSimple,
		models: [{ id: "worker-v1", name: "worker-v1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
	});
	modelRuntime.registerProvider("judge-fixture", {
		api: judgeFaux.api, baseUrl: "http://judge.invalid", apiKey: "unused", streamSimple: judgeFaux.streamSimple,
		models: [{ id: "judge-v2", name: "judge-v2", reasoning: false, input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
	});

	const fakeSandbox = {
		extension: () => () => {},
	} as unknown as ToolSandbox;

	const verdict = await reviewClaim({
		task: "Generate chart.png and report.md.",
		claim: "Generated chart.png and summarized findings in report.md.",
		agent: { model: modelRuntime.getModel("worker-fixture", "worker-v1"), thinkingLevel: "low" },
		model: modelRuntime.getModel("judge-fixture", "judge-v2"),
		rubric: "Verify chart.png has legible axis labels.",
		workspace,
		modelRuntime,
		settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
		sandbox: fakeSandbox,
		signal: new AbortController().signal,
		log() {},
	});

	assert.equal(judgeCalls, 1);
	assert.equal(sawRubric, true, "custom rubric must appear in the judge prompt");
	assert.deepEqual(verdict, {
		accepted: true,
		feedback: "Inspected chart.png and report.md; all criteria met.",
		model: "judge-fixture/judge-v2",
	});
});

test("run-result requires both check pass and judge acceptance when both are present", (t) => {
	const root = mkdtempSync(join(tmpdir(), "arka-judge-result-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const notebook = join(root, "notebook.jsonl");

	const rejected: GenerationRecord = {
		generation: 1,
		startedAt: "2026-01-01T00:00:00.000Z",
		endedAt: "2026-01-01T00:05:00.000Z",
		endReason: "done",
		summary: "Tests pass.",
		notes: [],
		doneClaim: "All tests pass.",
		check: { passed: true, output: "ok" },
		review: { accepted: false, feedback: "Missing visual polish", model: "judge/v2" },
	};
	appendRecord(notebook, rejected);
	const rejectedFooter = formatRunResult({ success: true, stopReason: "check_passed", generations: [rejected] }, notebook);
	assert.match(rejectedFooter, /NOT SOLVED/);
	assert.equal(readRunResult(rejectedFooter), undefined);

	const accepted: GenerationRecord = {
		...rejected,
		generation: 2,
		endedAt: "2026-01-01T00:10:00.000Z",
		review: { accepted: true, feedback: "Looks great", model: "judge/v2" },
	};
	appendRecord(notebook, accepted);
	const acceptedFooter = formatRunResult({ success: true, stopReason: "check_passed", generations: [rejected, accepted] }, notebook);
	assert.match(acceptedFooter, /VERIFIED \(check_passed\)/);
	const parsed = readRunResult(acceptedFooter);
	assert.equal(parsed?.kind, "verified");
	assert.equal(parsed?.generation, 2);
});
