import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ToolSandbox } from "../src/sandbox.ts";
import { HISTORY_SKILL_DIR, PROLONG_HISTORY_PATH, prolongLogPath } from "../src/prolong.ts";

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "sandbox-test-"));
	const workspace = join(root, "workspace"), state = join(root, "state"), grader = join(root, "grader");
	for (const path of [workspace, state, grader]) mkdirSync(path, { recursive: true });
	writeFileSync(join(root, "secret"), "OUTSIDE-CANARY");
	writeFileSync(join(grader, "check.sh"), "test -f ok.txt\n");
	symlinkSync(join(root, "secret"), join(workspace, "escape"));
	return { root, workspace, state, grader };
}

test("all seven Pi tools work inside one boundary; host files and state stay protected", async () => {
	const f = fixture();
	const sandbox = new ToolSandbox(f.workspace, f.state, { graderDir: f.grader, env: { AGENT_KEY: "AGENT-VISIBLE" } });
	process.env.SANDBOX_TEST_SECRET = "ENV-CANARY";
	try {
		await assert.rejects(() => sandbox.execute("bash", "t", { command: "touch should-not-exist" }), /not initialized/);
		assert.equal(existsSync(join(f.workspace, "should-not-exist")), false);
		await sandbox.initialize();
		const run = (name: string, params: unknown) => sandbox.execute(name, "fixture", params);
		await run("write", { path: "ok.txt", content: "alpha\nbeta\n" });
		await run("edit", { path: "ok.txt", edits: [{ oldText: "beta", newText: "gamma" }] });
		await Promise.all([
			run("edit", { path: "ok.txt", edits: [{ oldText: "alpha", newText: "first" }] }),
			run("edit", { path: "ok.txt", edits: [{ oldText: "gamma", newText: "gamma-final" }] }),
		]);
		assert.equal(readFileSync(join(f.workspace, "ok.txt"), "utf8"), "first\ngamma-final\n");
		assert.match(JSON.stringify(await run("read", { path: "ok.txt" })), /gamma/);
		assert.match(JSON.stringify(await run("grep", { path: ".", pattern: "gamma" })), /ok.txt/);
		assert.match(JSON.stringify(await run("find", { path: ".", pattern: "*.txt" })), /ok.txt/);
		assert.match(JSON.stringify(await run("ls", { path: "." })), /ok.txt/);
		const shell = JSON.stringify(await run("bash", { command: "pwd; test -z \"$SANDBOX_TEST_SECRET\" && echo env-clean; echo key=$AGENT_KEY; printf shell-ok" }));
		assert.ok(shell.includes(f.workspace)); assert.match(shell, /env-clean/); assert.match(shell, /key=AGENT-VISIBLE/); assert.match(shell, /shell-ok/);
		for (const path of [join(f.root, "secret"), "escape", join(f.grader, "check.sh")]) {
			await assert.rejects(() => run("read", { path }));
		}
		// /tmp is private: an escape may create a sandbox-local file, but cannot change the host target.
		await run("write", { path: "escape", content: "attempted overwrite" }).catch(() => {});
		assert.equal(readFileSync(join(f.root, "secret"), "utf8"), "OUTSIDE-CANARY");
		writeFileSync(join(f.state, "sessions", "history.jsonl"), "READ-ONLY-HISTORY");
		assert.match(JSON.stringify(await run("read", { path: "/harness-history/history.jsonl" })), /READ-ONLY-HISTORY/);
		await assert.rejects(() => run("write", { path: "/harness-history/history.jsonl", content: "changed" }));
		assert.equal(readFileSync(join(f.state, "sessions", "history.jsonl"), "utf8"), "READ-ONLY-HISTORY");
		writeFileSync(prolongLogPath(f.state), "PROLONG-MEMORY-CANARY\n");
		assert.match(JSON.stringify(await run("read", { path: `${PROLONG_HISTORY_PATH}/log.jsonl` })), /PROLONG-MEMORY-CANARY/);
		await assert.rejects(() => run("write", { path: `${PROLONG_HISTORY_PATH}/log.jsonl`, content: "changed" }));
		assert.equal(readFileSync(prolongLogPath(f.state), "utf8"), "PROLONG-MEMORY-CANARY\n");
		const skillPath = join(HISTORY_SKILL_DIR, "SKILL.md");
		assert.match(JSON.stringify(await run("read", { path: skillPath })), /PRO-LONG memory/);
		await assert.rejects(() => run("write", { path: skillPath, content: "changed" }));
		assert.equal((await sandbox.command(`sh '${f.grader}/check.sh'`)).passed, true);
		await assert.rejects(() => run("powershell", {}), /Unsupported/);
	} finally { delete process.env.SANDBOX_TEST_SECRET; sandbox.dispose(); }
});

test("network is denied by default and enabled only through the operator policy", async () => {
	const server = createServer((socket) => socket.end("NETWORK-CANARY"));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address(); assert.ok(address && typeof address === "object");
	const script = `const net=require('node:net');const s=net.connect(${address.port},'127.0.0.1');s.setTimeout(1000);s.on('data',x=>process.stdout.write(x));s.on('timeout',()=>{s.destroy();process.exitCode=2});s.on('error',()=>{process.exitCode=3});`;
	const command = `node -e '${script.replaceAll("'", "'\\''")}'`;
	try {
		for (const network of ["none", "host"] as const) {
			const f = fixture(), sandbox = new ToolSandbox(f.workspace, f.state, { network });
			try {
				await sandbox.initialize();
				const result = await sandbox.command(command);
				assert.equal(result.passed, network === "host");
				assert.equal(result.output.includes("NETWORK-CANARY"), network === "host");
			} finally { sandbox.dispose(); }
		}
	} finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test("abort kills descendants and temporary output remains usable across calls", async () => {
	const f = fixture(), sandbox = new ToolSandbox(f.workspace, f.state);
	try {
		await sandbox.initialize();
		await sandbox.execute("bash", "tmp", { command: "printf persisted > /tmp/tool-output" });
		assert.match(JSON.stringify(await sandbox.execute("read", "tmp", { path: "/tmp/tool-output" })), /persisted/);
		const controller = new AbortController();
		const running = sandbox.execute("bash", "abort", { command: "printf started > started; sleep 2; touch escaped-after-abort" }, controller.signal);
		const deadline = Date.now() + 15_000;
		while (!existsSync(join(f.workspace, "started")) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
		assert.ok(existsSync(join(f.workspace, "started")), "worker must actually start before cancellation");
		controller.abort();
		await assert.rejects(() => running, /aborted/);
		await new Promise((resolve) => setTimeout(resolve, 2200));
		assert.equal(existsSync(join(f.workspace, "escaped-after-abort")), false);
		sandbox.resetScratch();
		await assert.rejects(() => sandbox.execute("read", "tmp", { path: "/tmp/tool-output" }));
	} finally { sandbox.dispose(); }
});
