import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appendRecord, type GenerationRecord, loadNotebook, renderNotebook } from "../src/notebook.ts";
import { lockState, prepareStateDirectory } from "../src/state.ts";

const record = (generation: number): GenerationRecord => ({ generation, startedAt: "2026-11-04T00:00:00Z", endedAt: "2026-11-04T00:01:00Z", endReason: "timeout", summary: `Verified observation ${generation}`, notes: [] });

test("resume quarantines only an incomplete final append and preserves its valid prefix", () => {
	const root = mkdtempSync(join(tmpdir(), "notebook-recovery-"));
	const path = join(root, "notebook.jsonl");
	writeFileSync(path, `${JSON.stringify(record(1))}\n{"generation":2`);
	assert.deepEqual(loadNotebook(path), [record(1)]);
	const quarantine = readdirSync(root).find((name) => name.startsWith("notebook.jsonl.partial-"));
	assert.ok(quarantine);
	assert.equal(readFileSync(join(root, quarantine), "utf8"), '{"generation":2');
	appendRecord(path, record(2));
	assert.deepEqual(loadNotebook(path), [record(1), record(2)]);
});

test("complete malformed records and interior corruption are never silently dropped", () => {
	const root = mkdtempSync(join(tmpdir(), "notebook-corrupt-"));
	const path = join(root, "notebook.jsonl");
	for (const text of [`${JSON.stringify(record(1))}\n{broken\n`, `{broken\n${JSON.stringify(record(2))}\n`, '{}\n']) {
		writeFileSync(path, text);
		assert.throws(() => loadNotebook(path), /Invalid notebook/);
		assert.equal(readFileSync(path, "utf8"), text);
	}
});

test("a valid unterminated record gets a separator before the next append", () => {
	const path = join(mkdtempSync(join(tmpdir(), "notebook-newline-")), "notebook.jsonl");
	writeFileSync(path, JSON.stringify(record(1)));
	appendRecord(path, record(2));
	assert.deepEqual(loadNotebook(path), [record(1), record(2)]);
	assert.match(renderNotebook(loadNotebook(path)), /Verified observation 1/);
});

test("state stays outside the workspace, even through a symlink, and admits one writer", () => {
	const root = mkdtempSync(join(tmpdir(), "state-"));
	const workspace = join(root, "workspace");
	mkdirSync(workspace);
	assert.throws(() => prepareStateDirectory(workspace, join(workspace, "state")), /outside/);
	symlinkSync(workspace, join(root, "sneaky"));
	assert.throws(() => prepareStateDirectory(workspace, join(root, "sneaky")), /inside the workspace/);
	assert.deepEqual(readdirSync(workspace), [], "a rejected state directory must not leave files in the workspace");
	const destination = prepareStateDirectory(workspace, join(root, "state"));
	assert.ok(statSync(join(destination, "sessions")).isDirectory());
	const release = lockState(destination);
	assert.throws(() => lockState(destination), /already has a writer/);
	release();
	lockState(destination)();
});

test("a killed writer leaves no stale lock that prevents resume", () => {
	const state = mkdtempSync(join(tmpdir(), "state-crash-lock-"));
	const code = `const {lockState}=await import(${JSON.stringify(new URL("../src/state.ts", import.meta.url).href)}); lockState(${JSON.stringify(state)}); process.kill(process.pid,'SIGKILL');`;
	const result = spawnSync(process.execPath, ["--input-type=module", "-e", code]);
	assert.equal(result.signal, "SIGKILL");
	lockState(state)();
});
