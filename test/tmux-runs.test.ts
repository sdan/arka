import assert from "node:assert/strict";
import { test } from "node:test";
import type { ControlRequest, ControlResponse } from "../src/control.ts";
import { attachArkaRun, captureArkaRun, labelArkaPane, listArkaRuns, steerArkaRun, stopArkaRun, type ArkaRun } from "../src/tmux.ts";

const run: ArkaRun = { name: "arka-alpha-deadbeef", pane: "%42", kind: "running" };
const row = (entry: ArkaRun) => [
	entry.name,
	entry.pane,
	entry.kind === "running" ? "0" : "1",
	entry.kind === "running" ? "" : String(entry.exitCode ?? ""),
	entry.startedAt ? String(Math.floor(entry.startedAt / 1000)) : "",
	entry.endedAt ? String(Math.floor(entry.endedAt / 1000)) : "",
	entry.workspace ?? "",
	entry.controlSocket ?? "",
	entry.maxGenerations ? String(entry.maxGenerations) : "",
	entry.generation ? String(entry.generation) : "",
	entry.outcome ?? "",
	entry.task ?? "",
].join("\t");

test("run list includes only valid Arka panes and preserves running, success, failure, and unknown exit states", () => {
	const expected: ArkaRun[] = [
		run,
		{ name: "arka-beta-1234abcd", pane: "%7", kind: "exited", exitCode: 0 },
		{ name: "arka-gamma-aaaaaaaa", pane: "%8", kind: "exited", exitCode: 2 },
		{ name: "arka-other-ws-bbbbbbbb", pane: "%9", kind: "exited", exitCode: null },
	];
	const listed = listArkaRuns((args) => {
		assert.equal(args[0], "list-panes");
		assert.ok(args.includes("-a"));
		return [
			...expected.map(row),
			"personal-session\t%1\t0\t",
			"arka-alpha\t%2\t0\t",
			"arka-gamma-cccccccc\tnot-a-pane\t0\t",
			"arka-gamma-dddddddd\t%3\t2\t0",
			"", "malformed",
		].join("\n");
	});
	assert.deepEqual(listed, expected);
});

test("missing tmux server means no runs; permission and command failures remain visible", () => {
	for (const message of [
		"tmux failed: no server running on /tmp/tmux-1000/default",
		"tmux failed: error connecting to /tmp/tmux-1000/default (No such file or directory)",
	]) assert.deepEqual(listArkaRuns(() => { throw new Error(message); }), []);
	for (const message of [
		"tmux failed: error connecting to /tmp/tmux-1000/default (Operation not permitted)",
		"Cannot start tmux: spawnSync tmux ENOENT. Install tmux or use --foreground.",
	]) {
		const failure = new Error(message);
		assert.throws(() => listArkaRuns(() => { throw failure; }), (error) => error === failure);
	}
});

test("attach uses an exact session target and switches the existing client when already inside tmux", () => {
	const previous = process.env.TMUX;
	const calls: string[][] = [];
	try {
		delete process.env.TMUX;
		attachArkaRun(run, (args) => { calls.push(args); });
		process.env.TMUX = "/fixture/socket,123,0";
		attachArkaRun({ ...run, kind: "exited", exitCode: 0 }, (args) => { calls.push(args); });
		assert.deepEqual(calls, [
			["attach-session", "-t", `=${run.name}`],
			["switch-client", "-t", `=${run.name}`],
		]);
	} finally {
		if (previous === undefined) delete process.env.TMUX; else process.env.TMUX = previous;
	}
});

