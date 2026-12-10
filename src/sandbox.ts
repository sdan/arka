/** Linux tool isolation: no host-tool fallback, no workspace-supplied policy, no host environment inheritance. */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition, createBashToolDefinition,
	createGrepToolDefinition, createFindToolDefinition, createLsToolDefinition, type ExtensionFactory, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { isInside } from "./state.ts";
import { HISTORY_SKILL_DIR, PROLONG_HISTORY_PATH, prolongLogPath } from "./prolong.ts";

export const SANDBOX_TOOLS = ["read", "write", "edit", "bash", "grep", "find", "ls"] as const;
export const HISTORY_PATH = "/harness-history";
export interface SandboxOptions {
	/** Explicit operator opt-in. Host networking grants unrestricted host network access; the default has no network. */
	network?: "none" | "host";
	/** Trusted check files: mounted read-only for checks, never for agent tools. */
	graderDir?: string;
	/** Trusted skill files, exposed read-only to tools. */
	skillsDir?: string;
	/** API keys from ~/.config/arka/agent-env, as environment variables. The agent can read these by design. */
	env?: Record<string, string>;
	/** Reuse another sandbox's /tmp (the operator's drop-in shares the run's). The owner creates and removes it. */
	scratchDir?: string;
}

export class ToolSandbox {
	readonly workspace: string;
	readonly stateDir: string;
	readonly options: SandboxOptions;
	private readonly root = dirname(dirname(fileURLToPath(import.meta.url)));
	private readonly active = new Set<ReturnType<typeof spawn>>();
	private ready = false;
	readonly scratch: string;
	private readonly ownsScratch: boolean;
	private mutations: Promise<unknown> = Promise.resolve();

	constructor(workspace: string, stateDir: string, options: SandboxOptions = {}) {
		if (process.platform !== "linux") throw new Error("The hardened harness requires Linux with bubblewrap.");
		this.workspace = realpathSync(workspace);
		this.stateDir = realpathSync(stateDir);
		this.options = { ...options };
		if (options.network && options.network !== "none" && options.network !== "host") throw new Error("Invalid sandbox network policy");
		for (const protectedPath of [this.stateDir, this.root, "/usr", "/etc", "/opt/arka"]) {
			if (isInside(this.workspace, protectedPath) || isInside(protectedPath, this.workspace)) {
				throw new Error(`Workspace overlaps protected path: ${protectedPath}`);
			}
		}
		for (const key of ["graderDir", "skillsDir"] as const) {
			if (!options[key]) continue;
			const path = realpathSync(options[key]);
			if (isInside(this.workspace, path) || isInside(path, this.workspace) || isInside(path, this.stateDir)) {
				throw new Error(`${key} must be separate from the workspace and harness state`);
			}
			this.options[key] = path;
		}
		mkdirSync(join(this.stateDir, "sessions"), { recursive: true, mode: 0o700 });
		mkdirSync(dirname(prolongLogPath(this.stateDir)), { recursive: true, mode: 0o700 });
		this.ownsScratch = !options.scratchDir;
		this.scratch = options.scratchDir ? realpathSync(options.scratchDir) : mkdtempSync(join(this.stateDir, "tool-tmp-"));
		if (!isInside(this.stateDir, this.scratch)) throw new Error("scratchDir must be inside the harness state");
	}

