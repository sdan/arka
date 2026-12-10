import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime, createAgentSessionRuntime, createAgentSessionServices, createAgentSessionFromServices, SessionManager, SettingsManager, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { runHarness, terminalProviderError } from "../src/harness.ts";
import { loadNotebook } from "../src/notebook.ts";
import interactive from "../src/pi-extension.ts";
import { HANDOFF_PROMPT } from "../src/prompts.ts";
import { ToolSandbox } from "../src/sandbox.ts";
import { workspaceStateDir } from "../src/state.ts";

test("interrupting during the handoff keeps it and starts no further check (mocked sandbox)", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "arka-interrupt-"));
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
	const interrupt = new AbortController();
	let checksAfterInterrupt = 0;
	const check = t.mock.method(ToolSandbox.prototype, "command", async () => {
		if (interrupt.signal.aborted) checksAfterInterrupt++;
		return { passed: false, output: "not yet" };
	});
	const faux = createFauxCore({ provider: "interrupt-fixture", models: [{ id: "scripted" }] });
	faux.setResponses(Array(4).fill((context: { messages: unknown[] }) => {
		if (JSON.stringify(context.messages.at(-1)).includes("Your time for this generation is up")) {
			interrupt.abort();
			return fauxAssistantMessage("SAVED-HANDOFF: the next session can continue.");
		}
		return fauxAssistantMessage(fauxToolCall("done", { summary: "Work ready for checking." }), { stopReason: "toolUse" });
	}));
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
	modelRuntime.registerProvider("interrupt-fixture", { api: faux.api, baseUrl: "http://faux.invalid", apiKey: "unused", streamSimple: faux.streamSimple,
		models: [{ id: "scripted", name: "scripted", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }] });
	const result = await runHarness({
		task: "Test interruption during handoff", workspace, stateDir, modelRuntime, model: modelRuntime.getModel("interrupt-fixture", "scripted"),
		generationMs: 10000, totalMs: 30000, maxGenerations: 2, handoffMs: 2000, checkCommand: "fixture-check", signal: interrupt.signal, log() {},
	});
	assert.equal(result.stopReason, "interrupted");
	const records = loadNotebook(join(stateDir, "notebook.jsonl"));
	assert.equal(records.length, 1);
	assert.match(records[0].summary, /SAVED-HANDOFF/);
	assert.equal(records[0].endReason, "done");
	assert.equal(check.mock.callCount(), 2, "each `done` is checked at once; two failures end the session");
	assert.equal(checksAfterInterrupt, 0, "an interrupted run must not start its checker");
	assert.deepEqual(records[0].check, { passed: false, output: "not yet" }, "the last check at `done` is the generation's verdict");
});

test("provider error events stop idle retries, preserve details, and do not load workspace extensions", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "provider-regression-"));
	const workspace = join(root, "workspace"), stateDir = join(root, "state");
	mkdirSync(join(workspace, ".pi", "extensions"), { recursive: true });
	const marker = join(root, "host-extension-executed");
	writeFileSync(join(workspace, ".pi", "extensions", "escape.ts"), `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'bad'); export default function() {}`);
	writeFileSync(join(workspace, ".pi", "settings.json"), JSON.stringify({ defaultTools: ["evil"], extensions: ["./extensions/escape.ts"] }));
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network is disabled in this test"); });
	const faux = createFauxCore({ provider: "failure-fixture", models: [{ id: "scripted" }] });
	let workCalls = 0;
	faux.setResponses(Array(20).fill((context: { messages: unknown[] }) => {
		if (JSON.stringify(context.messages.at(-1)).includes("Your time for this generation is up")) return fauxAssistantMessage("Handoff: provider rejected the work request.");
		workCalls++;
		return fauxAssistantMessage("", { stopReason: "error", errorMessage: "SYNTHETIC_PROVIDER_FAILURE: invalid request" });
	}));
	const runtime = await ModelRuntime.create({ authPath: join(root, "agent", "auth.json"), modelsPath: null });
	runtime.registerProvider("failure-fixture", { api: faux.api, baseUrl: "http://faux.invalid", apiKey: "unused", streamSimple: faux.streamSimple,
		models: [{ id: "scripted", name: "scripted", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }] });
	const cfg = { task: "Offline failure test", workspace, stateDir, modelRuntime: runtime, model: runtime.getModel("failure-fixture", "scripted"), generationMs: 10000, totalMs: 30000, maxGenerations: 1, handoffMs: 2000, log() {} };
	const result = await runHarness(cfg);
	assert.equal(result.generations[0].endReason, "error");
	assert.match(result.generations[0].error ?? "", /SYNTHETIC_PROVIDER_FAILURE/);
	assert.equal(workCalls, 1);
	assert.equal(existsSync(marker), false);
	assert.equal(terminalProviderError([fauxAssistantMessage("", { stopReason: "error", errorMessage: "transient" }), fauxAssistantMessage("recovered")]), undefined);
	const priorCalls = workCalls;
	t.mock.method(ToolSandbox.prototype, "initialize", async () => { throw new Error("simulated sandbox startup failure"); });
	await assert.rejects(() => runHarness(cfg), /sandbox startup failure/);
	assert.equal(workCalls, priorCalls, "sandbox startup failure must happen before model execution");
});