test("stop uses the control socket when present, and falls back to one C-c only for legacy running panes", async () => {
	const withSocket: ArkaRun = { ...run, controlSocket: "/tmp/arka-ctl-1/s" };
	const sent: [string, ControlRequest][] = [];
	const tmuxCalls: string[][] = [];
	await stopArkaRun(withSocket, (args) => {
		tmuxCalls.push(args);
		return row(withSocket);
	}, async (socketPath, req): Promise<ControlResponse> => {
		sent.push([socketPath, req]);
		return { ok: true };
	});
	assert.deepEqual(tmuxCalls.map((args) => args[0]), ["list-panes"], "control socket stop must not inject tmux keys");
	assert.deepEqual(sent, [["/tmp/arka-ctl-1/s", { type: "stop" }]]);

	// Legacy pane without a control socket falls back to C-c.
	const calls: string[][] = [];
	await stopArkaRun({ ...run, kind: "exited", exitCode: 0 }, (args) => {
		calls.push(args);
		return args[0] === "list-panes" ? row(run) : "";
	});
	assert.deepEqual(calls.map((args) => args[0]), ["list-panes", "send-keys"]);
	assert.deepEqual(calls[1], ["send-keys", "-t", run.pane, "C-c"]);
	assert.ok(!calls.some((args) => args[0].startsWith("kill")));

	const finishedCalls: string[][] = [];
	await stopArkaRun(run, (args) => {
		finishedCalls.push(args);
		return row({ ...run, kind: "exited", exitCode: 0 });
	});
	assert.deepEqual(finishedCalls.map((args) => args[0]), ["list-panes"], "a pane that finished after selection must not receive input");
});

test("steer uses the control socket when available (preserving multiline text), and falls back to send-keys for legacy runs", async () => {
	const withSocket: ArkaRun = { ...run, controlSocket: "/tmp/arka-ctl-2/s" };
	const sent: [string, ControlRequest][] = [];
	const socketCalls: string[][] = [];
	await steerArkaRun(withSocket, "line one\nline two", (args) => {
		socketCalls.push(args);
		return row(withSocket);
	}, async (socketPath, req): Promise<ControlResponse> => {
		sent.push([socketPath, req]);
		return { ok: true, delivery: "steered" };
	});
	assert.deepEqual(socketCalls.map((args) => args[0]), ["list-panes"]);
	assert.deepEqual(sent, [["/tmp/arka-ctl-2/s", { type: "steer", message: "line one\nline two" }]]);

	const calls: string[][] = [];
	const live = (args: string[]) => { calls.push(args); return args[0] === "list-panes" ? row(run) : ""; };
	// Legacy run without control socket: Ctrl-C and Ctrl-D are stripped and a leading "-" stays after "--".
	await steerArkaRun(run, "  -use the\nfallback mode\x03 now\x04 ", live);
	assert.deepEqual(calls.slice(1), [["send-keys", "-t", run.pane, "-l", "--", "-use the fallback mode now"], ["send-keys", "-t", run.pane, "Enter"]]);
	calls.length = 0;
	await steerArkaRun(run, "x".repeat(5000), live);
	assert.equal(calls[1].at(-1)?.length, 1000, "stays under the terminal's line limit");
	calls.length = 0;
	await steerArkaRun(run, " \x03\n ", live);
	assert.equal(calls.length, 0, "an empty message sends nothing");
	await assert.rejects(() => steerArkaRun(run, "hi", (args) => { calls.push(args); return row({ ...run, kind: "exited", exitCode: 0 }); }), /finished/);
	assert.deepEqual(calls.map((args) => args[0]), ["list-panes"]);
	await assert.rejects(() => steerArkaRun({ ...run, name: "personal-session" }, "hi", () => assert.fail("no tmux call")), /Select an Arka run/);
});

test("a stale or invalid selection cannot stop another pane or session", async () => {
	for (const current of [
		{ ...run, pane: "%43" },
		{ ...run, name: "arka-beta-cafebabe" },
	]) {
		const calls: string[][] = [];
		await assert.rejects(() => stopArkaRun(run, (args) => { calls.push(args); return row(current); }), /no longer available/);
		assert.deepEqual(calls.map((args) => args[0]), ["list-panes"]);
	}
	let commands = 0;
	const unexpected = () => { commands++; return ""; };
	await assert.rejects(() => stopArkaRun({ ...run, name: "personal-session" }, unexpected), /Select an Arka run/);
	assert.throws(() => attachArkaRun({ ...run, pane: "%42; kill-server" }, unexpected), /Select an Arka run/);
	assert.equal(commands, 0);
});

