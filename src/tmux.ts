/** Detached terminal for one Arka run. The Pi sessions stay inside that run. */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { sendControlCommand, type ControlRequest, type ControlResponse } from "./control.ts";
import type { StopReason } from "./harness.ts";

export interface LaunchPayload {
	cwd: string;
	/** Absolute Node entry point followed by its arguments. */
	argv: string[];
	env: NodeJS.ProcessEnv;
}

/** What a run writes on its own pane (see labelArkaPane). */
export interface RunLabels {
	workspace?: string;
	/** Private Unix-domain control socket path for live steer/stop/status IPC. */
	controlSocket?: string;
	task?: string;
	/** Session limit for this invocation. */
	maxGenerations?: number;
	/** Sessions started so far in this invocation. */
	generation?: number;
	/** How the run ended; absent while running or after a crash. */
	outcome?: StopReason;
}
const STOP_REASONS = new Set<string>(["check_passed", "reviewed", "blocked", "time", "max_generations", "interrupted"] satisfies StopReason[]);

/** Run labels plus tmux's own timestamps (milliseconds). All optional: runs from older Arka versions have no labels. */
export type RunInfo = RunLabels & { startedAt?: number; endedAt?: number };

export type ArkaRun = (
	| { name: string; pane: string; kind: "running" }
	| { name: string; pane: string; kind: "exited"; exitCode: number | null }
) & RunInfo;

const ARKA_SESSION = /^arka-[a-zA-Z0-9_-]+-[a-f0-9]{8}$/;
const LABEL_OPTIONS = {
	workspace: "@arka-workspace", controlSocket: "@arka-control", maxGenerations: "@arka-generations", generation: "@arka-generation", outcome: "@arka-outcome", task: "@arka-task",
} as const;
// The task is free text, so it comes last: a stray tab can only spill into its own field.
const RUN_FORMAT = ["session_name", "pane_id", "pane_dead", "pane_dead_status", "session_created", "pane_dead_time",
	LABEL_OPTIONS.workspace, LABEL_OPTIONS.controlSocket, LABEL_OPTIONS.maxGenerations, LABEL_OPTIONS.generation, LABEL_OPTIONS.outcome, LABEL_OPTIONS.task,
].map((field) => `#{${field}}`).join("\t");

/** Parse tmux's untyped tab-separated output at the process boundary. */
function parseArkaRun(line: string): ArkaRun | undefined {
	const [name, pane, dead, status, created, deadTime, workspace, controlSocket, maxGenerations, generation, outcome, ...task] = line.split("\t");
	if (!ARKA_SESSION.test(name ?? "") || !/^%\d+$/.test(pane ?? "")) return undefined;
	const count = (value?: string) => /^[1-9]\d{0,5}$/.test(value ?? "") ? Number(value) : undefined;
	const epochMs = (value?: string) => /^\d{1,12}$/.test(value ?? "") ? Number(value) * 1000 : undefined;
	// Only set fields that exist, so a run without labels is exactly { name, pane, kind, ... }.
	const info: RunInfo = {};
	const startedAt = epochMs(created), endedAt = dead === "1" ? epochMs(deadTime) : undefined;
	if (startedAt) info.startedAt = startedAt;
	if (endedAt) info.endedAt = endedAt;
	if (workspace) info.workspace = workspace;
	if (controlSocket && isAbsolute(controlSocket) && !/\s/.test(controlSocket)) info.controlSocket = controlSocket;
	if (count(maxGenerations)) info.maxGenerations = count(maxGenerations);
	if (count(generation)) info.generation = count(generation);
	if (STOP_REASONS.has(outcome ?? "")) info.outcome = outcome as StopReason;
	if (task.join(" ").trim()) info.task = task.join(" ").trim();
	if (dead === "0") return { name, pane, kind: "running", ...info };
	if (dead === "1") {
		const code = Number(status);
		return { name, pane, kind: "exited", exitCode: /^\d+$/.test(status ?? "") && Number.isSafeInteger(code) ? code : null, ...info };
	}
	return undefined;
}

/**
 * A run writes what it is and how far it got onto its own tmux pane, so the dashboard's run list can show it without
 * parsing logs. Pane options outlive the process (panes stay after exit). Cosmetic: outside tmux, or if tmux fails,
 * nothing happens and the run continues.
 */
export function labelArkaPane(labels: RunLabels, pane = process.env.TMUX_PANE, command: (args: string[]) => string = tmux): void {
	if (!pane || !/^%\d+$/.test(pane)) return;
	for (const [key, option] of Object.entries(LABEL_OPTIONS)) {
		const value = labels[key as keyof RunLabels];
		if (value === undefined) continue;
		try { command(["set-option", "-p", "-t", pane, option, String(value).replace(/\s+/g, " ").trim().slice(0, 200)]); }
		catch { return; }
	}
}

/** Read only Arka sessions; a missing tmux server simply means there are no runs. */
export function listArkaRuns(command: (args: string[]) => string = tmux): ArkaRun[] {
	let output: string;
	try { output = command(["list-panes", "-a", "-F", RUN_FORMAT]); }
	catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (/no server running|error connecting to .*No such file or directory/i.test(message)) return [];
		throw error;
	}
	return output.split("\n").flatMap((line) => {
		const run = parseArkaRun(line);
		return run ? [run] : [];
	});
}

function assertArkaRun(run: ArkaRun): void {
	if (!ARKA_SESSION.test(run.name) || !/^%\d+$/.test(run.pane)) throw new Error("Select an Arka run from the run list.");
}

