import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";
import { RunControl, sendControlCommand, type SteerableSession } from "../src/control.ts";

function fakeSession() {
	let streaming = false;
	const steered: string[] = [];
	const followed: string[] = [];
	const session: SteerableSession = {
		get isStreaming() { return streaming; },
		async steer(text: string) { steered.push(text); return "queued"; },
		async followUp(text: string) { followed.push(text); return "queued"; },
		clearQueue() {
			const result = { steering: [...steered], followUp: [...followed] };
			steered.length = 0;
			followed.length = 0;
			return result;
		},
		async abort() { streaming = false; },
	};
	return { session, steered, followed, setStreaming: (v: boolean) => { streaming = v; } };
}

test("Unix control socket delivers live steers, follow-ups, status queries, and stop requests privately", async (t) => {
	const stops: boolean[] = [];
	const control = new RunControl({
		onStop: (force) => stops.push(force),
		status: { generation: 2, maxGenerations: 4, phase: "working", workspace: "/tmp/ws", stateDir: "/tmp/state", task: "Fix tests" },
	});
	const socketPath = await control.listen();
	t.after(() => control.close());

	assert.equal(statSync(dirname(socketPath)).mode & 0o777, 0o700, "control socket directory must be owner-only");
	assert.equal(statSync(socketPath).mode & 0o777, 0o600, "control socket must be owner-only");

	const fake = fakeSession();
	fake.setStreaming(true);
	control.attach(fake.session);

	const steerRes = await sendControlCommand(socketPath, { type: "steer", message: "Focus on parser.ts" });
	assert.deepEqual(steerRes, { ok: true, delivery: "steered" });
	assert.deepEqual(fake.steered, ["Focus on parser.ts"]);

	const followRes = await sendControlCommand(socketPath, { type: "follow_up", message: "Then run benchmarks" });
	assert.deepEqual(followRes, { ok: true, delivery: "queued" });
	assert.deepEqual(fake.followed, ["Then run benchmarks"]);

	const statusRes = await sendControlCommand(socketPath, { type: "status" });
	assert.equal(statusRes.ok, true);
	if (statusRes.ok) {
		assert.deepEqual(statusRes.status, {
			generation: 2, maxGenerations: 4, phase: "working", isStreaming: true, pendingMessages: 0,
			workspace: "/tmp/ws", stateDir: "/tmp/state", task: "Fix tests",
		});
	}

	// Detach reclaims any undelivered steers and follow-ups so nothing is dropped across boundaries.
	control.detach();
	const heldRes = await sendControlCommand(socketPath, { type: "steer", message: "For next generation" });
	assert.deepEqual(heldRes, { ok: true, delivery: "held" });
	assert.equal(control.take(), "Focus on parser.ts\n\nThen run benchmarks\n\nFor next generation");

	const stopRes = await sendControlCommand(socketPath, { type: "stop" });
	assert.deepEqual(stopRes, { ok: true });
	const forceStopRes = await sendControlCommand(socketPath, { type: "stop", force: true });
	assert.deepEqual(forceStopRes, { ok: true });
	assert.deepEqual(stops, [false, true]);

	control.close();
	assert.equal(existsSync(socketPath), false, "closing RunControl removes its socket");
	assert.equal(existsSync(dirname(socketPath)), false, "closing RunControl removes its private socket directory");
});

test("waitForInput wakes on UI input, control-socket steer, /continue, or abort", async () => {
	const control = new RunControl();

	// 1. UI message while paused
	const waitMsg = control.waitForInput();
	control.queueFromUi("Try the streaming parser");
	assert.deepEqual(await waitMsg, { kind: "message", text: "Try the streaming parser" });

	// 2. /continue
	const waitContinue = control.waitForInput();
	control.resumeAutonomous();
	assert.deepEqual(await waitContinue, { kind: "continue" });

	// 3. Abort signal
	const abort = new AbortController();
	const waitAbort = control.waitForInput(abort.signal);
	abort.abort();
	assert.deepEqual(await waitAbort, { kind: "aborted" });
});
