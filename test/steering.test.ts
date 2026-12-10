import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { runHarness } from "../src/harness.ts";
import { loadNotebook } from "../src/notebook.ts";
import { ToolSandbox } from "../src/sandbox.ts";
import { RunControl } from "../src/control.ts";

type Context = { messages: { role: string }[] };
const transcript = (context: Context) => JSON.stringify(context.messages);
const lastUser = (context: Context) => JSON.stringify(context.messages.findLast((message) => message.role === "user"));

test("operator messages reach a working agent, reopen a finished one, skip the handoff, and open the next session", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "arka-steering-"));
	const workspace = join(root, "workspace"), stateDir = join(root, "state"), agentDir = join(root, "agent");
	mkdirSync(workspace);
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network is disabled in this test"); });
	t.mock.method(ToolSandbox.prototype, "initialize", async () => {});
	t.mock.method(ToolSandbox.prototype, "command", async () => ({ passed: false, output: "not yet" })); // forces a second session

	const logged: string[] = [];
	const control = new RunControl({ log: (line) => logged.push(line) });
	const faux = createFauxCore({ provider: "steering-fixture", models: [{ id: "scripted" }] });
	faux.setResponses([
		// Session 1, while working: the message is steered in after the current tool call.
		() => { control.steer("STEER-1 use the fallback parser"); return fauxAssistantMessage(fauxToolCall("note", { text: "trying" }), { stopReason: "toolUse" }); },
		(context: Context) => {
			assert.match(lastUser(context), /STEER-1/, "a steered message arrives before the next model call");
			// Sent just as the agent declares itself finished.
			control.steer("STEER-2 also add tests");
			return fauxAssistantMessage(fauxToolCall("done", { summary: "Parser updated." }), { stopReason: "toolUse" });
		},
		(context: Context) => {
			assert.match(lastUser(context), /STEER-2/, "a message sent as the agent finished reopens the session");
			return fauxAssistantMessage(fauxToolCall("done", { summary: "Parser updated and tested." }), { stopReason: "toolUse" });
		},
		(context: Context) => {
			assert.match(lastUser(context), /not accepted[\s\S]*not yet/, "a failing check at `done` sends its output back");
			return fauxAssistantMessage(fauxToolCall("done", { summary: "Parser updated and tested." }), { stopReason: "toolUse" });
		},
		// Session 1 handoff: a message sent now must wait, even across the handoff's own tool call.
		(context: Context) => {
			assert.match(lastUser(context), /Your time for this generation is up/);
			control.steer("STEER-3 next session: check edge cases");
			return fauxAssistantMessage(fauxToolCall("end_handoff", {}), { stopReason: "toolUse" });
		},
		(context: Context) => {
			assert.doesNotMatch(transcript(context), /STEER-3/, "operator messages never enter a handoff");
			return fauxAssistantMessage("HANDOFF-1: parser updated and tested.");
		},
		// Session 2 opens with the held message, after the task.
		(context: Context) => {
			assert.match(lastUser(context), /Fix the build[\s\S]*Message from the operator[\s\S]*STEER-3/);
			return fauxAssistantMessage(fauxToolCall("done", { summary: "Edge cases checked." }), { stopReason: "toolUse" });
		},
		() => fauxAssistantMessage(fauxToolCall("done", { summary: "Edge cases checked." }), { stopReason: "toolUse" }),
		() => fauxAssistantMessage("HANDOFF-2: edge cases checked."),
	]);
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
	modelRuntime.registerProvider("steering-fixture", { api: faux.api, baseUrl: "http://faux.invalid", apiKey: "unused", streamSimple: faux.streamSimple,
		models: [{ id: "scripted", name: "scripted", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }] });

	const result = await runHarness({
		task: "Fix the build", workspace, stateDir, modelRuntime, model: modelRuntime.getModel("steering-fixture", "scripted"),
		generationMs: 10000, totalMs: 60000, maxGenerations: 2, handoffMs: 2000, checkCommand: "fixture-check", log() {}, control,
	});

	assert.equal(result.stopReason, "max_generations");
	const records = loadNotebook(join(stateDir, "notebook.jsonl"));
	assert.deepEqual(records.map((record) => [record.endReason, record.doneClaim]), [["done", "Parser updated and tested."], ["done", "Edge cases checked."]]);
	assert.match(records[0].summary, /^HANDOFF-1/);
	assert.equal(control.take(), undefined, "every message was delivered");
	assert.deepEqual(logged, ["[you] STEER-1 use the fallback parser", "[you] STEER-2 also add tests", "[you] STEER-3 next session: check edge cases (held for the next session)"]);
});
