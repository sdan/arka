/**
 * Dropping in: the operator takes over a run's conversation in Pi's own chat screen, then hands it back.
 *
 * Pi's session file is the source of truth, so control is handed over through the file, never shared: the harness
 * closes its session, stock `pi --session <file>` runs in the same terminal with dropin-extension.ts, and when it
 * exits the harness reopens the file. One writer at a time: Pi does not lock session files, and a second live
 * writer silently forks the conversation tree (verified against Pi 1.5.0).
 */
import { spawn } from "node:child_process";
import { chmodSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DropInConfig } from "./dropin-extension.ts";
import { SANDBOX_TOOLS, type SandboxOptions } from "./sandbox.ts";

export interface OperatorSessionRequest {
	sessionFile: string;
	workspace: string;
	stateDir: string;
	sandbox: SandboxOptions;
	notesFile: string;
	exaApiKey?: string;
	/** Appended to Pi's system prompt: the generation brief plus a line saying the operator is present. */
	systemPrompt: string;
	/** provider/id from Pi's registry; undefined uses Pi's default, as the harness does. */
	model?: string;
	thinkingLevel?: string;
	/** Hand control back by itself after this long with no new session entry. */
	idleMs?: number;
}

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const DEFAULT_IDLE_MS = 15 * 60_000;

/** The exact `pi` command line. Exported for tests. */
export function operatorPiArgs(request: OperatorSessionRequest, promptFile: string): string[] {
	return [
		join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js"),
		"--session", request.sessionFile,
		// Same reach as the headless session: no discovered extensions, skills, templates, context files or project config.
		"--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-approve",
		"--extension", join(ROOT, "src", "dropin-extension.ts"),
		"--tools", [...SANDBOX_TOOLS, "note", ...(request.exaApiKey ? ["web_search"] : [])].join(","),
		"--offline", // no update check or other startup network calls
		"--append-system-prompt", promptFile,
		...(request.model ? ["--model", request.model] : []),
		...(request.thinkingLevel ? ["--thinking", request.thinkingLevel] : []),
	];
}

/** Runs Pi's chat screen on the session file in this terminal. Resolves when the operator leaves or goes idle. */
export async function runOperatorSession(request: OperatorSessionRequest): Promise<{ idleTimeout: boolean }> {
	const configFile = join(request.stateDir, "dropin.json"), promptFile = join(request.stateDir, "dropin-prompt.md");
	const config: DropInConfig = { workspace: request.workspace, stateDir: request.stateDir, sandbox: request.sandbox, notesFile: request.notesFile, exaApiKey: request.exaApiKey };
	writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
	chmodSync(configFile, 0o600); // an existing file keeps its old mode otherwise
	writeFileSync(promptFile, request.systemPrompt, { mode: 0o600 });

	const child = spawn(process.execPath, operatorPiArgs(request, promptFile), {
		cwd: request.workspace, stdio: "inherit", env: { ...process.env, ARKA_DROPIN: configFile },
	});
	const idleMs = request.idleMs ?? DEFAULT_IDLE_MS, started = Date.now();
	let idleTimeout = false;
	const watchdog = setInterval(() => {
		const last = Math.max(started, statSync(request.sessionFile, { throwIfNoEntry: false })?.mtimeMs ?? 0);
		if (Date.now() - last < idleMs) return;
		idleTimeout = true;
		child.kill("SIGTERM"); // Pi restores the terminal and exits on SIGTERM
	}, Math.min(30_000, idleMs / 2));
	try {
		await new Promise<void>((resolve, reject) => { child.once("error", reject); child.once("close", () => resolve()); });
	} finally {
		clearInterval(watchdog);
		writeFileSync(configFile, "{}", { mode: 0o600 }); // the keys it held are no longer needed on disk
	}
	return { idleTimeout };
}
