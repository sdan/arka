/**
 * Host-owned run control: live operator steering, pause/resume, graceful stop, and a private Unix-domain
 * control socket so the dashboard (or other local clients) can steer, inspect, or stop a running Arka session
 * without scraping tmux panes or injecting keystrokes.
 */
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

export type SteerableSession = Pick<AgentSession, "isStreaming" | "steer" | "followUp" | "clearQueue" | "abort">;

export type RunPhase = "starting" | "working" | "paused" | "verifying" | "handoff" | "done";

export interface RunControlStatus {
	generation: number;
	maxGenerations: number;
	phase: RunPhase;
	isStreaming: boolean;
	pendingMessages: number;
	workspace: string;
	stateDir: string;
	task: string;
}

export type ControlRequest =
	| { type: "steer"; message: string }
	| { type: "follow_up"; message: string }
	| { type: "stop"; force?: boolean }
	| { type: "status" };

export type ControlResponse =
	| { ok: true; delivery?: "steered" | "queued" | "held" | "ignored"; status?: RunControlStatus }
	| { ok: false; error: string };

export interface RunControlOptions {
	log?: (line: string) => void;
	onStop?: (force: boolean) => void;
	status?: Partial<RunControlStatus>;
}

const MAX_REQUEST_BYTES = 64 * 1024;

export class RunControl {
	private held: string[] = [];
	private session?: SteerableSession;
	private resumeRequested = false;
	private waiters = new Set<() => void>();
	private readonly log?: (line: string) => void;
	private readonly onStop?: (force: boolean) => void;
	private status: RunControlStatus;
	private server?: Server;
	private socketDir?: string;
	private _socketPath?: string;

	constructor(options: RunControlOptions = {}) {
		this.log = options.log;
		this.onStop = options.onStop;
		this.status = {
			generation: 0,
			maxGenerations: 0,
			phase: "starting",
			isStreaming: false,
			pendingMessages: 0,
			workspace: "",
			stateDir: "",
			task: "",
			...options.status,
		};
	}

	get socketPath(): string | undefined {
		return this._socketPath;
	}

	updateStatus(patch: Partial<RunControlStatus>): void {
		this.status = { ...this.status, ...patch };
	}

	getStatus(): RunControlStatus {
		return {
			...this.status,
			isStreaming: Boolean(this.session?.isStreaming),
			pendingMessages: this.held.length,
		};
	}

	/**
	 * Deliver a steering message from the operator (control socket or direct caller):
	 *   - agent streaming: session.steer(), read after current tool calls before next model call
	 *   - idle/between turns: held and becomes the harness's next prompt
	 *   - handoff/setup (detached): held and attached to the next generation's first prompt
	 */
	steer(raw: string): "steered" | "queued" | "held" | "ignored" {
		const text = raw.trim();
		if (!text) return "ignored";
		const session = this.session;
		if (session?.isStreaming) {
			this.log?.(`[you] ${text}`);
			session.steer(text, undefined, { source: "rpc" }).catch((error) => {
				this.log?.(`[arka] not delivered: ${error instanceof Error ? error.message : error}`);
			});
			return "steered";
		}
		this.held.push(text);
		this.log?.(`[you] ${text}${session ? "" : " (held for the next session)"}`);
		this.notifyWaiters();
		return session ? "queued" : "held";
	}

	/** Queue a follow-up message after the active turn finishes, or hold it if idle/detached. */
	followUp(raw: string): "queued" | "held" | "ignored" {
		const text = raw.trim();
		if (!text) return "ignored";
		const session = this.session;
		if (session?.isStreaming) {
			this.log?.(`[you (follow-up)] ${text}`);
			session.followUp(text, undefined, { source: "rpc" }).catch((error) => {
				this.log?.(`[arka] not delivered: ${error instanceof Error ? error.message : error}`);
			});
			return "queued";
		}
		this.held.push(text);
		this.notifyWaiters();
		return session ? "queued" : "held";
	}

	/** Capture a message typed into the live Pi TUI editor while the session was idle or writing a handoff. */
	queueFromUi(raw: string): void {
		const text = raw.trim();
		if (!text) return;
		this.held.push(text);
		this.notifyWaiters();
	}

	/** Resume the autonomous loop after an operator pause (e.g. `/continue` after pressing Esc). */
	resumeAutonomous(): void {
		this.resumeRequested = true;
		this.notifyWaiters();
	}

	/** Request a graceful stop (handoff then exit), or force an immediate stop. */
	stop(force = false): void {
		this.onStop?.(force);
		this.notifyWaiters();
	}

	attach(session: SteerableSession): void {
		this.session = session;
	}

	/** Detach before handoff or session replacement. Reclaims any queued steers/follow-ups so nothing is dropped. */
	detach(): void {
		this.reclaim();
		this.session = undefined;
	}

	/** Drain all undelivered operator messages as one prompt, or undefined. Call only between prompts. */
	take(): string | undefined {
		this.reclaim();
		const text = this.held.join("\n\n");
		this.held = [];
		return text || undefined;
	}

