/**
 * Tests the native Pi InteractiveMode bridge (src/live-tui.ts) against a real AgentSessionRuntime,
 * real InteractiveMode, fake terminal, and scripted faux model — no Linux bwrap/flock or network needed.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	defineTool,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type CreateAgentSessionRuntimeFactory,
} from "@earendil-works/pi-coding-agent";
import type { Terminal } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { RunControl } from "../src/control.ts";
import { arkaTuiExtension, LivePiTui } from "../src/live-tui.ts";
import type { ToolSandbox } from "../src/sandbox.ts";

class FakeTerminal implements Terminal {
	columns = 100;
	rows = 30;
	kittyProtocolActive = false;
	started = false;
	output = "";
	private input?: (data: string) => void;
	start(onInput: (data: string) => void, _onResize: () => void) { this.input = onInput; this.started = true; }
	stop() { this.started = false; this.input = undefined; }
	async drainInput() {}
	write(data: string) { this.output += data; }
	moveBy() {}
	hideCursor() {}
	showCursor() {}
	clearLine() {}
	clearFromCursor() {}
	clearScreen() {}
	setTitle() {}
	setProgress() {}
	setProgramStatus() {}
	send(data: string) {
		assert.ok(this.started && this.input, "terminal must be started before sending input");
		this.input(data);
	}
}

async function setupLiveTui(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "arka-live-tui-"));
	const workspace = join(root, "workspace"), agentDir = join(root, "agent");
	mkdirSync(workspace);
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network disabled in live-tui test"); });

	const faux = createFauxCore({ provider: "live-tui-fixture", models: [{ id: "scripted" }] });
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
	modelRuntime.registerProvider("live-tui-fixture", {
		api: faux.api, baseUrl: "http://faux.invalid", apiKey: "unused", streamSimple: faux.streamSimple,
		models: [{ id: "scripted", name: "scripted", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 4096 }],
	});
	const settingsManager = SettingsManager.inMemory({ quietStartup: true }, { projectTrusted: false });
	const control = new RunControl();
	const stops: boolean[] = [];
	let allowHarnessSwitch = false;
	let inHandoff = false;
	let generation = 1;
	const shellCalls: string[] = [];
	const fakeSandbox = {
		shell: async (command: string, onData: (d: Buffer) => void) => {
			shellCalls.push(command);
			onData(Buffer.from("sandbox-output\n"));
			return { exitCode: 0 };
		},
	} as unknown as ToolSandbox;

	let releaseTool: (() => void) | undefined;
	const holdTool = defineTool({
		name: "hold",
		label: "Hold",
		description: "Wait until released by the test.",
		parameters: Type.Object({}),
		async execute(_id, _params, signal) {
			await new Promise<void>((resolve, reject) => {
				if (signal?.aborted) { reject(new Error("aborted")); return; }
				const onAbort = () => { releaseTool = undefined; reject(new Error("aborted")); };
				signal?.addEventListener("abort", onAbort, { once: true });
				releaseTool = () => { signal?.removeEventListener("abort", onAbort); resolve(); };
			});
			return { content: [{ type: "text", text: "released" }], details: undefined };
		},
	});

	const factory: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir: dir, sessionManager, sessionStartEvent }) => {
		const services = await createAgentSessionServices({
			cwd, agentDir: dir, modelRuntime, settingsManager,
			resourceLoaderOptions: {
				disabledBuiltinExtensions: ["mcp"],
				noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true,
				extensionFactories: [
					{ name: "hold", factory: (pi) => pi.registerTool(holdTool) },
					{
						name: "arka-tui",
						factory: arkaTuiExtension({
							control,
							sandbox: fakeSandbox,
							allowHarnessSwitch: () => allowHarnessSwitch,
							isInHandoff: () => inHandoff,
							getStatusLine: () => `gen ${generation}/2`,
						}),
					},
				],
			},
		});
		const created = await createAgentSessionFromServices({
			services, sessionManager, sessionStartEvent,
			model: modelRuntime.getModel("live-tui-fixture", "scripted"),
			tools: ["hold"],
		});
		return { ...created, services, diagnostics: services.diagnostics };
	};

	const runtime = await createAgentSessionRuntime(factory, {
		cwd: workspace, agentDir, sessionManager: SessionManager.inMemory(workspace),
	});
	const terminal = new FakeTerminal();
	const live = await LivePiTui.start(runtime, {
		control,
		onStop: (force) => stops.push(force),
		terminal,
	});
	t.after(async () => {
		live.stop();
		await runtime.dispose();
	});
	return {
		faux, runtime, terminal, live, control, stops, shellCalls,
		release: () => { releaseTool?.(); releaseTool = undefined; },
		waitForTool: async () => {
			for (let i = 0; i < 100 && !releaseTool; i++) await new Promise((r) => setTimeout(r, 10));
			assert.ok(releaseTool, "expected hold tool to start");
		},
		setAllowSwitch: (v: boolean) => { allowHarnessSwitch = v; },
		setInHandoff: (v: boolean) => { inHandoff = v; },
		nextGeneration: () => { generation++; },
	};
}

test("LivePiTui steers a running turn natively via Enter, queues handoff input for next gen, rebinds on newSession, and routes /quit to graceful stop", { timeout: 15_000 }, async (t) => {
	const env = await setupLiveTui(t);
	let sawLiveSteer = false;
	env.faux.setResponses([
		() => fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" }),
		(context: { messages: unknown[] }) => {
			sawLiveSteer = JSON.stringify(context.messages).includes("LIVE-TUI-STEER");
			return fauxAssistantMessage("Followed live steer.");
		},
		// Handoff turn (simulated while inHandoff = true)
		() => fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" }),
		(context: { messages: unknown[] }) => {
			assert.ok(!JSON.stringify(context.messages).includes("HANDOFF-HELD-MSG"), "input during handoff must never enter the handoff turn");
			return fauxAssistantMessage("Handoff complete.");
		},
		// Generation 2 turn
		(context: { messages: unknown[] }) => {
			assert.ok(!JSON.stringify(context.messages).includes("LIVE-TUI-STEER"), "generation 2 must be a fresh session");
			return fauxAssistantMessage("Generation 2 done.");
		},
	]);

	// 1. Native mid-turn steering: type in Pi's live TUI editor while the hold tool is executing.
	const turn1 = env.runtime.session.prompt("Start task", { source: "extension", expandPromptTemplates: false });
	await env.waitForTool();
	env.terminal.send("LIVE-TUI-STEER");
	env.terminal.send("\r");
	// Give InteractiveMode's async onSubmit handler a tick to queue the steer before releasing the tool.
	await new Promise((r) => setTimeout(r, 25));
	env.release();
	await turn1;
	assert.equal(sawLiveSteer, true, "Enter in Pi's live TUI must steer the active turn without aborting");

	// 2. Manual /new is refused by arkaTuiExtension, while Arka's own newSession succeeds.
	const blockedSwitch = await env.runtime.newSession();
	assert.equal(blockedSwitch.cancelled, true, "manual session switch must be blocked");

	// 3. Input typed during handoff is captured into control instead of polluting the handoff.
	env.setInHandoff(true);
	const handoffTurn = env.runtime.session.prompt("Write handoff", { source: "extension", expandPromptTemplates: false });
	await env.waitForTool();
	env.terminal.send("HANDOFF-HELD-MSG");
	env.terminal.send("\r");
	await new Promise((r) => setTimeout(r, 25));
	env.release();
	await handoffTurn;
	env.setInHandoff(false);
	assert.equal(env.control.take(), "HANDOFF-HELD-MSG", "message typed during handoff must be held for the next generation");

	// 4. Generation 1 -> Generation 2 via runtime.newSession() automatically rebinds InteractiveMode.
	const prevSession = env.runtime.session;
	env.nextGeneration();
	env.setAllowSwitch(true);
	const switched = await env.runtime.newSession();
	env.setAllowSwitch(false);
	assert.equal(switched.cancelled, false);
	assert.notEqual(env.runtime.session, prevSession);
	await env.runtime.session.prompt("Continue in gen 2", { source: "extension", expandPromptTemplates: false });

	// 5. Idle /continue wakes control.waitForInput() cleanly.
	const paused = env.control.waitForInput();
	env.terminal.send("/continue");
	env.terminal.send("\r");
	assert.deepEqual(await paused, { kind: "continue" });

	// 6. /quit routes to graceful stop instead of calling process.exit(0).
	env.terminal.send("/quit");
	env.terminal.send("\r");
	await new Promise((r) => setTimeout(r, 25));
	assert.deepEqual(env.stops, [false], "first /quit triggers graceful Arka stop");

	env.live.stop();
	assert.equal(env.terminal.started, false, "stop() cleanly restores the terminal");
});

test("LivePiTui pauses on Esc mid-tool-call, routes ! commands through ToolSandbox.shell, and resumes on operator input", { timeout: 15_000 }, async (t) => {
	const env = await setupLiveTui(t);
	env.faux.setResponses([
		() => fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" }),
		() => fauxAssistantMessage("Should not be reached before pause."),
	]);

	// Start a turn that blocks inside a tool call, then press Esc to pause mid-tool.
	const turn = env.runtime.session.prompt("Run long tool", { source: "extension", expandPromptTemplates: false });
	await env.waitForTool();
	env.terminal.send("\x1b");
	await turn;
	assert.equal(env.live.consumePauseRequest(), true, "Esc mid-tool-call must signal an operator pause");
	assert.equal(env.live.consumePauseRequest(), false, "consumePauseRequest resets after reading");

	// While paused, `!cmd` runs inside the sandbox rather than on the host or waking the autonomous loop.
	env.terminal.send("!echo hello");
	env.terminal.send("\r");
	for (let i = 0; i < 50 && env.shellCalls.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual(env.shellCalls, ["echo hello"]);

	// Typing a steering message while paused wakes waitForInput() cleanly.
	const waiting = env.control.waitForInput();
	env.terminal.send("Try a different approach");
	env.terminal.send("\r");
	assert.deepEqual(await waiting, { kind: "message", text: "Try a different approach" });
});
