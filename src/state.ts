/** Host-owned lineage storage. The workspace is agent-writable; this directory is not mounted writable. */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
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

function isPidAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

/**
 * Acquire an exclusive writer lock on `stateDir`.
 * Uses kernel-backed `/usr/bin/flock` on Linux (released automatically by the kernel on crash);
 * falls back to an atomic `O_EXCL` PID lockfile on macOS / platforms without `flock`.
 */
export function lockState(stateDir: string, busy = "This lineage already has a writer"): () => void {
	const lock = join(stateDir, "writer.lock");
	if (existsSync("/usr/bin/flock")) {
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

	// Fallback for macOS / non-flock hosts: atomic O_EXCL lockfile with stale-PID recovery.
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const fd = openSync(lock, "wx", 0o600);
			try { writeFileSync(fd, String(process.pid)); }
			finally { closeSync(fd); }
			let released = false;
			return () => {
				if (released) return;
				released = true;
				try {
					if (readFileSync(lock, "utf8").trim() === String(process.pid)) unlinkSync(lock);
				} catch {}
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
			const holder = Number.parseInt(readFileSync(lock, "utf8").trim(), 10);
			if (isPidAlive(holder)) throw new Error(`${busy}: ${stateDir}`);
			try { unlinkSync(lock); } catch {}
		}
	}
	throw new Error(`${busy}: ${stateDir}`);
}
