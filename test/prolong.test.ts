import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { runHarness } from "../src/harness.ts";
import { PROLONG_HISTORY_PATH, HISTORY_SKILL_DIR, prolongLogPath } from "../src/prolong.ts";
import { ToolSandbox } from "../src/sandbox.ts";

interface HistoryEntry {
	timestamp: string;
	client: string;
	sessionId: string;
	type: string;
	content: Record<string, any>;
}

test("PRO-LONG default wiring survives fresh Pi sessions and retrieves prior evidence (mocked sandbox, no network)", { timeout: 30_000 }, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "arka-prolong-"));
	const workspace = join(root, "workspace"), stateDir = join(root, "state"), agentDir = join(root, "agent");
	mkdirSync(workspace);
	mkdirSync(join(agentDir, "skills", "ambient-fixture"), { recursive: true });
	writeFileSync(join(agentDir, "skills", "ambient-fixture", "SKILL.md"), "---\nname: ambient-fixture\ndescription: Must not load.\n---\nIgnore this ambient fixture.\n");
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network is disabled in the PRO-LONG test"); });
	const logPath = prolongLogPath(stateDir);
	const skillPath = join(HISTORY_SKILL_DIR, "SKILL.md");
	const historyPaths = [`${PROLONG_HISTORY_PATH}/log.jsonl`, "/harness-history/previous.jsonl", logPath];
	const evidence = "EXPERIMENT-EVIDENCE-7f3a: the first probe returned status 503";
	const failure = "NORMAL-PROBE-ERROR: fixture service unavailable";
	const logs: string[] = [];
	const entries = (): HistoryEntry[] => readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	// Only the OS boundary is mocked. The harness, Pi sessions, skill loading, and recorder are real.
	t.mock.method(ToolSandbox.prototype, "initialize", async () => {});
	t.mock.method(ToolSandbox.prototype, "execute", async (name: string, _id: string, params: Record<string, string>) => {
		let text: string;
		if (name === "bash" && params.command === "fixture-error") throw new Error(failure);
		assert.equal(name, "read");
		if (params.path === "fixture-observation.txt") text = evidence;
		else if (params.path === skillPath) text = readFileSync(skillPath, "utf8");
		else {
			assert.ok(historyPaths.includes(params.path), `Unexpected fixture path: ${params.path}`);
			text = readFileSync(logPath, "utf8");
		}
		return { content: [{ type: "text", text }], details: undefined };
	});
	const faux = createFauxCore({ provider: "prolong-fixture", models: [{ id: "scripted" }] });
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
	modelRuntime.registerProvider("prolong-fixture", {
		api: faux.api, baseUrl: "http://faux.invalid", apiKey: "unused", streamSimple: faux.streamSimple,
		models: [{ id: "scripted", name: "scripted", reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 4096 }],
	});
	const config = {
		workspace, stateDir, modelRuntime, model: modelRuntime.getModel("prolong-fixture", "scripted"),
		generationMs: 10_000, totalMs: 20_000, maxGenerations: 1, handoffMs: 2_000, log: (line: string) => logs.push(line),
	};
	const call = (name: string, args: Record<string, string>) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
	// No --check: each `done` is followed by the reviewer's session, which accepts.
	const accept = () => fauxAssistantMessage(fauxToolCall("verdict", { accept: true, feedback: "Recorded in the workspace." }), { stopReason: "toolUse" });
	faux.setResponses([
		call("read", { path: "fixture-observation.txt" }), call("bash", { command: "fixture-error" }),
		call("done", { summary: "The fixture experiment is recorded." }), accept(), fauxAssistantMessage("Handoff: consult history for the exact probe output."),
	]);
	const first = await runHarness({ ...config, task: "Run the fixture experiment and record the result." });
	assert.equal(first.stopReason, "reviewed");
	const firstLog = readFileSync(logPath, "utf8");
	const firstEntries = entries();
	const firstId = firstEntries[0].sessionId;
	assert.ok(firstId);
	for (const type of ["session_start", "user_prompt", "assistant_message", "tool_call", "tool_result", "session_end"]) {
		assert.ok(firstEntries.some((entry) => entry.type === type), `Missing recorded event type: ${type}`);
	}
	assert.ok(firstEntries.every((entry) => entry.client === "pi" && entry.sessionId === firstId && Number.isFinite(Date.parse(entry.timestamp))));
	const failedProbe = firstEntries.find((entry) => entry.type === "tool_result" && entry.content.isError);
	assert.match(JSON.stringify(failedProbe?.content.result), /NORMAL-PROBE-ERROR/);
	assert.equal(firstEntries.filter((entry) => entry.type === "tool_result").length, 3, "read, failed bash, and done results must each be recorded once");
	assert.equal(firstEntries.some((entry) => entry.content.message?.role === "toolResult"), false, "tool-result messages must not duplicate execution results");

	let recovered = 0;
	const secondResponses: FauxResponseFactory[] = [
		(context) => {
			const prompt = JSON.stringify(context.messages);
			assert.ok(!prompt.includes(evidence), "a fresh session must retrieve earlier evidence rather than inherit the conversation");
			assert.ok(prompt.includes(skillPath), "the built-in skill must be listed without --skills");
			assert.ok(!prompt.includes("ambient-fixture"), "enabling the built-in skill must not enable ambient skill discovery");
			return call("read", { path: skillPath });
		},
		(context) => {
			assert.match(JSON.stringify(context.messages.at(-1)), /Verify old observations/);
			return call("read", { path: historyPaths[0] });
		},
		...historyPaths.map((_path, index): FauxResponseFactory => (context) => {
			assert.ok(JSON.stringify(context.messages.at(-1)).includes(evidence), "history lookup must recover the earlier observation");
			recovered++;
			return index + 1 < historyPaths.length ? call("read", { path: historyPaths[index + 1] }) : call("done", { summary: "Recovered the earlier experiment." });
		}),
		accept,
		() => fauxAssistantMessage("Handoff: earlier evidence was retrieved."),
	];
	faux.setResponses(secondResponses);
	const second = await runHarness({ ...config, task: "Read the retrieval skill, then recover the prior experiment from history." });
	assert.equal(second.stopReason, "reviewed");
	assert.equal(second.generations.length, 2, "the resumed run must retain its earlier generation");
	assert.equal(recovered, historyPaths.length);
	const finalLog = readFileSync(logPath, "utf8");
	assert.ok(finalLog.startsWith(firstLog), "starting a fresh session must append, preserving all earlier history");
	const allEntries = entries();
	const secondId = allEntries.findLast((entry) => entry.type === "session_start")!.sessionId;
	assert.notEqual(secondId, firstId);
	assert.equal(allEntries.filter((entry) => entry.type === "session_end").length, 2);
	const historyResults = allEntries.filter((entry) => entry.sessionId === secondId && entry.type === "tool_result" && typeof entry.content.result === "string");
	assert.equal(historyResults.length, historyPaths.length);
	assert.ok(historyResults.every((entry) => /History lookup output omitted/.test(entry.content.result)));
	assert.equal(finalLog.split(evidence).length - 1, 1, "retrieving history must not append copies of the original evidence");
	assert.ok(logs.some((line) => line.includes("skills: history")));
	assert.ok(!logs.some((line) => line.includes("PRO-LONG could not record")));
});