test("run preview rechecks identity, requests bounded output, and removes terminal control sequences", () => {
	const calls: string[][] = [];
	const output = captureArkaRun(run, (args) => {
		calls.push(args);
		if (args[0] === "list-panes") return row(run);
		return "first line\n\x1b[31mcolored text\x1b[0m\x1b]52;c;fixture\x07\n\x00last line";
	});
	assert.equal(output, "first line\ncolored text\nlast line");
	assert.deepEqual(calls[1], ["capture-pane", "-p", "-J", "-S", "-60", "-t", run.pane]);
	let requests = 0;
	assert.throws(() => captureArkaRun(run, () => { requests++; return row({ ...run, pane: "%43" }); }), /no longer available/);
	assert.equal(requests, 1, "a stale selection must not read a replacement pane");
});

test("runs carry tmux start/end times and the labels they wrote; a stray tab stays inside the task; bad labels are dropped", () => {
	const listed = listArkaRuns(() => [
		"arka-alpha-0123abcd\t%5\t0\t\t1793916079\t\t/tmp/ws-alpha\t/tmp/arka-ctl-1/s\t4\t2\t\tRefactor the parser",
		"arka-gamma-4567cdef\t%6\t1\t1\t1793891909\t1793891914\t\t\t\t\t\t",
		"arka-beta-89abcdef\t%7\t1\t1\t1793891909\t1793913546\t/tmp/ws-beta\trelative/bad\t3\t3\ttime\ttask\twith a tab",
		"arka-beta-aaaaaaaa\t%8\t1\t1\t1793891909\t1793913546\t/tmp/ws-beta\t\tlots\t0\tbogus\t",
	].join("\n"));
	assert.deepEqual(listed, [
		{ name: "arka-alpha-0123abcd", pane: "%5", kind: "running", startedAt: 1793916079000, workspace: "/tmp/ws-alpha", controlSocket: "/tmp/arka-ctl-1/s", maxGenerations: 4, generation: 2, task: "Refactor the parser" },
		{ name: "arka-gamma-4567cdef", pane: "%6", kind: "exited", exitCode: 1, startedAt: 1793891909000, endedAt: 1793891914000 },
		{ name: "arka-beta-89abcdef", pane: "%7", kind: "exited", exitCode: 1, startedAt: 1793891909000, endedAt: 1793913546000, workspace: "/tmp/ws-beta", maxGenerations: 3, generation: 3, outcome: "time", task: "task with a tab" },
		{ name: "arka-beta-aaaaaaaa", pane: "%8", kind: "exited", exitCode: 1, startedAt: 1793891909000, endedAt: 1793913546000, workspace: "/tmp/ws-beta" },
	]);
});

test("a run labels only its own pane, one line per value, and a tmux failure never stops the run", () => {
	const calls: string[][] = [];
	labelArkaPane({ workspace: "/tmp/ws-alpha", controlSocket: "/tmp/arka-ctl-1/s", task: "line one\n\tline two", maxGenerations: 4 }, "%5", (args) => { calls.push(args); return ""; });
	labelArkaPane({ generation: 2 }, "%5", (args) => { calls.push(args); return ""; });
	assert.deepEqual(calls, [
		["set-option", "-p", "-t", "%5", "@arka-workspace", "/tmp/ws-alpha"],
		["set-option", "-p", "-t", "%5", "@arka-control", "/tmp/arka-ctl-1/s"],
		["set-option", "-p", "-t", "%5", "@arka-generations", "4"],
		["set-option", "-p", "-t", "%5", "@arka-task", "line one line two"],
		["set-option", "-p", "-t", "%5", "@arka-generation", "2"],
	]);
	labelArkaPane({ outcome: "reviewed" }, undefined, () => assert.fail("outside tmux there is nothing to label"));
	labelArkaPane({ outcome: "reviewed" }, "not-a-pane", () => assert.fail("only a pane id is a valid target"));
	assert.doesNotThrow(() => labelArkaPane({ outcome: "reviewed" }, "%5", () => { throw new Error("tmux failed"); }));
});