function terminalTmux(args: string[]): void {
	const result = spawnSync("tmux", args, { stdio: "inherit" });
	if (result.error) throw new Error(`Cannot attach to tmux: ${result.error.message}`);
	if (result.status !== 0) throw new Error(`tmux attach failed (exit ${result.status})`);
}

/** The caller stops its TUI first; nested tmux uses the existing client. */
export function attachArkaRun(run: ArkaRun, command: (args: string[]) => void = terminalTmux): void {
	assertArkaRun(run);
	command([process.env.TMUX ? "switch-client" : "attach-session", "-t", `=${run.name}`]);
}

type ControlSender = (socketPath: string, request: ControlRequest) => Promise<ControlResponse>;

/** Recheck the selected pane before requesting one graceful stop (via control socket, or C-c for legacy runs). Never kill a session. */
export async function stopArkaRun(
	run: ArkaRun,
	command: (args: string[]) => string = tmux,
	send: ControlSender = sendControlCommand,
): Promise<void> {
	assertArkaRun(run);
	const current = listArkaRuns(command).find((candidate) => candidate.name === run.name && candidate.pane === run.pane);
	if (!current) throw new Error("That run is no longer available. Refresh the run list.");
	if (current.kind !== "running") return;
	if (current.controlSocket) {
		const response = await send(current.controlSocket, { type: "stop" });
		if (!response.ok) throw new Error(response.error);
		return;
	}
	command(["send-keys", "-t", current.pane, "C-c"]);
}

/**
 * Send one steering message to a running Arka session. Uses the run's private Unix control socket so steering
 * reaches `session.steer()` directly without injecting keystrokes into Pi's TUI. Falls back to `tmux send-keys`
 * only for legacy runs started before control sockets existed.
 */
export async function steerArkaRun(
	run: ArkaRun,
	message: string,
	command: (args: string[]) => string = tmux,
	send: ControlSender = sendControlCommand,
): Promise<void> {
	assertArkaRun(run);
	const cleaned = message.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, " ").trim();
	if (!cleaned) return;
	const current = listArkaRuns(command).find((candidate) => candidate.name === run.name && candidate.pane === run.pane);
	if (current?.kind !== "running") throw new Error("That run has finished; there is no agent to steer.");
	if (current.controlSocket) {
		const response = await send(current.controlSocket, { type: "steer", message: cleaned });
		if (!response.ok) throw new Error(response.error);
		return;
	}
	const text = cleaned.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 1000);
	if (!text) return;
	command(["send-keys", "-t", current.pane, "-l", "--", text]);
	command(["send-keys", "-t", current.pane, "Enter"]);
}

/** A bounded plain-text preview for the dashboard; terminal control codes are not replayed. */
export function captureArkaRun(run: ArkaRun, command: (args: string[]) => string = tmux): string {
	assertArkaRun(run);
	if (!listArkaRuns(command).some((candidate) => candidate.name === run.name && candidate.pane === run.pane)) {
		throw new Error("That run is no longer available. Refresh the run list.");
	}
	const text = command(["capture-pane", "-p", "-J", "-S", "-60", "-t", run.pane]);
	return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

/** Turn the already selected flags and task into a noninteractive child invocation. */
export function foregroundArgs(flags: Record<string, string | boolean | undefined>, task: string): string[] {
	const args = ["--foreground"];
	for (const [key, value] of Object.entries(flags)) {
		if (["foreground", "help", "task", "task-file", "config", "api-key", "judge-api-key", "judge-prompt-file"].includes(key) || value === undefined || value === false) continue;
		args.push(value === true ? `--${key}` : `--${key}=${value}`);
	}
	// Explicit input avoids treating a task such as "ui" or "--help" as a CLI command.
	return [...args, `--task=${task}`];
}

function tmux(args: string[]): string {
	const result = spawnSync("tmux", args, { encoding: "utf8" });
	if (result.error) throw new Error(`Cannot start tmux: ${result.error.message}. Install tmux or use --foreground.`);
	if (result.status !== 0) throw new Error(`tmux failed: ${result.stderr.trim() || `exit ${result.status}`}`);
	return result.stdout.trim();
}

/** The command callback lets tests exercise launch failure/cleanup without a tmux server. */
export function launchInTmux(
	options: { label: string; cwd: string; argv: string[]; env?: NodeJS.ProcessEnv },
	command: (args: string[]) => string = tmux,
): string {
	const label = options.label.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 32) || "run";
	const name = `arka-${label}-${randomUUID().slice(0, 8)}`;
	const temporary = mkdtempSync(join(tmpdir(), "arka-launch-"));
	const payloadFile = join(temporary, "launch.json");
	let created = false;
	try {
		// A private, one-use file keeps tasks and API keys out of tmux command strings.
		writeFileSync(payloadFile, JSON.stringify({ cwd: options.cwd, argv: options.argv, env: options.env ?? process.env } satisfies LaunchPayload), { mode: 0o600 });
		// Configure retention before the real command can finish, even on an immediate error.
		const pane = command(["new-session", "-d", "-P", "-F", "#{pane_id}", "-s", name, "-n", "run", "-c", options.cwd, "/bin/sleep", "86400"]);
		created = true;
		if (!/^%\d+$/.test(pane)) throw new Error("tmux did not return the new pane ID");
		command(["set-option", "-p", "-t", pane, "remain-on-exit", "on"]);
		command(["respawn-pane", "-k", "-t", pane, "-c", options.cwd, process.execPath, fileURLToPath(new URL("./tmux-run.ts", import.meta.url)), payloadFile]);
		return name;
	} catch (error) {
		if (created) { try { command(["kill-session", "-t", `=${name}`]); } catch {} }
		rmSync(temporary, { recursive: true, force: true });
		throw error;
	}
}

