/** Host-owned lineage storage. The workspace is agent-writable; this directory is not mounted writable. */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, ftruncateSync, mkdirSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

/** Everything Arka writes for itself: lineages under workspaces/. */
export const STATE_ROOT = join(homedir(), ".local", "state", "arka");

export function isInside(root: string, path: string): boolean {
	const rel = relative(root, path);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep));
}

/** One lineage per canonical workspace path, so each workspace gets its own notebook and history. */
export function workspaceStateDir(workspace: string): string {
	const canonical = realpathSync(workspace);
	const id = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
	return join(STATE_ROOT, "workspaces", `${basename(canonical)}-${id}`);
}

/** Create the lineage directory, refusing any location inside the writable workspace. */
export function prepareStateDirectory(workspace: string, requested = workspaceStateDir(workspace)): string {
	const stateDir = resolve(requested);
	mkdirSync(dirname(stateDir), { recursive: true, mode: 0o700 });
	// Check before creating it, so a bad --state-dir never leaves a directory in the workspace.
	if (isInside(realpathSync(workspace), join(realpathSync(dirname(stateDir)), basename(stateDir)))) {
		throw new Error("Harness state must be outside the writable workspace; choose --state-dir elsewhere.");
	}
	mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	// A symlinked --state-dir could still point into the workspace; check before writing anything through it.
	const canonical = realpathSync(stateDir);
	if (isInside(realpathSync(workspace), canonical)) throw new Error("Harness state resolves inside the workspace.");
	mkdirSync(join(canonical, "sessions"), { recursive: true, mode: 0o700 });
	return canonical;
}

/** The parent retains the locked open-file description after flock exits. The kernel releases it on crash. */
export function lockState(stateDir: string, busy = "This lineage already has a writer"): () => void {
	const lock = join(stateDir, "writer.lock");
	const fd = openSync(lock, "a+", 0o600);
	const result = spawnSync("/usr/bin/flock", ["--exclusive", "--nonblock", "3"], { stdio: ["ignore", "ignore", "pipe", fd] });
	if (result.error || result.status !== 0) {
		closeSync(fd);
		if (result.error) throw new Error("Lineage locking requires Linux flock", { cause: result.error });
		throw new Error(`${busy}: ${stateDir}`);
	}
	try { ftruncateSync(fd, 0); writeFileSync(fd, String(process.pid)); }
	catch (error) { closeSync(fd); throw error; }
	let released = false;
	return () => { if (!released) { released = true; closeSync(fd); } };
}