	private args(command: string[], checking = false): string[] {
		// No --clearenv: bwrap is spawned with exactly options.env (see launch), never the host environment.
		const args = ["--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL"];
		if (this.options.network === "host") args.push("--share-net");
		args.push("--ro-bind", "/usr", "/usr");
		for (const path of ["/bin", "/sbin", "/lib", "/lib64"]) {
			if (existsSync(path)) args.push("--ro-bind", path, path);
		}
		for (const path of ["/etc/ld.so.cache", "/etc/alternatives", "/etc/ssl/certs"]) {
			if (existsSync(path)) args.push("--ro-bind", path, path);
		}
		if (this.options.network === "host") {
			for (const path of ["/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf"]) {
				if (existsSync(path)) args.push("--ro-bind", path, path);
			}
		}
		args.push("--proc", "/proc", "--dev", "/dev", "--bind", this.scratch, "/tmp", "--dir", "/tmp/home");
		args.push("--setenv", "HOME", "/tmp/home", "--setenv", "TMPDIR", "/tmp", "--setenv", "PATH", "/opt/arka:/usr/local/bin:/usr/bin:/bin", "--setenv", "LANG", "C.UTF-8");
		args.push("--ro-bind", realpathSync(process.execPath), "/opt/arka/node");
		args.push("--ro-bind", "/usr/bin/fdfind", "/opt/arka/fd");
		args.push("--ro-bind", realpathSync(join(this.root, "node_modules")), "/opt/arka/node_modules");
		args.push("--ro-bind", join(this.root, "src", "sandbox-worker.ts"), "/opt/arka/sandbox-worker.ts");
		args.push("--bind", this.workspace, this.workspace);
		// Hide project-local Pi configuration: the agent must not be able to read or plant it.
		args.push("--tmpfs", join(this.workspace, ".pi"), "--remount-ro", join(this.workspace, ".pi"));
		if (!checking) {
			args.push("--ro-bind", join(this.stateDir, "sessions"), HISTORY_PATH);
			args.push("--ro-bind", dirname(prolongLogPath(this.stateDir)), PROLONG_HISTORY_PATH);
			args.push("--ro-bind", HISTORY_SKILL_DIR, HISTORY_SKILL_DIR);
		}
		if (this.options.skillsDir) args.push("--ro-bind", this.options.skillsDir, this.options.skillsDir);
		if (checking && this.options.graderDir) args.push("--ro-bind", this.options.graderDir, this.options.graderDir);
		return [...args, "--remount-ro", "/", "--chdir", this.workspace, "--", ...command];
	}

	private launch(command: string[], checking = false, signal?: AbortSignal) {
		if (signal?.aborted) throw new Error("Sandbox operation aborted");
		const child = spawn("/usr/bin/bwrap", this.args(command, checking), {
			// The environment is passed here, not as --setenv flags, so key values never appear in `ps` output.
			cwd: "/", env: { ...this.options.env }, stdio: ["pipe", "pipe", "pipe"], detached: true,
		});
		this.active.add(child);
		const abort = () => this.kill(child);
		signal?.addEventListener("abort", abort, { once: true });
		child.once("close", () => { this.active.delete(child); signal?.removeEventListener("abort", abort); });
		return child;
	}

	private kill(child: ReturnType<typeof spawn>) {
		if (child.pid) {
			try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
		}
	}

	dispose() {
		this.ready = false;
		for (const child of this.active) this.kill(child);
		if (this.ownsScratch) rmSync(this.scratch, { recursive: true, force: true });
	}

	resetScratch() {
		if (this.active.size) throw new Error("Cannot reset sandbox scratch while a tool is active");
		rmSync(this.scratch, { recursive: true, force: true });
		mkdirSync(this.scratch, { mode: 0o700 });
	}

	async initialize(): Promise<void> {
		const probe = await this.command("test -d /proc/self && test -d \"$HOME\"", undefined, 10_000);
		if (!probe.passed) throw new Error(`Sandbox startup failed; refusing to run tools: ${probe.output}`);
		this.ready = true;
	}

	/** A shell command inside the agent's own boundary, output streamed: the operator's `!` during a drop-in. */
	shell(command: string, onData: (data: Buffer) => void, signal?: AbortSignal, timeout = 600_000): Promise<{ exitCode: number | null }> {
		if (!this.ready) throw new Error("Sandbox is not initialized; no host fallback is available");
		return new Promise((resolve, reject) => {
			const child = this.launch(["/bin/sh", "-c", command], false, signal);
			child.stdout!.on("data", onData); child.stderr!.on("data", onData);
			const timer = setTimeout(() => this.kill(child), timeout);
			child.once("error", (error) => { clearTimeout(timer); reject(error); });
			child.once("close", (code, killed) => { clearTimeout(timer); resolve({ exitCode: code ?? (killed ? 137 : null) }); });
			child.stdin!.end();
		});
	}

