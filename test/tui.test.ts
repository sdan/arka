import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { visibleWidth, type Terminal } from "@earendil-works/pi-tui";
import { buildTuiLaunch, createRunDraft, openArkaTui, type RunDraft } from "../src/tui.ts";
import { applyRunPreset, listRunPresets, presetMatchesDraft } from "../src/presets.ts";
import type { GenerationRecord } from "../src/notebook.ts";
import { formatRunResult } from "../src/run-result.ts";
import type { ArkaRun } from "../src/tmux.ts";

function homeFixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "arka-tui-"));
	const alpha = join(root, "ws-alpha"), beta = join(root, "ws-beta"), gamma = join(root, "ws-gamma");
	for (const dir of [alpha, beta, gamma]) mkdirSync(dir);
	const previous = process.env.HOME;
	const previousConfig = process.env.XDG_CONFIG_HOME, previousState = process.env.XDG_STATE_HOME;
	process.env.HOME = root;
	process.env.XDG_CONFIG_HOME = join(root, ".config");
	process.env.XDG_STATE_HOME = join(root, ".local", "state");
	t.after(() => {
		if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
		if (previousConfig === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previousConfig;
		if (previousState === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previousState;
		rmSync(root, { recursive: true, force: true });
	});
	return { root, alpha, beta, gamma };
}

function launchValues(launch: ReturnType<typeof buildTuiLaunch>) {
	const options: Record<string, { type: "string" | "boolean" }> = {};
	for (const key of ["workspace", "task", "gen-minutes", "max-generations", "total-minutes", "sandbox-network", "model", "thinking", "check", "grader-dir", "base-url", "context", "state-dir", "skills"]) options[key] = { type: "string" };
	for (const key of ["foreground", "web-search", "codemode"]) options[key] = { type: "boolean" };
	const parsed = parseArgs({ args: launch.argv.slice(1), allowPositionals: true, options });
	assert.deepEqual(parsed.positionals, [], "form tasks must stay explicit task values");
	return parsed.values;
}

test("TUI defaults keep tools offline; advanced web search accepts an exported or saved key", (t) => {
	const { root, beta } = homeFixture(t);
	const draft = { ...createRunDraft(beta), task: "Review saved notes" };
	assert.equal(draft.network, "none");
	assert.equal(draft.webSearch, false);
	assert.equal(draft.codemode, false);
	const defaults = launchValues(buildTuiLaunch(draft, {}));
	assert.equal(defaults.workspace, beta);
	assert.equal(defaults["sandbox-network"], "none");
	assert.equal(defaults["web-search"], undefined);
	assert.equal(defaults.foreground, true);
	assert.equal(defaults["max-generations"], "4");
	assert.equal(defaults["gen-minutes"], "90");
	draft.webSearch = true;
	assert.throws(() => buildTuiLaunch(draft, {}), /EXA_API_KEY/);
	const withSearch = buildTuiLaunch(draft, { EXA_API_KEY: "fixture-exa-key" });
	assert.equal(launchValues(withSearch)["sandbox-network"], "none", "web search must not enable shell networking");
	assert.equal(launchValues(withSearch)["web-search"], true);
	assert.ok(!JSON.stringify(withSearch).includes("fixture-exa-key"));
	const config = join(root, ".config", "arka");
	mkdirSync(config, { recursive: true });
	writeFileSync(join(config, "exa-api-key"), "fixture-saved-search-key\n", { mode: 0o600 });
	const env = { HOME: root };
	const withSavedKey = buildTuiLaunch(draft, env);
	assert.equal(launchValues(withSavedKey)["web-search"], true);
	assert.equal(launchValues(withSavedKey)["sandbox-network"], "none");
	assert.ok(!JSON.stringify(withSavedKey).includes("fixture-saved-search-key"));
	assert.deepEqual(env, { HOME: root }, "reading the saved key must not export it into the caller environment");
	draft.network = "host";
	assert.equal(launchValues(buildTuiLaunch(draft, { EXA_API_KEY: "fixture-exa-key" }))["sandbox-network"], "host");
});

test("TUI settings reach the foreground runner without changing literal task or checker text", (t) => {
	const { root, gamma } = homeFixture(t), graders = join(root, "trusted checks"), skills = join(root, "extra skills");
	mkdirSync(graders); mkdirSync(skills);
	const draft: RunDraft = {
		...createRunDraft(gamma), task: "ui\n'quotes' ; $(literal) --help", minutesPerGeneration: "12", maxGenerations: "3", totalMinutes: "45",
		network: "host", webSearch: true, model: "served-model", thinking: "high", check: "python3 -I 'check file.py'", graderDir: graders,
		baseUrl: "http://127.0.0.1:8001/v1", context: "65536", stateDir: join(root, "state"), skills, codemode: true,
	};
	const launch = buildTuiLaunch(draft, { EXA_API_KEY: "fixture-key" });
	assert.equal(launch.label, "ws-gamma");
	assert.deepEqual({ ...launchValues(launch) }, {
		foreground: true, workspace: gamma, "gen-minutes": "12", "max-generations": "3", "total-minutes": "45", "sandbox-network": "host",
		"web-search": true, codemode: true, check: draft.check, model: "served-model", thinking: "high", "grader-dir": graders,
		"base-url": draft.baseUrl, context: "65536", "state-dir": draft.stateDir, skills, task: draft.task,
	});
});

test("invalid TUI inputs fail before a run can be launched", (t) => {
	const { root, alpha } = homeFixture(t);
	const draft = { ...createRunDraft(alpha), task: "Inspect saved files" };
	assert.throws(() => buildTuiLaunch({ ...draft, workspace: "  " }, {}), /Enter a workspace/);
	assert.throws(() => buildTuiLaunch({ ...draft, workspace: join(root, "missing") }, {}), /Workspace is not a directory/);
	assert.throws(() => buildTuiLaunch({ ...draft, task: "  " }, {}), /Enter a task/);
	assert.throws(() => buildTuiLaunch({ ...draft, maxGenerations: "1.5" }, {}), /max-generations/);
	assert.throws(() => buildTuiLaunch({ ...draft, context: "NaN" }, {}), /Context size/);
	assert.throws(() => buildTuiLaunch({ ...draft, baseUrl: "http://127.0.0.1:8001/v1" }, {}), /needs a model name/);
	assert.throws(() => buildTuiLaunch({ ...draft, skills: "/missing-arka-fixture-skills" }, {}), /Skills directory/);
});

test("Deep research forwards its settings while preserving the chosen workspace, model, task, and checker", (t) => {
	const { root, beta } = homeFixture(t), graderDir = join(root, "trusted checks"), skills = join(root, "extra skills");
	mkdirSync(graderDir); mkdirSync(skills);
	const draft: RunDraft = {
		...createRunDraft(beta), task: "Compare saved benchmark results", model: "served-model", baseUrl: "http://localhost:8001/v1",
		check: "python3 -I 'check file.py'", graderDir, skills, stateDir: join(root, "state"), context: "65536",
	};
	const preset = listRunPresets().find((entry) => entry.kind === "builtin" && entry.name === "Deep research");
	assert.ok(preset);
	const configured = applyRunPreset({ draft, preset });
	assert.deepEqual(configured, {
		...draft, minutesPerGeneration: "360", maxGenerations: "3", totalMinutes: "1080",
		thinking: "max", webSearch: true, network: "host", codemode: true,
	});
	assert.equal(presetMatchesDraft({ draft: configured, preset }), true);
	assert.equal(presetMatchesDraft({ draft: { ...configured, codemode: false }, preset }), false);
	const env = { EXA_API_KEY: "fixture-deep-research-key" };
	const launch = buildTuiLaunch(configured, env);
	assert.deepEqual({ ...launchValues(launch) }, {
		foreground: true, workspace: beta, "gen-minutes": "360", "max-generations": "3", "total-minutes": "1080", "sandbox-network": "host",
		"web-search": true, codemode: true, thinking: "max", check: draft.check, model: draft.model, "grader-dir": graderDir,
		"base-url": draft.baseUrl, context: "65536", "state-dir": draft.stateDir, skills, task: draft.task,
	});
	assert.ok(!JSON.stringify(launch).includes(env.EXA_API_KEY), "the search key must not enter the launch arguments");
});

class FakeTerminal implements Terminal {
	columns = 110;
	rows = 40;
	kittyProtocolActive = false;
	started = false;
	output = "";
	private input?: (data: string) => void;
	private resize?: () => void;
	private nextFrame?: (frame: string) => void;
	start(onInput: (data: string) => void, onResize: () => void) { this.input = onInput; this.resize = onResize; this.started = true; }
	stop() { this.started = false; }
	async drainInput() {}
	write(data: string) {
		this.output += data;
		if (data.includes("\x1b[?2026l") && this.nextFrame) {
			const resolve = this.nextFrame;
			this.nextFrame = undefined;
			resolve(this.output.slice(this.output.lastIndexOf("\x1b[?2026h")));
		}
	}
	moveBy() {}
	hideCursor() {}
	showCursor() {}
	clearLine() {}
	clearFromCursor() {}
	clearScreen() {}
	setTitle() {}
	setProgress() {}
	setProgramStatus() {}
	send(data: string) { assert.ok(this.started && this.input, "TUI must own the terminal before input"); this.input(data); }
	down(count: number) { for (let index = 0; index < count; index++) this.send("\x1b[B"); }
	resizeFrame(columns: number): Promise<string> {
		assert.ok(this.started && this.resize);
		assert.equal(this.nextFrame, undefined);
		const rendered = new Promise<string>((resolve, reject) => {
			const timer = setTimeout(() => { this.nextFrame = undefined; reject(new Error("Pi did not render the resized terminal")); }, 1000);
			this.nextFrame = (frame) => { clearTimeout(timer); resolve(frame); };
		});
		this.columns = columns;
		this.resize();
		return rendered;
	}
}

async function visibleScreen(terminal: FakeTerminal): Promise<string> {
	const columns = terminal.columns;
	await terminal.resizeFrame(columns + 1);
	const frame = await terminal.resizeFrame(columns);
	assert.ok(frame.includes("\x1b[2J\x1b[H"), "a width change must capture a complete Pi render");
	const screen = stripVTControlCharacters(frame);
	const lines = screen.split("\r\n");
	assert.ok(lines.length <= terminal.rows, `screen needs ${lines.length} rows in a ${terminal.rows}-row terminal`);
	for (const line of lines) assert.ok(visibleWidth(line) <= columns, "a rendered line must fit the terminal width");
	return screen;
}

function completion(generation: number, summary: string, checked = false): GenerationRecord {
	return {
		generation, startedAt: `2026-11-05T0${generation}:00:00.000Z`, endedAt: `2026-11-05T0${generation}:30:00.000Z`,
		endReason: "done", summary: "Saved handoff", notes: [], doneClaim: summary,
		...(checked ? { check: { passed: true, output: "Checks passed" } } : { review: { accepted: true, feedback: "Evidence found." } }),
	};
}

function notebookFixture(root: string, records: GenerationRecord[]): string {
	const file = join(root, "notebook.jsonl");
	writeFileSync(file, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
	return file;
}

test("Pi TUI can configure, launch, watch, and request one stop; closing it leaves runs alone", { timeout: 10_000 }, async (t) => {
	const { alpha } = homeFixture(t);
	const terminal = new FakeTerminal();
	const run: ArkaRun = { name: "arka-ws-alpha-deadbeef", pane: "%42", kind: "running" };
	const launches: ReturnType<typeof buildTuiLaunch>[] = [], attached: ArkaRun[] = [], stopped: ArkaRun[] = [], captured: ArkaRun[] = [];
	let current: ArkaRun[] = [];
	const closed = openArkaTui({ workspace: alpha, terminal, services: {
		launch(options) { launches.push(options); current = [run]; return run.name; },
		list: () => current,
		attach(selected) { assert.equal(terminal.started, false, "watching must release TUI terminal modes"); attached.push(selected); },
		stop(selected) { stopped.push(selected); },
		capture(selected) { captured.push(selected); return "fixture agent output"; },
	} });
	try {
		terminal.send("/settings"); terminal.send("\r");
		terminal.down(6); terminal.send("\r"); // Explicit network selection.
		terminal.down(1); terminal.send("\r"); // Host.
		terminal.send("\x1b"); // Return to the composer.
		assert.equal(launches.length, 0, "configuring the next run must not launch it");
		terminal.send("Review saved project notes"); terminal.send("\r"); // Start, then show Runs.
		assert.equal(launches.length, 1);
		assert.equal(launchValues(launches[0]).workspace, alpha);
		assert.equal(launchValues(launches[0]).task, "Review saved project notes");
		assert.equal(launchValues(launches[0])["sandbox-network"], "host");
		terminal.send("\r"); terminal.send("\r"); // Select run, watch.
		assert.deepEqual(attached, [run]);
		assert.deepEqual(captured, [run], "selecting a run must show its output immediately");
		assert.equal(terminal.started, true, "TUI resumes after detaching from the run");
		terminal.send("\r"); terminal.down(2); terminal.send("\r"); // Select run, skip Steer, stop.
		assert.deepEqual(stopped, [run]);
		terminal.send("\r"); terminal.down(1); terminal.send("\r"); // Steer and Stop are gone; this is Back.
		assert.equal(stopped.length, 1, "UI must not send a second interrupt while a stop is pending");
	} finally { if (terminal.started) terminal.send("\x03"); await closed; }
	assert.equal(terminal.started, false);
	assert.equal(stopped.length, 1, "closing the UI must not stop any run");
});

test("Pi TUI applies a builtin preset to the next launch", { timeout: 10_000 }, async (t) => {
	const { alpha } = homeFixture(t);
	const terminal = new FakeTerminal();
	const launches: ReturnType<typeof buildTuiLaunch>[] = [];
	const closed = openArkaTui({ workspace: alpha, terminal, services: {
		launch(options) { launches.push(options); return "arka-ws-alpha-deadbeef"; }, list: () => [],
	} });
	try {
		terminal.send("/preset"); terminal.send("\r"); terminal.send("\r"); // Quick.
		assert.equal(launches.length, 0, "choosing a preset must not start a run");
		terminal.send("Review notes with the quick limits"); terminal.send("\r");
		assert.equal(launches.length, 1);
		const values = launchValues(launches[0]);
		assert.equal(values.workspace, alpha);
		assert.equal(values.task, "Review notes with the quick limits");
		assert.equal(values["gen-minutes"], "15");
		assert.equal(values["max-generations"], "1");
		assert.equal(values["total-minutes"], "15");
		assert.equal(values["sandbox-network"], "none");
	} finally { if (terminal.started) terminal.send("\x03"); await closed; }
});

test("slash suggestions describe commands, support arrow selection, and let Tab complete without executing", { timeout: 10_000 }, async (t) => {
	const { alpha } = homeFixture(t);
	const terminal = new FakeTerminal();
	let launches = 0;
	const closed = openArkaTui({ workspace: alpha, terminal, services: {
		launch() { launches++; return "arka-ws-alpha-deadbeef"; }, list: () => [],
	} });
	try {
		terminal.send("/");
		const suggestions = await visibleScreen(terminal);
		assert.match(suggestions, /Choose the workspace directory/);
		assert.match(suggestions, /Load a run configuration/);
		terminal.send("\x1b");
		assert.equal(terminal.started, true, "Escape dismisses suggestions without closing Arka");
		assert.doesNotMatch(await visibleScreen(terminal), /Choose the workspace directory/);
		terminal.send("\x15"); terminal.send("/");
		await visibleScreen(terminal);
		terminal.down(1); terminal.send("\r"); // Select /preset from the suggestions.
		assert.match(await visibleScreen(terminal), /Arka\s*\/\s*Presets/);
		assert.equal(launches, 0);
		terminal.send("\x1b");
		terminal.send("/se");
		assert.match(await visibleScreen(terminal), /Change model, time limits, and tools/);
		terminal.send("\t");
		assert.doesNotMatch(await visibleScreen(terminal), /Arka\s*\/\s*Configure a run/);
		assert.equal(launches, 0, "Tab completes a command without executing it");
		terminal.send("\x1b"); terminal.send("\r"); // Completed /settings still executes after dismissing suggestions.
		assert.match(await visibleScreen(terminal), /Arka\s*\/\s*Configure a run/);
		terminal.send("\x1b"); terminal.send("\r"); // Blank input.
		terminal.send("/does-not-exist"); terminal.send("\r");
		assert.match(await visibleScreen(terminal), /Unknown command/);
		assert.equal(launches, 0, "blank input and unknown commands must not become tasks");
	} finally { if (terminal.started) terminal.send("\x03"); await closed; }
});

test("submitting a command before stale suggestions refresh executes the current typed command", { timeout: 10_000 }, async (t) => {
	const { alpha } = homeFixture(t);
	const terminal = new FakeTerminal();
	let launches = 0;
	const closed = openArkaTui({ workspace: alpha, terminal, services: {
		launch() { launches++; return "arka-ws-alpha-deadbeef"; }, list: () => [],
	} });
	try {
		terminal.send("/");
		assert.match(await visibleScreen(terminal), /Choose the workspace directory/);
		terminal.send("runs"); terminal.send("\r"); // Submit before the asynchronous suggestion update.
		const screen = await visibleScreen(terminal);
		assert.match(screen, /Arka\s*\/\s*Runs/);
		assert.doesNotMatch(screen, /Unknown command|\/run\/workspace/);
		assert.equal(launches, 0);
	} finally { if (terminal.started) terminal.send("\x03"); await closed; }
});

test("the native composer preserves pasted multiline tasks and recalls submitted tasks with Up", { timeout: 10_000 }, async (t) => {
	const { alpha } = homeFixture(t);
	const terminal = new FakeTerminal();
	const launches: ReturnType<typeof buildTuiLaunch>[] = [];
	const closed = openArkaTui({ workspace: alpha, terminal, services: {
		launch(options) { launches.push(options); return "arka-ws-alpha-deadbeef"; }, list: () => [],
	} });
	const task = "Inspect the saved build notes.\nRecord the evidence in findings.md.";
	try {
		terminal.send(`\x1b[200~${task}\x1b[201~`);
		assert.equal(launches.length, 0, "pasting a task must not submit it");
		terminal.send("\r");
		assert.equal(launches.length, 1, "Enter submits a task exactly once");
		assert.equal(launchValues(launches[0]).task, task);
		terminal.send("\x1b"); // Return from Runs to the persistent composer.
		terminal.send("\x1b[A"); // Recall the last submitted task.
		const recalled = await visibleScreen(terminal);
		assert.match(recalled, /Inspect the saved build notes\./);
		assert.match(recalled, /Record the evidence in findings\.md\./);
		terminal.send("\r");
		assert.equal(launches.length, 2);
		assert.equal(launchValues(launches[1]).task, task);
	} finally { if (terminal.started) terminal.send("\x03"); await closed; }
});

test("Alt-Enter adds a line and a failed launch keeps the task available for retry", { timeout: 10_000 }, async (t) => {
	const { alpha } = homeFixture(t);
	const terminal = new FakeTerminal();
	const attempts: ReturnType<typeof buildTuiLaunch>[] = [];
	const closed = openArkaTui({ workspace: alpha, terminal, services: {
		launch(options) {
			attempts.push(options);
			if (attempts.length === 1) throw new Error("Fixture tmux launch unavailable");
			return "arka-ws-alpha-deadbeef";
		}, list: () => [],
	} });
	try {
		terminal.send("Inspect saved observations."); terminal.send("\x1b\r"); terminal.send("Write a short report.");
		assert.equal(attempts.length, 0, "Alt-Enter must add a newline without launching");
		terminal.send("\r");
		assert.equal(attempts.length, 1);
		assert.equal(launchValues(attempts[0]).task, "Inspect saved observations.\nWrite a short report.");
		const failed = await visibleScreen(terminal);
		assert.match(failed, /Fixture tmux launch unavailable/);
		assert.match(failed, /Inspect saved observations\./);
		assert.match(failed, /Write a short report\./);
		terminal.send("\r");
		assert.equal(attempts.length, 2, "a second Enter retries the retained task");
		assert.equal(launchValues(attempts[1]).task, launchValues(attempts[0]).task);
	} finally { if (terminal.started) terminal.send("\x03"); await closed; }
});

test("Pi TUI saves a configuration and reloads it in a new UI without replacing its workspace or new task", { timeout: 10_000 }, async (t) => {
	const { alpha, beta } = homeFixture(t);
	const first = new FakeTerminal();
	const firstClosed = openArkaTui({ workspace: alpha, terminal: first, services: {
		launch() { assert.fail("saving a preset must not launch a run"); }, list: () => [],
	} });
	try {
		first.send("/preset"); first.send("\r"); first.send("\r"); // Quick.
		first.send("/settings"); first.send("\r"); first.down(6); first.send("\r");
		first.down(1); first.send("\r"); // Host, then settings.
		first.down(2); first.send("\r"); first.send("Old task that must not be saved in the preset"); first.send("\r");
		first.send("\x1b"); // Editing Task in Settings saves it without launching.
		first.send("/save"); first.send("\r"); first.send("Quick smoke test"); first.send("\r");
		first.send("/quit"); first.send("\r");
	} finally { if (first.started) first.send("\x03"); await firstClosed; }

	const second = new FakeTerminal();
	const launches: ReturnType<typeof buildTuiLaunch>[] = [];
	const secondClosed = openArkaTui({ workspace: alpha, terminal: second, services: {
		launch(options) { launches.push(options); return "arka-ws-beta-cafebabe"; }, list: () => [],
	} });
	try {
		second.send("/workspace"); second.send("\r"); second.send("\x15"); second.send(beta); second.send("\r");
		second.send("/settings"); second.send("\r"); second.down(2); second.send("\r");
		second.send("New task after reopening Arka"); second.send("\r"); second.send("\x1b");
		assert.equal(launches.length, 0, "editing Task in Settings must not launch a run");
		second.send("/preset"); second.send("\r"); second.down(4); second.send("\r"); // Saved preset after builtins.
		second.send("/start"); second.send("\r");
		assert.equal(launches.length, 1);
		const values = launchValues(launches[0]);
		assert.equal(values.workspace, beta, "loading a preset must keep the selected workspace");
		assert.equal(values.task, "New task after reopening Arka");
		assert.equal(values["gen-minutes"], "15");
		assert.equal(values["max-generations"], "1");
		assert.equal(values["total-minutes"], "15");
		assert.equal(values["sandbox-network"], "host");
	} finally { if (second.started) second.send("\x03"); await secondClosed; }
});

test("Steer sends one message to the selected running run; Esc sends nothing", { timeout: 10_000 }, async (t) => {
	const { alpha } = homeFixture(t);
	const terminal = new FakeTerminal();
	const run: ArkaRun = { name: "arka-ws-alpha-deadbeef", pane: "%42", kind: "running" };
	const steered: [ArkaRun, string][] = [];
	const closed = openArkaTui({ workspace: alpha, terminal, services: {
		launch: () => "unexpected", list: () => [run], attach() {}, stop() { assert.fail("steering must not stop the run"); },
		steer(selected, message) { steered.push([selected, message]); }, capture: () => "fixture output",
	} });
	try {
		terminal.send("/runs"); terminal.send("\r"); terminal.send("\r"); // Open the running run.
		terminal.down(1); terminal.send("\r"); // Steer.
		assert.match(await visibleScreen(terminal), /Steer arka-ws-alpha-deadbeef[\s\S]*Read after the agent's current step/);
		terminal.send("Check the retry loop"); terminal.send("\r");
		assert.deepEqual(steered, [[run, "Check the retry loop"]]);
		assert.match(await visibleScreen(terminal), /Steer\s+Send the agent a message/, "sending returns to the run");
		terminal.down(1); terminal.send("\r"); terminal.send("never sent"); terminal.send("\x1b");
		assert.equal(steered.length, 1, "Esc cancels without sending");
	} finally { if (terminal.started) terminal.send("\x03"); await closed; }
});

test("leaving the TUI without a stop action preserves an existing run", { timeout: 10_000 }, async (t) => {
	const { alpha } = homeFixture(t);
	const terminal = new FakeTerminal();
	let stops = 0, launches = 0;
	const closed = openArkaTui({ workspace: alpha, terminal, services: {
		launch() { launches++; return "unexpected"; }, list: () => [{ name: "arka-ws-beta-cafebabe", pane: "%9", kind: "running" }],
		attach() {}, stop() { stops++; }, capture: () => "fixture output",
	} });
	terminal.send("/runs"); terminal.send("\r"); terminal.send("\r"); // Open an existing run's live preview.
	terminal.send("\x03");
	await closed;
	assert.equal(stops, 0);
	assert.equal(launches, 0);
	assert.equal(terminal.started, false);
});

test("a live preview notices run completion and removes its stop action", { timeout: 10_000 }, async (t) => {
	const { alpha } = homeFixture(t);
	t.mock.timers.enable({ apis: ["setInterval"] });
	const terminal = new FakeTerminal();
	let current: ArkaRun = { name: "arka-ws-gamma-cafebabe", pane: "%17", kind: "running" };
	let stops = 0;
	const captured: ArkaRun[] = [];
	const closed = openArkaTui({ workspace: alpha, terminal, services: {
		launch: () => "unexpected", list: () => [current], attach() {}, stop() { stops++; },
		capture(run) { captured.push(run); return "fixture output"; },
	} });
	try {
		terminal.send("/runs"); terminal.send("\r"); terminal.send("\r");
		assert.equal(captured.length, 1);
		current = { ...current, kind: "exited", exitCode: 0 };
		t.mock.timers.tick(2000);
		assert.equal(captured.at(-1)?.kind, "exited", "preview must refresh the run's state");
		terminal.down(1); terminal.send("\r"); // Finished run has Watch and Back; no Stop.
		assert.equal(stops, 0);
		const beforeLeaving = captured.length;
		t.mock.timers.tick(4000);
		assert.equal(captured.length, beforeLeaving, "leaving the preview must cancel its refresh timer");
	} finally { if (terminal.started) terminal.send("\x03"); await closed; }
});

test("completed run details keep the original summary when its notebook gains newer records", { timeout: 10_000 }, async (t) => {
	const { root, alpha } = homeFixture(t);
	const original = completion(1, "Original run: identified the saved schema version.", true);
	const newer = completion(2, "Newer run: unrelated migration check.", true);
	const notebook = notebookFixture(root, [original, newer]);
	const terminal = new FakeTerminal();
	terminal.columns = 80; terminal.rows = 24;
	const run: ArkaRun = { name: "arka-ws-alpha-original", pane: "%31", kind: "exited", exitCode: 0 };
	const attached: ArkaRun[] = [];
	const closed = openArkaTui({ workspace: alpha, terminal, services: {
		launch() { assert.fail("viewing a completed run must not launch a new run"); }, list: () => [run],
		attach(selected) { attached.push(selected); }, stop() { assert.fail("completed runs cannot be stopped"); },
		capture: () => `VERIFIED (check_passed) after 1 generation(s)\n  gen 1: done, check passed\nnotebook: ${notebook}\n`,
	} });
	try {
		terminal.send("/runs"); terminal.send("\r");
		assert.match(await visibleScreen(terminal), /Verified/);
		terminal.send("\r");
		const details = await visibleScreen(terminal);
		assert.match(details, /Checker passed/);
		assert.match(details, /Original run: identified the saved schema version\./);
		assert.doesNotMatch(details, /Newer run|unrelated migration|Stop gracefully/);
		assert.match(details, /Full summary/);
		terminal.send("\r"); // Watch remains the first action.
		assert.deepEqual(attached, [run]);
		assert.match(await visibleScreen(terminal), /Arka\s*\/\s*Runs/);
	} finally { if (terminal.started) terminal.send("\x03"); await closed; }
});

test("completed run status distinguishes a checker verdict, a reviewed claim, a legacy claim, and a bare exit zero", { timeout: 10_000 }, async (t) => {
	const { root, alpha } = homeFixture(t);
	const verified = completion(1, "Verified fixture summary.", true), reviewed = completion(2, "Reviewed fixture summary."), legacy = completion(3, "Legacy claim.");
	const notebook = notebookFixture(root, [verified, reviewed, legacy]);
	const runs: ArkaRun[] = [
		{ name: "arka-ws-alpha-verified", pane: "%51", kind: "exited", exitCode: 0 },
		{ name: "arka-ws-beta-reviewed", pane: "%52", kind: "exited", exitCode: 0 },
		{ name: "arka-ws-gamma-unrecorded", pane: "%53", kind: "exited", exitCode: 0 },
		{ name: "arka-ws-gamma-legacy", pane: "%54", kind: "exited", exitCode: 0 },
	];
	const output = new Map([
		["%51", formatRunResult({ success: true, stopReason: "check_passed", generations: [verified] }, notebook)],
		["%52", formatRunResult({ success: true, stopReason: "reviewed", generations: [verified, reviewed] }, notebook)],
		["%53", "Ordinary output without a completed result."],
		// Printed by Arka before reviews existed: the agent's word only.
		["%54", `CLAIMED DONE (no check) (done) after 1 generation(s)\n  gen 3: done\nnotebook: ${notebook}`],
	]);
	const terminal = new FakeTerminal();
	terminal.columns = 80; terminal.rows = 24;
	const closed = openArkaTui({ workspace: alpha, terminal, services: {
		launch() { assert.fail("reading status must not launch a run"); }, list: () => runs,
		attach() { assert.fail("reading status must not attach tmux"); }, stop() { assert.fail("completed runs cannot be stopped"); },
		capture(run) { const captured = output.get(run.pane); assert.ok(captured); return captured; },
	} });
	try {
		terminal.send("/runs"); terminal.send("\r");
		const listing = await visibleScreen(terminal);
		assert.match(listing, /arka-ws-alpha-verified[^\r\n]*Verified/);
		assert.match(listing, /arka-ws-beta-reviewed[^\r\n]*Reviewed/);
		assert.match(listing, /arka-ws-gamma-unrecorded[^\r\n]*Exited \(0\)/);
		assert.match(listing, /arka-ws-gamma-legacy[^\r\n]*Claimed done/);
		terminal.down(1); terminal.send("\r");
		const review = await visibleScreen(terminal);
		assert.match(review, /Reviewed.*Reviewer accepted · no checker/);
		assert.match(review, /Reviewed fixture summary\./);
		assert.doesNotMatch(review, /Verified|Checker passed|Claimed done|Stop gracefully/);
		terminal.send("\x1b"); terminal.down(2); terminal.send("\r");
		const unknown = await visibleScreen(terminal);
		assert.match(unknown, /Exited \(0\).*Summary unavailable/);
		assert.match(unknown, /Ordinary output without a completed result\./);
		assert.doesNotMatch(unknown, /Verified|Claimed done|Checker passed|Full summary|Stop gracefully/);
	} finally { if (terminal.started) terminal.send("\x03"); await closed; }
});

test("long completed summaries fit an 80x24 terminal and support paging, Home, End, and Back", { timeout: 10_000 }, async (t) => {
	const { root, alpha } = homeFixture(t);
	const summary = ["FIRST SUMMARY MARKER", ...Array.from({ length: 60 }, (_, index) => `Finding ${String(index + 1).padStart(2, "0")}: ${"saved evidence ".repeat(12)}`), "FINAL SUMMARY MARKER"].join("\n");
	const record = completion(1, summary);
	const notebook = notebookFixture(root, [record]);
	const run: ArkaRun = { name: "arka-ws-gamma-long-summary", pane: "%61", kind: "exited", exitCode: 0 };
	const terminal = new FakeTerminal();
	terminal.columns = 80; terminal.rows = 24;
	const closed = openArkaTui({ workspace: alpha, terminal, services: {
		launch() { assert.fail("reading a summary must not launch a run"); }, list: () => [run],
		attach() { assert.fail("paging must not attach tmux"); }, stop() { assert.fail("completed runs cannot be stopped"); },
		capture: () => formatRunResult({ success: true, stopReason: "reviewed", generations: [record] }, notebook),
	} });
	try {
		terminal.send("/runs"); terminal.send("\r"); terminal.send("\r");
		const preview = await visibleScreen(terminal);
		assert.match(preview, /FIRST SUMMARY MARKER/);
		assert.match(preview, /Open Full summary to read more/);
		assert.match(preview, /Watch in tmux/);
		assert.match(preview, /Back/);
		assert.doesNotMatch(preview, /FINAL SUMMARY MARKER/);
		terminal.down(1); terminal.send("\r");
		assert.match(await visibleScreen(terminal), /FIRST SUMMARY MARKER/);
		terminal.send("\x1b[6~"); // PageDown.
		assert.doesNotMatch(await visibleScreen(terminal), /FIRST SUMMARY MARKER/);
		terminal.send("\x1b[5~"); // PageUp.
		assert.match(await visibleScreen(terminal), /FIRST SUMMARY MARKER/);
		terminal.send("\x1b[F"); // End.
		const lastPage = await visibleScreen(terminal);
		assert.match(lastPage, /FINAL SUMMARY MARKER/);
		assert.doesNotMatch(lastPage, /FIRST SUMMARY MARKER/);
		terminal.send("\x1b[H"); // Home.
		assert.match(await visibleScreen(terminal), /FIRST SUMMARY MARKER/);
		terminal.down(1);
		assert.doesNotMatch(await visibleScreen(terminal), /FIRST SUMMARY MARKER/);
		terminal.send("\x1b[A");
		assert.match(await visibleScreen(terminal), /FIRST SUMMARY MARKER/);
		terminal.send("\x1b");
		const returned = await visibleScreen(terminal);
		assert.match(returned, /Watch in tmux/);
		assert.match(returned, /Full summary/);
		assert.match(returned, /FIRST SUMMARY MARKER/);
		terminal.down(2); terminal.send("\r"); // Back returns to Runs.
		assert.match(await visibleScreen(terminal), /Arka\s*\/\s*Runs/);
	} finally { if (terminal.started) terminal.send("\x03"); await closed; }
});

test("the run list shows newest first when each run started, how far it got, and its task", { timeout: 10_000 }, async (t) => {
	const { alpha } = homeFixture(t);
	const now = Date.now();
	const runs: ArkaRun[] = [
		{ name: "arka-beta-11111111", pane: "%61", kind: "exited", exitCode: 1, startedAt: now - 3 * 3_600_000, endedAt: now - 3_600_000, generation: 4, maxGenerations: 4, outcome: "time", task: "Older benchmark run" },
		{ name: "arka-alpha-22222222", pane: "%62", kind: "running", startedAt: now - 37 * 60_000, workspace: "/tmp/ws-alpha", generation: 2, maxGenerations: 4, task: "Refactor the parser" },
		// Finished by a reviewed `done`: the outcome label alone must say so, even when the pane footer cannot be read.
		{ name: "arka-gamma-33333333", pane: "%63", kind: "exited", exitCode: 0, startedAt: now - 2 * 3_600_000, endedAt: now - 2 * 3_600_000 + 13 * 60_000, generation: 1, maxGenerations: 4, outcome: "reviewed", task: "Summarize test failures" },
		{ name: "arka-beta-44444444", pane: "%64", kind: "exited", exitCode: 1, startedAt: now - 4 * 3_600_000, endedAt: now - 4 * 3_600_000 + 5 * 60_000, generation: 1, maxGenerations: 4, outcome: "blocked", task: "Publish the release" },
	];
	const terminal = new FakeTerminal();
	terminal.columns = 120; terminal.rows = 24;
	const closed = openArkaTui({ workspace: alpha, terminal, services: {
		launch() { assert.fail("listing must not launch a run"); }, list: () => runs,
		attach() {}, stop() {}, capture: () => "fixture output",
	} });
	try {
		terminal.send("/runs"); terminal.send("\r");
		const listing = await visibleScreen(terminal);
		assert.match(listing, /\d\d:\d\d {2}alpha\s+Running · session 2\/4 · 37m · “Refactor the parser”/);
		assert.match(listing, /\d\d:\d\d {2}beta\s+Out of time · 4 sessions · 2h 0m · “Older benchmark run”/);
		assert.match(listing, /\d\d:\d\d {2}gamma\s+Reviewed · 1 session · 13m · “Summarize test failures”/);
		assert.match(listing, /\d\d:\d\d {2}beta\s+Blocked · needs you · 1 session · 5m · “Publish the release”/);
		assert.ok(listing.indexOf("alpha") < listing.indexOf("beta"), "the newest run comes first");
		terminal.send("\r");
		assert.match(await visibleScreen(terminal), /\/tmp\/ws-alpha · started (?:[A-Z][a-z]{2} \d+ )?\d\d:\d\d · “Refactor the parser”/);
	} finally { if (terminal.started) terminal.send("\x03"); await closed; }
});

test("each launch is remembered and offered under /preset as a recent configuration that reloads its settings", { timeout: 10_000 }, async (t) => {
	const { alpha, beta } = homeFixture(t);
	const terminal = new FakeTerminal();
	terminal.columns = 120;
	const launches: ReturnType<typeof buildTuiLaunch>[] = [];
	const closed = openArkaTui({ workspace: alpha, terminal, services: {
		launch(options) { launches.push(options); return "arka-ws-alpha-cafebabe"; }, list: () => [],
	} });
	try {
		terminal.send("/settings"); terminal.send("\r");
		terminal.down(6); terminal.send("\r"); terminal.down(1); terminal.send("\r"); // Host network.
		terminal.down(2); terminal.send("\r");
		terminal.send("Run integration checks"); terminal.send("\r"); terminal.send("\x1b");
		terminal.send("/start"); terminal.send("\r");
		assert.equal(launches.length, 1);
		terminal.send("\x1b");
		terminal.send("/settings"); terminal.send("\r");
		terminal.down(6); terminal.send("\r"); terminal.send("\r"); // Back to offline.
		terminal.send("\x1b");
		terminal.send("/workspace"); terminal.send("\r"); terminal.send("\x15"); terminal.send(beta); terminal.send("\r");
		terminal.send("/preset"); terminal.send("\r");
		const menu = await visibleScreen(terminal);
		assert.match(menu, /Recent: 4×90m\s+host network · used \d\d:\d\d · “Run integration checks”/);
		terminal.down(4); terminal.send("\r"); // The recent entry follows the four built-in presets.
		terminal.send("/start"); terminal.send("\r");
		assert.equal(launches.length, 2);
		assert.equal(launchValues(launches[1])["sandbox-network"], "host", "a recent configuration restores its harness settings");
		assert.equal(launchValues(launches[1]).workspace, beta, "a recent configuration preserves the current workspace");
	} finally { if (terminal.started) terminal.send("\x03"); await closed; }
});