	/** Wait while paused (after Esc in the live Pi TUI) for operator text, `/continue`, or abort. */
	async waitForInput(signal?: AbortSignal): Promise<{ kind: "message"; text: string } | { kind: "continue" } | { kind: "aborted" }> {
		while (true) {
			if (signal?.aborted) return { kind: "aborted" };
			const pending = this.take();
			if (pending) return { kind: "message", text: pending };
			if (this.resumeRequested) {
				this.resumeRequested = false;
				return { kind: "continue" };
			}
			await new Promise<void>((resolve) => {
				const wake = () => {
					this.waiters.delete(wake);
					signal?.removeEventListener("abort", wake);
					resolve();
				};
				this.waiters.add(wake);
				signal?.addEventListener("abort", wake, { once: true });
			});
		}
	}

	/**
	 * Listen on a private Unix-domain socket inside an owner-only (0700) temp folder.
	 * Short path under tmpdir stays well below the 104/108-byte sun_path limit on macOS and Linux.
	 */
	async listen(explicitPath?: string): Promise<string> {
		if (this.server) return this._socketPath!;
		let socketPath = explicitPath;
		if (!socketPath) {
			this.socketDir = mkdtempSync(join(tmpdir(), "arka-ctl-"));
			socketPath = join(this.socketDir, "s");
		}
		const server = createServer((socket) => {
			let buffer = "";
			let handled = false;
			socket.setEncoding("utf8");
			const reply = (response: ControlResponse) => {
				if (handled) return;
				handled = true;
				socket.end(`${JSON.stringify(response)}\n`);
			};
			socket.on("data", (chunk: string) => {
				if (handled) return;
				buffer += chunk;
				if (Buffer.byteLength(buffer, "utf8") > MAX_REQUEST_BYTES) {
					reply({ ok: false, error: "Control request too large" });
					return;
				}
				const nl = buffer.indexOf("\n");
				if (nl === -1) return;
				reply(this.handleRequestLine(buffer.slice(0, nl)));
			});
			socket.on("end", () => {
				if (!handled && buffer.trim()) reply(this.handleRequestLine(buffer));
			});
			socket.on("error", () => {});
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(socketPath, () => {
				server.off("error", reject);
				resolve();
			});
		});
		try { chmodSync(socketPath, 0o600); } catch {}
		server.unref();
		this.server = server;
		this._socketPath = socketPath;
		return socketPath;
	}

	close(): void {
		const server = this.server;
		this.server = undefined;
		if (server) {
			try { server.close(); } catch {}
		}
		if (this.socketDir) {
			rmSync(this.socketDir, { recursive: true, force: true });
			this.socketDir = undefined;
		} else if (this._socketPath) {
			rmSync(this._socketPath, { force: true });
		}
		this._socketPath = undefined;
	}

	private handleRequestLine(line: string): ControlResponse {
		let parsed: unknown;
		try { parsed = JSON.parse(line); }
		catch { return { ok: false, error: "Invalid JSON control request" }; }
		if (!parsed || typeof parsed !== "object" || !("type" in parsed)) {
			return { ok: false, error: "Missing control request type" };
		}
		const request = parsed as ControlRequest;
		switch (request.type) {
			case "steer":
				if (typeof request.message !== "string") return { ok: false, error: "steer requires a message string" };
				return { ok: true, delivery: this.steer(request.message) };
			case "follow_up":
				if (typeof request.message !== "string") return { ok: false, error: "follow_up requires a message string" };
				return { ok: true, delivery: this.followUp(request.message) };
			case "stop":
				this.stop(request.force === true);
				return { ok: true };
			case "status":
				return { ok: true, status: this.getStatus() };
			default:
				return { ok: false, error: `Unknown control command: ${String((request as { type?: unknown }).type)}` };
		}
	}

	private notifyWaiters(): void {
		for (const wake of [...this.waiters]) wake();
	}

	/** A steer or follow-up can land just as a turn finishes; reclaim it from Pi's queue so it is never lost. */
	private reclaim(): void {
		if (!this.session) return;
		const queued = this.session.clearQueue();
		if (queued.steering.length || queued.followUp.length) {
			this.held.unshift(...queued.steering, ...queued.followUp);
		}
	}
}

/** Send one request to a running Arka session's Unix control socket and return its parsed response. */
export function sendControlCommand(socketPath: string, request: ControlRequest, timeoutMs = 3_000): Promise<ControlResponse> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(socketPath);
		let buffer = "";
		let settled = false;
		const finish = (err?: Error, response?: ControlResponse) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			if (err) reject(err);
			else resolve(response!);
		};
		const timer = setTimeout(() => finish(new Error("Timed out waiting for Arka run control response")), timeoutMs);
		socket.setEncoding("utf8");
		socket.once("connect", () => {
			socket.write(`${JSON.stringify(request)}\n`);
		});
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			const nl = buffer.indexOf("\n");
			if (nl === -1) return;
			try { finish(undefined, JSON.parse(buffer.slice(0, nl)) as ControlResponse); }
			catch { finish(new Error("Invalid JSON response from Arka control socket")); }
		});
		socket.once("end", () => {
			if (!settled) {
				if (buffer.trim()) {
					try { finish(undefined, JSON.parse(buffer) as ControlResponse); }
					catch { finish(new Error("Invalid JSON response from Arka control socket")); }
				} else {
					finish(new Error("Arka control socket closed without a response"));
				}
			}
		});
		socket.once("error", (error) => finish(error));
	});
}