	/** Check commands get their own boundary: testing agent-written code must not execute it on the host. */
	command(command: string, signal?: AbortSignal, timeout = 600_000): Promise<{ passed: boolean; output: string }> {
		return new Promise((resolve, reject) => {
			const child = this.launch(["/bin/sh", "-c", command], true, signal);
			let output = "";
			const capture = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-16_000); };
			child.stdout!.on("data", capture); child.stderr!.on("data", capture);
			const timer = setTimeout(() => this.kill(child), timeout);
			child.once("error", (error) => { clearTimeout(timer); reject(error); });
			child.once("close", (code) => { clearTimeout(timer); resolve({ passed: code === 0 && !signal?.aborted, output: output.slice(-4000) }); });
			child.stdin!.end();
		});
	}

	async execute(name: string, id: string, params: unknown, signal?: AbortSignal, onUpdate?: (value: any) => void): Promise<any> {
		// Pi's in-process mutation queue cannot coordinate separate workers. Keep file
		// edits/writes ordered here so two concurrent edits cannot overwrite one another.
		if (name === "write" || name === "edit") {
			const run = this.mutations.then(() => this.executeWorker(name, id, params, signal, onUpdate));
			this.mutations = run.catch(() => {});
			return run;
		}
		return this.executeWorker(name, id, params, signal, onUpdate);
	}

	private executeWorker(name: string, id: string, params: unknown, signal?: AbortSignal, onUpdate?: (value: any) => void): Promise<any> {
		if (!this.ready) throw new Error("Sandbox is not initialized; no host fallback is available");
		if (!SANDBOX_TOOLS.includes(name as typeof SANDBOX_TOOLS[number])) throw new Error(`Unsupported sandbox tool: ${name}`);
		return new Promise((resolve, reject) => {
			const child = this.launch(["/opt/arka/node", "/opt/arka/sandbox-worker.ts"], false, signal);
			let buffer = "", stderr = "", failure = "";
			let result: any;
			const timer = setTimeout(() => { failure = "Tool exceeded 10-minute execution limit"; this.kill(child); }, 600_000);
			child.stdout!.setEncoding("utf8");
			child.stdout!.on("data", (chunk: string) => {
				buffer += chunk;
				if (buffer.length > 32 * 1024 * 1024) { failure = "Tool output exceeded 32 MiB"; this.kill(child); return; }
				let end: number;
				while ((end = buffer.indexOf("\n")) !== -1) {
					const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
					try {
						const event = JSON.parse(line);
						if (event.type === "update") onUpdate?.(event.value);
						else if (event.type === "result") result = { content: event.value.content, details: event.value.details };
						else if (event.type === "error") failure = String(event.message);
					} catch { failure = "Invalid sandbox worker response"; this.kill(child); }
				}
			});
			child.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000); });
			child.once("error", (error) => { clearTimeout(timer); reject(error); });
			child.once("close", (code) => {
				clearTimeout(timer);
				if (signal?.aborted) reject(new Error("Sandbox operation aborted"));
				else if (failure || code !== 0 || !result) reject(new Error(failure || stderr || `Sandbox worker exited ${code}`));
				else resolve(result);
			});
			child.stdin!.on("error", () => {}); // startup errors are reported by the process close/error handlers
			child.stdin!.end(JSON.stringify({ name, id, params }));
		});
	}

	/** Registers the sandboxed tools; `only` limits which exist at all (the reviewer gets the read-only ones). */
	extension(only?: readonly (typeof SANDBOX_TOOLS[number])[]): ExtensionFactory {
		const definitions: ToolDefinition<any, any, any>[] = [createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition, createBashToolDefinition,
			createGrepToolDefinition, createFindToolDefinition, createLsToolDefinition].map((create) => create(this.workspace))
			.filter((definition) => !only || (only as readonly string[]).includes(definition.name));
		return (pi) => {
			for (const definition of definitions) {
				pi.registerTool({ ...definition, execute: (id, params, signal, onUpdate) => this.execute(definition.name, id, params, signal, onUpdate) });
			}
		};
	}
}
