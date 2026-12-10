/**
 * Goal-mode behavior against a scripted model: how a `done` claim is verified (reviewer without --check, the check
 * itself with --check), what the agent hears when it fails, and how `blocked` stops a run for the operator.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { type HarnessConfig, runHarness } from "../src/harness.ts";
import { loadNotebook } from "../src/notebook.ts";
import { ToolSandbox } from "../src/sandbox.ts";

// pi-ai 1.5 sends the system prompt and the tool set as system messages inside the transcript.
type Message = { role: string; toolsAdded?: { name: string }[]; toolsRemoved?: { name: string }[] };
type Context = { messages: Message[] };
const lastUser = (context: Context) => JSON.stringify(context.messages.findLast((message) => message.role === "user"));
const systemText = (context: Context) => JSON.stringify(context.messages.filter((message) => message.role === "system"));
/** Replays the system messages' tool changes into the tool set the model has now. */
const toolNames = (context: Context) => {
	const tools = new Set<string>();
	for (const message of context.messages) {
		for (const tool of message.toolsAdded ?? []) tools.add(tool.name);
		for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
	}
	return [...tools].sort();
};
const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const handoff = (text: string) => (context: Context) => {
	assert.match(lastUser(context), /Your time for this generation is up/);
	return fauxAssistantMessage(text);
};

/** A scripted model, a mocked sandbox, and one fresh workspace per run. */
async function fixture(t: TestContext, provider: string) {
	const root = mkdtempSync(join(tmpdir(), "arka-verify-"));
	const agentDir = join(root, "agent");
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network is disabled in this test"); });
	t.mock.method(ToolSandbox.prototype, "initialize", async () => {});
	const faux = createFauxCore({ provider, models: [{ id: "scripted" }] });
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
	modelRuntime.registerProvider(provider, { api: faux.api, baseUrl: "http://faux.invalid", apiKey: "unused", streamSimple: faux.streamSimple,
		models: [{ id: "scripted", name: "scripted", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }] });
	const logged: string[] = [];
	let runs = 0;
	const run = async (config: Partial<HarnessConfig> = {}) => {
		const dir = join(root, `run-${++runs}`), workspace = join(dir, "workspace"), stateDir = join(dir, "state");
		mkdirSync(workspace, { recursive: true });
		const result = await runHarness({
			task: "Write the report with three sections.", workspace, stateDir, modelRuntime, model: modelRuntime.getModel(provider, "scripted"),
			generationMs: 10_000, totalMs: 60_000, maxGenerations: 3, handoffMs: 2_000, log: (line) => logged.push(line), ...config,
		});
		return { result, records: loadNotebook(join(stateDir, "notebook.jsonl")) };
	};
	return { faux, run, logged };
}

test("without --check, a read-only reviewer judges `done`; its findings send the agent back, and two rejections end the session", async (t) => {
	const { faux, run, logged } = await fixture(t, "review-fixture");
	t.mock.method(ToolSandbox.prototype, "command", async () => assert.fail("no --check: nothing may run a check"));
	faux.setResponses([
		() => call("done", { summary: "Report written." }),
		(context: Context) => {
			assert.deepEqual(toolNames(context), ["find", "grep", "ls", "read", "verdict"], "the reviewer can read, but not write or run anything");
			assert.match(lastUser(context), /Write the report with three sections\.[\s\S]*<claim>\\nReport written\.\\n<\/claim>/);
			return call("verdict", { accept: false, feedback: "REVIEW-1: section 3 is missing." });
		},
		(context: Context) => {
			assert.match(lastUser(context), /not accepted[\s\S]*REVIEW-1/, "the agent hears the reviewer's findings in the same session");
			return call("done", { summary: "Added section 3." });
		},
		() => call("verdict", { accept: false, feedback: "REVIEW-2: section 3 is empty." }),
		handoff("HANDOFF-1"), // a second rejection ends the session
		(context: Context) => {
			assert.match(systemText(context), /review REJECTED[\s\S]*The reviewer rejected it:\\nREVIEW-2/, "a fresh session inherits the last findings");
			return call("done", { summary: "Section 3 filled in." });
		},
		() => call("verdict", { accept: true, feedback: "All three sections are present." }),
		handoff("HANDOFF-2"),
	]);
	const { result, records } = await run();
	assert.equal(result.success, true);
	assert.equal(result.stopReason, "reviewed");
	assert.deepEqual(records.map((record) => [record.endReason, record.review?.accepted, record.doneClaim]),
		[["done", false, "Added section 3."], ["done", true, "Section 3 filled in."]]);
	assert.ok(logged.includes("[gen 1] review REJECTED: REVIEW-1: section 3 is missing."));
});

