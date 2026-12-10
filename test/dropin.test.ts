/**
 * Dropping in, end to end against a scripted model: `/in` interrupts a long step, the session file is handed to a
 * stand-in for the operator's Pi (a second SessionManager on the same file, as stock `pi --session` is), and the
 * harness reopens that file and finishes the task with the operator's turn in context.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFauxCore, type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { operatorPiArgs, type OperatorSessionRequest } from "../src/dropin.ts";
import { type HarnessConfig, runHarness } from "../src/harness.ts";
import { Steering } from "../src/steering.ts";

test("/in hands the session file to the operator and the run continues with their turn", { timeout: 300_000 }, async () => {
	const workspace = mkdtempSync(join(tmpdir(), "arka-dropin-"));
	process.env.PI_CODING_AGENT_DIR = join(workspace, ".pi-agent");
	const toolCall = (name: string, args: Record<string, string>) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
	let sawOperatorTurn = false, wrote = false;
	const script: FauxResponseFactory = (context) => {
		const transcript = JSON.stringify(context.messages);
		if (transcript.includes("Your time for this generation is up")) return fauxAssistantMessage("HANDOFF");
		if (!transcript.includes("The operator has left")) return toolCall("bash", { command: "sleep 120" }); // a long step to drop into
		sawOperatorTurn ||= transcript.includes("OPERATOR: put ok in solved.txt") && transcript.includes("AGENT: will do");
		if (wrote) return toolCall("done", { summary: "wrote solved.txt" });
		wrote = true;
		return toolCall("write", { path: "solved.txt", content: "ok\n" });
	};
	const faux = createFauxCore({ provider: "faux", models: [{ id: "scripted" }] });
	faux.setResponses(Array(50).fill(script));
	const modelRuntime = await ModelRuntime.create({ authPath: join(workspace, ".pi-agent", "auth.json"), modelsPath: null });
	modelRuntime.registerProvider("faux", {
		baseUrl: "http://localhost:0", api: faux.api, apiKey: "unused", streamSimple: faux.streamSimple,
		models: [{ id: "scripted", name: "scripted", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 4096 }],
	});

	const logs: string[] = [];
	const steering = new Steering((line) => logs.push(line));
	const requests: OperatorSessionRequest[] = [];
	const config: HarnessConfig = {
		task: "Make the grader pass.", workspace, stateDir: mkdtempSync(join(tmpdir(), "arka-dropin-state-")),
		modelRuntime, model: modelRuntime.getModel("faux", "scripted"),
		generationMs: 240_000, totalMs: 280_000, maxGenerations: 1, handoffMs: 20_000,
		checkCommand: "test -f solved.txt",
		log: (line) => { logs.push(line); if (line.includes("→ bash")) setTimeout(() => steering.send("/in"), 500); },
		steering,
		operatorSession: async (request) => {
			requests.push(request);
			const theirs = SessionManager.open(request.sessionFile);
			const text = (role: string, value: string) => ({ role, content: [{ type: "text", text: value }], timestamp: Date.now() }) as any;
			theirs.appendMessage(text("user", "OPERATOR: put ok in solved.txt"));
			theirs.appendMessage({ ...text("assistant", "AGENT: will do"), api: faux.api, provider: "faux", model: "scripted", stopReason: "stop",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
			await new Promise((resolve) => setTimeout(resolve, 1500));
			return { idleTimeout: false };
		},
	};

	const started = Date.now();
	const result = await runHarness(config);
	const [gen] = result.generations;
	assert.equal(result.stopReason, "check_passed", logs.join("\n"));
	assert.equal(requests.length, 1);
	assert.ok(sawOperatorTurn, "the reopened session must carry the operator's turn");
	assert.equal(gen.operator?.dropIns, 1);
	assert.ok(gen.operator!.ms >= 1500);
	assert.equal(gen.error, undefined, "the /in interrupt is not a provider error");
	assert.ok(Date.now() - started < 110_000, "the sleep 120 step was interrupted, not waited out");
	assert.equal(readFileSync(join(workspace, "solved.txt"), "utf8"), "ok\n");
	// One file, one conversation: the harness reopened the operator's file instead of starting another.
	assert.equal(SessionManager.open(requests[0].sessionFile).getEntries().filter((e: any) => e.type === "message" && e.message.role === "user").length >= 3, true);

	const args = operatorPiArgs(requests[0], "/state/prompt.md");
	for (const flag of ["--session", "--no-extensions", "--no-skills", "--no-context-files", "--no-approve", "--extension", "--tools", "--append-system-prompt"]) assert.ok(args.includes(flag), flag);
	assert.equal(args[args.indexOf("--tools") + 1], "read,write,edit,bash,grep,find,ls,note");
	assert.equal(args[args.indexOf("--model") + 1], "faux/scripted");
});