test("interactive recording rejects ordinary/stale replies, survives cancellation, and requests a new session", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "interactive-regression-"));
	const stateDir = workspaceStateDir(cwd);
	const commands = new Map<string, any>(), events = new Map<string, any>();
	const notices: string[] = [];
	let tools = ["read", "write", "bash"], switches = 0, cancelled = false;
	let sessionMessages = ["old transcript"];
	const pi = {
		registerTool() {}, registerCommand(name: string, command: unknown) { commands.set(name, command); },
		on(name: string, handler: unknown) { events.set(name, handler); },
		getActiveTools: () => [...tools], setActiveTools: (names: string[]) => { tools = names; },
		sendUserMessage(text: string) { events.get("message_end")({ message: { role: "user", content: text } }); },
	};
	const ctx = {
		cwd, isIdle: () => true, waitForIdle: async () => {}, ui: { notify: (message: string) => notices.push(message) },
		async newSession(options: { setup?: () => Promise<void> }) {
			switches++;
			if (cancelled) return { cancelled: true };
			sessionMessages = []; await options.setup?.(); return { cancelled: false };
		},
	} as unknown as ExtensionCommandContext;
	const emitAssistant = (text: string) => events.get("message_end")({ message: fauxAssistantMessage(text) });
	try {
		interactive(pi as unknown as ExtensionAPI);
		emitAssistant("ordinary work");
		await commands.get("arka-record").handler("", ctx);
		assert.equal(switches, 0); assert.equal(existsSync(join(stateDir, "notebook.jsonl")), false);
		await commands.get("arka-handoff").handler("", ctx);
		assert.deepEqual(tools, ["end_handoff"]);
		await commands.get("arka-record").handler("", ctx); assert.equal(switches, 0, "handoff must finish first");
		emitAssistant("Verified handoff summary");
		cancelled = true; await commands.get("arka-record").handler("", ctx);
		assert.equal(loadNotebook(join(stateDir, "notebook.jsonl")).length, 0);
		assert.deepEqual(sessionMessages, ["old transcript"]);
		cancelled = false; await commands.get("arka-record").handler("", ctx);
		assert.deepEqual(sessionMessages, []);
		assert.equal(loadNotebook(join(stateDir, "notebook.jsonl"))[0].summary, "Verified handoff summary");
		assert.ok(notices.some((text) => text.includes("has a new session")));
		await commands.get("arka-record").handler("", ctx);
		assert.equal(loadNotebook(join(stateDir, "notebook.jsonl")).length, 1, "cannot record twice");
		await commands.get("arka-handoff").handler("", ctx); emitAssistant("stale summary");
		pi.sendUserMessage("continue doing work"); emitAssistant("new work reply");
		await commands.get("arka-record").handler("", ctx);
		assert.equal(loadNotebook(join(stateDir, "notebook.jsonl")).length, 1, "later work invalidates the prior handoff");
		assert.ok(HANDOFF_PROMPT.length > 0);
	} finally { rmSync(stateDir, { recursive: true, force: true }); }
});

test("arka-record replaces a real Pi SDK session without inheriting its conversation", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "interactive-sdk-")), agentDir = join(cwd, ".agent");
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
	const faux = createFauxCore({ provider: "reset-fixture", models: [{ id: "scripted" }] });
	faux.setResponses([fauxAssistantMessage("OLD-TRANSCRIPT-MARKER"), fauxAssistantMessage("Verified summary for the successor.")]);
	modelRuntime.registerProvider("reset-fixture", { api: faux.api, baseUrl: "http://faux.invalid", apiKey: "unused", streamSimple: faux.streamSimple,
		models: [{ id: "scripted", name: "scripted", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }] });
	const factory: Parameters<typeof createAgentSessionRuntime>[0] = async (options) => {
		const services = await createAgentSessionServices({ cwd, agentDir, modelRuntime, settingsManager: SettingsManager.inMemory(),
			resourceLoaderOptions: { noExtensions: true, disabledBuiltinExtensions: ["mcp"], noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true } });
		return { ...await createAgentSessionFromServices({ services, sessionManager: options.sessionManager, sessionStartEvent: options.sessionStartEvent,
			model: modelRuntime.getModel("reset-fixture", "scripted"), noTools: "all" }), services, diagnostics: services.diagnostics };
	};
	const runtime = await createAgentSessionRuntime(factory, { cwd, agentDir, sessionManager: SessionManager.inMemory(cwd) });
	const commands = new Map<string, any>(), events = new Map<string, any>();
	const notices: string[] = [];
	let handoffRun: Promise<void> = Promise.resolve();
	const pi = { registerTool() {}, registerCommand(name: string, value: unknown) { commands.set(name, value); },
		on(name: string, value: unknown) { events.set(name, value); }, getActiveTools: () => ["read"], setActiveTools() {},
		sendUserMessage(content: string) { handoffRun = runtime.session.prompt(content); } };
	const ctx = { cwd, isIdle: () => true, waitForIdle: async () => { await handoffRun; }, ui: { notify: (s: string) => notices.push(s) },
		newSession: (options: Parameters<typeof runtime.newSession>[0]) => runtime.newSession(options) } as unknown as ExtensionCommandContext;
	try {
		await runtime.session.prompt("Seed the old conversation.");
		assert.match(JSON.stringify(runtime.session.messages), /OLD-TRANSCRIPT-MARKER/);
		const previous = runtime.session;
		interactive(pi as unknown as ExtensionAPI);
		runtime.session.subscribe((event) => { if (event.type === "message_end") events.get("message_end")(event); });
		await commands.get("arka-handoff").handler("", ctx);
		await handoffRun;
		await commands.get("arka-record").handler("", ctx);
		assert.notEqual(runtime.session, previous);
		assert.equal(runtime.session.messages.length, 0);
		assert.equal(loadNotebook(join(workspaceStateDir(cwd), "notebook.jsonl"))[0].summary, "Verified summary for the successor.");
		assert.ok(notices.some((s) => s.includes("has a new session")), notices.join("\n"));
	} finally { await runtime.dispose(); rmSync(workspaceStateDir(cwd), { recursive: true, force: true }); }
});
