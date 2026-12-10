/**
 * Tests upfront preflight checks (`src/preflight.ts`), `arka doctor`, workspace & scratch guards,
 * cross-platform `lockState`, `--no-sandbox` host tools (`runHarness` end-to-end on macOS & Linux),
 * and TUI workspace/scratch/model picker UX.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Terminal } from "@earendil-works/pi-tui";
import { runHarness } from "../src/harness.ts";
import { loadNotebook } from "../src/notebook.ts";
import {
	checkDefaultModelConfigured,
	checkPrerequisites,
	createScratchWorkspace,
	formatPreflightFailures,
	probeBubblewrap,
	validateWorkspace,
} from "../src/preflight.ts";
import { ToolSandbox } from "../src/sandbox.ts";
import { lockState } from "../src/state.ts";
import { openArkaTui } from "../src/tui.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

class FakeTerminal implements Terminal {
	columns = 120;
	rows = 30;
	kittyProtocolActive = false;
	started = false;
	private input?: (data: string) => void;
	private output = "";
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
	send(data: string) { assert.ok(this.started && this.input); this.input(data); }
	screen(): string { return stripTerminalSequences(this.output); }
	resetOutput() { this.output = ""; }
}

async function waitForScreen(terminal: FakeTerminal, pattern: RegExp): Promise<string> {
	for (let i = 0; i < 60; i++) {
		const text = terminal.screen();
		if (pattern.test(text)) return text;
		await new Promise((r) => setTimeout(r, 15));
	}
	assert.match(terminal.screen(), pattern);
	return terminal.screen();
}

test("validateWorkspace rejects $HOME, /, Arka repo, and overlapping state/grader dirs; accepts scratch workspaces", (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "arka-ws-val-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const fakeHome = join(root, "home");
	const project = join(fakeHome, "project");
	const stateDir = join(root, "state");
	const graderInside = join(project, "grader");
	mkdirSync(graderInside, { recursive: true });
	mkdirSync(stateDir, { recursive: true });

	assert.throws(() => validateWorkspace("/", { home: fakeHome }), /filesystem root/);
	assert.throws(() => validateWorkspace(fakeHome, { home: fakeHome }), /Cannot use your home directory/);
	assert.throws(() => validateWorkspace(project, { home: fakeHome, stateDir: join(project, "state") }), /overlaps harness state/);
	assert.throws(() => validateWorkspace(project, { home: fakeHome, stateDir, graderDir: graderInside }), /graderDir must be separate/);

	const ok = validateWorkspace(project, { home: fakeHome, stateDir });
	assert.equal(ok.workspace, project);

	const scratch = createScratchWorkspace(join(fakeHome, "arka-work"));
	assert.ok(existsSync(scratch));
	const scratchValidated = validateWorkspace(scratch, { home: fakeHome, stateDir });
	assert.equal(scratchValidated.workspace, scratch);
});

test("checkPrerequisites diagnoses missing Linux binaries, Ubuntu 24.04 AppArmor blocks, and macOS sandbox requirements together", () => {
	// Simulated macOS with sandbox enabled -> single clear platform error + hint for --no-sandbox.
	const macSandbox = checkPrerequisites({
		sandbox: true,
		needsTmux: true,
		platform: "darwin",
		findBin: (names) => names.includes("tmux") ? "/opt/homebrew/bin/tmux" : names.includes("rg") ? "/opt/homebrew/bin/rg" : "/opt/homebrew/bin/fd",
	});
	const macFail = formatPreflightFailures(macSandbox);
	assert.match(macFail, /requires Linux with bubblewrap \(found darwin\)/);
	assert.match(macFail, /--no-sandbox/);

	// Simulated macOS with --no-sandbox -> passes when fd, rg, tmux exist.
	const macHost = checkPrerequisites({
		sandbox: false,
		needsTmux: true,
		platform: "darwin",
		findBin: (names) => `/opt/homebrew/bin/${names.at(-1)}`,
	});
	assert.equal(macHost.every((c) => c.ok), true);

	// Simulated Linux missing rg and hitting Ubuntu 24.04 AppArmor RTM_NEWADDR -> both reported in one pass!
	const ubuntuBlocked = checkPrerequisites({
		sandbox: true,
		needsTmux: false,
		platform: "linux",
		findBin: (names) => names.includes("rg") ? undefined : `/usr/bin/${names[0]}`,
		probeFn: () => probeBubblewrap("/usr/bin/bwrap", "none", (() => ({
			status: 1, stderr: "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted\n", stdout: "", pid: 0, output: [], signal: null,
		})) as unknown as typeof spawnSync),
	});
	const ubuntuMsg = formatPreflightFailures(ubuntuBlocked);
	assert.match(ubuntuMsg, /AppArmor/);
	assert.match(ubuntuMsg, /ripgrep/);
	assert.match(ubuntuMsg, /--no-sandbox/);
});

test("checkDefaultModelConfigured catches missing default model before tmux launch", () => {
	const missing = checkDefaultModelConfigured({
		settings: { getDefaultProvider: () => undefined, getDefaultModel: () => undefined },
	});
	assert.equal(missing.ok, false);
	assert.match(missing.detail, /No model specified/);

	const fromPi = checkDefaultModelConfigured({
		settings: { getDefaultProvider: () => "anthropic", getDefaultModel: () => "claude-sonnet-4-6" },
	});
	assert.equal(fromPi.ok, true);
	assert.match(fromPi.detail, /anthropic\/claude-sonnet-4-6/);

	const explicit = checkDefaultModelConfigured({ model: "openai/gpt-5" });
	assert.equal(explicit.ok, true);

	const badBaseUrl = checkDefaultModelConfigured({ baseUrl: "http://127.0.0.1:8001/v1" });
	assert.equal(badBaseUrl.ok, false);
});

test("cross-platform lockState rejects concurrent writers and recovers from stale PID locks", (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "arka-lock-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	// Pre-seed a stale lock with an unused PID (only exercised by the non-flock fallback on macOS;
	// on Linux flock acquires regardless of stale content).
	writeFileSync(join(root, "writer.lock"), "99999999");
	const release = lockState(root);
	try {
		assert.throws(() => lockState(root), /already has a writer/);
	} finally {
		release();
	}
	// After release, locking again succeeds.
	const release2 = lockState(root);
	release2();
});

test("runHarness works end-to-end with --no-sandbox (mode: none), host tools, check, and separate judge", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "arka-nosandbox-")));
	const workspace = join(root, "workspace"), stateDir = join(root, "state"), agentDir = join(root, "agent");
	mkdirSync(workspace);
	mkdirSync(stateDir);
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.EXA_API_KEY = "host-secret-must-not-leak";
	t.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		delete process.env.EXA_API_KEY;
		rmSync(root, { recursive: true, force: true });
	});
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network disabled in test"); });

	// Verify host sandbox strips Arka secret env vars from shell/check commands.
	const probeSandbox = new ToolSandbox(workspace, stateDir, { mode: "none", env: { AGENT_KEY: "visible" } });
	await probeSandbox.initialize();
	const envCheck = await probeSandbox.command('printf "%s:%s" "${AGENT_KEY:-}" "${EXA_API_KEY:-}"');
	assert.equal(envCheck.passed, true);
	assert.equal(envCheck.output, "visible:");
	probeSandbox.dispose();

	const workerFaux = createFauxCore({ provider: "host-worker", models: [{ id: "w1" }] });
	const judgeFaux = createFauxCore({ provider: "host-judge", models: [{ id: "j1" }] });
	workerFaux.setResponses([
		() => fauxAssistantMessage(fauxToolCall("write", { path: "hello.txt", content: "hello from host tool\n" }), { stopReason: "toolUse" }),
		() => fauxAssistantMessage(fauxToolCall("done", { summary: "Wrote hello.txt." }), { stopReason: "toolUse" }),
		() => fauxAssistantMessage("Handoff: wrote hello.txt and check+judge passed."),
	]);
	judgeFaux.setResponses([
		() => fauxAssistantMessage(fauxToolCall("read", { path: "hello.txt" }), { stopReason: "toolUse" }),
		(context: { messages: unknown[] }) => {
			assert.ok(JSON.stringify(context.messages).includes("hello from host tool"), "judge must read real workspace file");
			return fauxAssistantMessage(fauxToolCall("verdict", { accept: true, feedback: "hello.txt verified." }), { stopReason: "toolUse" });
		},
	]);

	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
	modelRuntime.registerProvider("host-worker", {
		api: workerFaux.api, baseUrl: "http://worker.invalid", apiKey: "unused", streamSimple: workerFaux.streamSimple,
		models: [{ id: "w1", name: "w1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
	});
	modelRuntime.registerProvider("host-judge", {
		api: judgeFaux.api, baseUrl: "http://judge.invalid", apiKey: "unused", streamSimple: judgeFaux.streamSimple,
		models: [{ id: "j1", name: "j1", reasoning: false, input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
	});

	const result = await runHarness({
		task: "Create hello.txt with a greeting.",
		workspace,
		stateDir,
		sandbox: { mode: "none" },
		modelRuntime,
		model: modelRuntime.getModel("host-worker", "w1"),
		judgeModel: modelRuntime.getModel("host-judge", "j1"),
		checkCommand: 'grep -q "hello from host tool" hello.txt',
		generationMs: 30_000,
		totalMs: 60_000,
		maxGenerations: 2,
		handoffMs: 5_000,
		log() {},
	});

	assert.equal(result.success, true);
	assert.equal(result.stopReason, "check_passed");
	assert.equal(readFileSync(join(workspace, "hello.txt"), "utf8"), "hello from host tool\n");
	const records = loadNotebook(join(stateDir, "notebook.jsonl"));
	assert.equal(records.length, 1);
	assert.equal(records[0].check?.passed, true);
	assert.equal(records[0].review?.accepted, true);
	assert.equal(records[0].review?.model, "host-judge/j1");
});

test("CLI `arka doctor` reports prerequisites cleanly and catches unusable workspace", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "arka-doctor-")));
	try {
		const ws = join(root, "proj"), fakeBin = join(root, "bin");
		mkdirSync(ws); mkdirSync(fakeBin);
		for (const bin of ["fd", "rg", "tmux"]) {
			writeFileSync(join(fakeBin, bin), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		}
		const ok = spawnSync(process.execPath, [cli, "doctor", "--no-sandbox", "-w", ws, "-m", "anthropic/claude-sonnet-4-6"], {
			encoding: "utf8",
			timeout: 15_000,
			env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, HOME: root, PI_CODING_AGENT_DIR: join(root, "agent") },
		});
		assert.equal(ok.status, 0, ok.stdout + ok.stderr);
		assert.match(ok.stdout, /✓ fd:/);
		assert.match(ok.stdout, /✓ ripgrep:/);
		assert.match(ok.stdout, /✓ workspace:/);

		const badHome = spawnSync(process.execPath, [cli, "doctor", "--no-sandbox", "-w", root, "-m", "anthropic/claude-sonnet-4-6"], {
			encoding: "utf8",
			timeout: 15_000,
			env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, HOME: root, PI_CODING_AGENT_DIR: join(root, "agent") },
		});
		assert.equal(badHome.status, 1);
		assert.match(badHome.stdout, /✗ workspace:.*home directory/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("TUI guards unusable workspaces with one-click scratch creation and provides an interactive model picker", { timeout: 15_000 }, async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "arka-tui-guard-")));
	const scratchDir = join(root, "scratch-proj");
	mkdirSync(scratchDir);
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const launched: { argv: string[] }[] = [];
	const terminal = new FakeTerminal();
	const closed = openArkaTui({
		workspace: "/",
		terminal,
		services: {
			launch(opts) { launched.push({ argv: opts.argv }); return "arka-scratch-proj-1234abcd"; },
			list: () => [],
			attach() {},
			stop() {},
			steer() {},
			capture: () => "",
			createScratch: () => scratchDir,
			listModels: async () => [
				{ ref: "anthropic/claude-opus-4-6", provider: "anthropic", id: "claude-opus-4-6", name: "Claude Opus", configured: true, vision: true, reasoning: true },
				{ ref: "openai/gpt-5", provider: "openai", id: "gpt-5", name: "GPT-5", configured: false, vision: true, reasoning: true },
			],
		},
	});

	try {
		// 1. Opening on `/` shows an immediate warning telling the user to use /scratch or /workspace.
		const homeScreen = await waitForScreen(terminal, /Cannot use the filesystem root/);
		assert.match(homeScreen, /\/scratch/);

		// 2. `/model` opens the searchable Pi model selector: Tab toggles ready-only, typing filters live, Enter selects top match.
		terminal.resetOutput();
		terminal.send("/model");
		terminal.send("\r");
		await waitForScreen(terminal, /anthropic\/claude-opus-4-6/);
		terminal.resetOutput();
		terminal.send("\t");
		const readyScreen = await waitForScreen(terminal, /Ready only \(1\)/);
		assert.doesNotMatch(readyScreen, /openai\/gpt-5/, "ready-only filter hides unconfigured models");
		terminal.send("opus");
		await waitForScreen(terminal, /anthropic\/claude-opus-4-6/);
		terminal.send("\r");
		await waitForScreen(terminal, /Model anthropic\/claude-opus-4-6/);

		// 3. Submitting a task while still on `/` offers "Use scratch workspace & start" instead of crashing.
		terminal.resetOutput();
		terminal.send("Build something useful");
		terminal.send("\r");
		await waitForScreen(terminal, /Use scratch workspace & start/);
		terminal.send("\r");
		await waitForScreen(terminal, /Created arka-scratch-proj-1234abcd/);

		assert.equal(launched.length, 1);
		assert.ok(launched[0].argv.includes(`--workspace=${scratchDir}`));
		assert.ok(launched[0].argv.includes("--model=anthropic/claude-opus-4-6"));
	} finally {
		if (terminal.started) terminal.send("\x03");
		await closed;
	}
});

test("TUI /setup checklist displays status boxes, guides quick fixes (model, scratch, --no-sandbox), and confirms when ready", { timeout: 15_000 }, async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "arka-tui-setup-")));
	const scratchDir = join(root, "scratch-ws");
	mkdirSync(scratchDir);
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const savedDefaults: [string, string][] = [];
	const terminal = new FakeTerminal();
	const closed = openArkaTui({
		workspace: "/",
		initialScreen: "setup",
		terminal,
		services: {
			launch: () => "arka-unused-00000000",
			list: () => [],
			attach() {},
			stop() {},
			steer() {},
			capture: () => "",
			createScratch: () => scratchDir,
			saveDefaultModel: async (provider, id) => { savedDefaults.push([provider, id]); },
			listModels: async () => [
				{ ref: "anthropic/claude-opus-4-6", provider: "anthropic", id: "claude-opus-4-6", name: "Claude Opus", configured: true, vision: true, reasoning: true },
			],
			setupChecks: (draft) => [
				draft.sandbox === "none"
					? { name: "sandbox", ok: true, detail: "disabled (--no-sandbox)" }
					: { name: "platform", ok: false, detail: "requires Linux", fix: "Pass --no-sandbox" },
				{ name: "fd", ok: true, detail: "/usr/bin/fd" },
				{ name: "ripgrep", ok: true, detail: "/usr/bin/rg" },
				draft.model
					? { name: "model", ok: true, detail: draft.model }
					: { name: "model", ok: false, detail: "No default model configured", fix: "Pick one" },
				draft.workspace === scratchDir
					? { name: "workspace", ok: true, detail: scratchDir }
					: { name: "workspace", ok: false, detail: "Cannot use /", fix: "Use /scratch" },
				{ name: "web search", ok: false, optional: true, detail: "not configured (optional)" },
			],
		},
	});

	try {
		// Initially 3 required items need attention; optional web search does not count as required.
		const initial = await waitForScreen(terminal, /3 required items need attention/);
		assert.match(initial, /Pick default model/);
		assert.match(initial, /Create scratch workspace/);
		assert.match(initial, /Use host tools \(--no-sandbox\)/);

		// 1. Pick default model -> saves default to Pi settings and resolves model check.
		terminal.resetOutput();
		terminal.send("\r"); // first action: Pick default model
		await waitForScreen(terminal, /anthropic\/claude-opus-4-6/);
		terminal.resetOutput();
		terminal.send("opus");
		terminal.send("\r");
		await waitForScreen(terminal, /2 required items need attention/);
		assert.deepEqual(savedDefaults, [["anthropic", "claude-opus-4-6"]]);

		// 2. Create scratch workspace -> resolves workspace check.
		terminal.resetOutput();
		terminal.send("\r"); // now first action: Create scratch workspace
		await waitForScreen(terminal, /1 required item needs attention/);

		// 3. Switch to host tools (--no-sandbox) -> all required checks pass!
		terminal.resetOutput();
		terminal.send("\r"); // now first action: Use host tools (--no-sandbox)
		const ready = await waitForScreen(terminal, /Everything required is set up/);
		assert.match(ready, /Continue to dashboard/);
		assert.match(ready, /○ web search/);
	} finally {
		if (terminal.started) terminal.send("\x03");
		await closed;
	}
});