test("with --check, `done` runs the check at once and a pass is reused after the handoff; `blocked` stops the run", async (t) => {
	const { faux, run, logged } = await fixture(t, "check-fixture");
	let checks = 0;
	t.mock.method(ToolSandbox.prototype, "command", async () => checks++ === 0 ? { passed: false, output: "FAIL: 2 of 5 tests" } : { passed: true, output: "5 passed" });
	faux.setResponses([
		() => call("done", { summary: "Tests fixed." }),
		(context: Context) => {
			assert.match(lastUser(context), /not accepted[\s\S]*`fixture-check` failed[\s\S]*FAIL: 2 of 5 tests/);
			return call("done", { summary: "Fixed the last two." });
		},
		handoff("HANDOFF-1"),
	]);
	const checked = await run({ checkCommand: "fixture-check" });
	assert.equal(checked.result.stopReason, "check_passed");
	assert.equal(checks, 2, "the passing check at `done` is the generation's verdict; it is not run again after the handoff");
	assert.deepEqual(checked.records[0].check, { passed: true, output: "5 passed" });

	// Blocked: the run stops after this session even with sessions left, and says what it needs.
	const need = "Grant read access to the private artifact repository.";
	faux.setResponses([() => call("blocked", { need, tried: "curl returned HTTP 401 Unauthorized." }), handoff("HANDOFF-B")]);
	const blocked = await run();
	assert.equal(blocked.result.success, false);
	assert.equal(blocked.result.stopReason, "blocked");
	assert.equal(blocked.result.generations.length, 1, "a fresh agent would hit the same wall");
	assert.deepEqual(blocked.records[0].blocked, { need, tried: "curl returned HTTP 401 Unauthorized." });
	assert.equal(blocked.records[0].endReason, "blocked");
	assert.ok(logged.includes(`[gen 1] needs the operator: ${need}`));
});

test("with both --check and a separate judgeModel, check must pass first and the separate judge must also accept", async (t) => {
	const { faux, run } = await fixture(t, "worker-combo");
	const root = mkdtempSync(join(tmpdir(), "arka-combo-judge-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const judgeFaux = createFauxCore({ provider: "judge-combo", models: [{ id: "judge-v2" }] });
	const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null });
	modelRuntime.registerProvider("worker-combo", {
		api: faux.api, baseUrl: "http://worker.invalid", apiKey: "unused", streamSimple: faux.streamSimple,
		models: [{ id: "scripted", name: "scripted", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
	});
	modelRuntime.registerProvider("judge-combo", {
		api: judgeFaux.api, baseUrl: "http://judge.invalid", apiKey: "unused", streamSimple: judgeFaux.streamSimple,
		models: [{ id: "judge-v2", name: "judge-v2", reasoning: false, input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
	});

	let checks = 0;
	t.mock.method(ToolSandbox.prototype, "command", async () => {
		checks++;
		return { passed: true, output: "tests ok" };
	});
	faux.setResponses([
		() => call("done", { summary: "First attempt." }),
		(context: Context) => {
			assert.match(lastUser(context), /JUDGE-REJECT/, "worker receives the separate judge's rejection even though check passed");
			return call("done", { summary: "Second attempt with polish." });
		},
		handoff("HANDOFF-COMBO"),
	]);
	judgeFaux.setResponses([
		(context: Context) => {
			assert.match(lastUser(context), /Require screenshot verification/);
			return call("verdict", { accept: false, feedback: "JUDGE-REJECT: missing screenshot." });
		},
		() => call("verdict", { accept: true, feedback: "Screenshot verified." }),
	]);

	const { result, records } = await run({
		modelRuntime,
		model: modelRuntime.getModel("worker-combo", "scripted"),
		judgeModel: modelRuntime.getModel("judge-combo", "judge-v2"),
		judgePrompt: "Require screenshot verification.",
		checkCommand: "fixture-check",
	});
	assert.equal(result.success, true);
	assert.equal(result.stopReason, "check_passed");
	assert.equal(checks, 2);
	assert.equal(records[0].check?.passed, true);
	assert.equal(records[0].review?.accepted, true);
	assert.equal(records[0].review?.model, "judge-combo/judge-v2");
});
