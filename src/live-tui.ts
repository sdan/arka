/**
 * Native Pi coding-agent TUI mounted directly onto a live Arka AgentSessionRuntime.
 *
 * Runs inside the background tmux session (or --foreground TTY): attaching opens Pi's real TUI
 * without interrupting or restarting the agent. Typing + Enter while the agent works calls Pi's
 * native `streamingBehavior: "steer"`; Esc pauses the autonomous loop until the operator sends a
 * message or runs `/continue`; `/detach` (or Ctrl-b d) leaves it running in the background;
 * `/quit`, Ctrl-D, or double Ctrl-C routes into Arka's graceful handoff-and-stop flow.
 */
import { spawnSync } from "node:child_process";
import type { Terminal } from "@earendil-works/pi-tui";
import {
	type AgentSessionRuntime,
	type ExtensionFactory,
	InteractiveMode,
	initTheme,
} from "@earendil-works/pi-coding-agent";
import type { RunControl } from "./control.ts";
import type { ToolSandbox } from "./sandbox.ts";

export interface ArkaTuiExtensionHooks {
	control: RunControl;
	sandbox: ToolSandbox;
	allowHarnessSwitch: () => boolean;
	isInHandoff: () => boolean;
	getStatusLine: () => string;
}

/**
 * Inline Pi extension loaded for live TUI runs:
 *   - keeps `!` bash commands inside the bubblewrap ToolSandbox
 *   - blocks manual /new, /resume, /fork, /clone while letting Arka swap generations cleanly
 *   - redirects text typed during handoff into RunControl for the next generation
 *   - adds /detach, /continue, and /arka commands plus footer status
 */
export function arkaTuiExtension(hooks: ArkaTuiExtensionHooks): ExtensionFactory {
	return (pi) => {
		pi.on("user_bash", () => ({
			operations: {
				exec: async (command, _cwd, { onData, signal, timeout }) =>
					hooks.sandbox.shell(command, onData, signal, timeout),
			},
		}));

		pi.on("session_before_switch", (_event, ctx) => {
			if (hooks.allowHarnessSwitch()) return;
			ctx.ui.notify("Arka manages generations automatically. Use /detach (or Ctrl-b d) to leave it running.", "warning");
			return { cancel: true };
		});

		pi.on("session_before_fork", (_event, ctx) => {
			ctx.ui.notify("This session belongs to an Arka run. Use /detach (or Ctrl-b d) to leave it running.", "warning");
			return { cancel: true };
		});

		pi.on("input", (event, ctx) => {
			if (event.source === "interactive" && hooks.isInHandoff()) {
				hooks.control.queueFromUi(event.text);
				ctx.ui.notify("Handoff in progress — your message is queued for the next generation.", "info");
				return { action: "handled" as const };
			}
			return { action: "continue" as const };
		});

		pi.registerCommand("detach", {
			description: "Detach from tmux and leave the Arka run working in the background",
			handler: async (_args, ctx) => {
				if (!process.env.TMUX) {
					ctx.ui.notify("Not running inside tmux. When launched in tmux, /detach or Ctrl-b d leaves the run in the background.", "info");
					return;
				}
				const result = spawnSync("tmux", ["detach-client"], { stdio: "ignore" });
				if (result.error || result.status !== 0) {
					ctx.ui.notify("Could not detach tmux client; press Ctrl-b then d.", "warning");
				}
			},
		});

		pi.registerCommand("continue", {
			description: "Resume the autonomous Arka loop if paused after pressing Esc",
			handler: async (_args, ctx) => {
				hooks.control.resumeAutonomous();
				ctx.ui.notify("Resuming autonomous run.", "info");
			},
		});

		pi.registerCommand("arka", {
			description: "Show Arka generation status and shortcuts",
			handler: async (_args, ctx) => {
				ctx.ui.notify(`${hooks.getStatusLine()} · Enter steers live · Esc pauses · /detach backgrounds · /quit stops gracefully`, "info");
			},
		});

		pi.on("session_start", (_event, ctx) => {
			ctx.ui.setStatus("arka", hooks.getStatusLine());
		});
	};
}

export interface LivePiTuiOptions {
	control: RunControl;
	onStop: (force: boolean) => void;
	signal?: AbortSignal;
	terminal?: Terminal;
}

/**
 * Owns an InteractiveMode mounted onto an Arka-managed AgentSessionRuntime.
 * Uses `InteractiveMode.init()` (never `.run()`) so Arka's generation loop drives prompts while the
 * operator can watch, steer mid-turn, run sandboxed `!` bash, or pause with Esc at any time.
 */
export class LivePiTui {
	readonly mode: InteractiveMode;
	private readonly runtime: AgentSessionRuntime;
	private readonly control: RunControl;
	private readonly onProcessExit: () => void;
	private stopped = false;
	private stopping = false;
	private pauseRequested = false;

	private constructor(runtime: AgentSessionRuntime, mode: InteractiveMode, control: RunControl) {
		this.runtime = runtime;
		this.mode = mode;
		this.control = control;
		this.onProcessExit = () => this.stop();
		process.once("exit", this.onProcessExit);
	}

	static async start(runtime: AgentSessionRuntime, options: LivePiTuiOptions): Promise<LivePiTui> {
		initTheme(runtime.services.settingsManager.getTheme(), false);
		const mode = new InteractiveMode(runtime, { terminal: options.terminal });
		const live = new LivePiTui(runtime, mode, options.control);

		// Intercept InteractiveMode's shutdown (/quit, Ctrl-D, double Ctrl-C, SIGTERM, SIGHUP)
		// so Arka writes its handoff and saves the notebook instead of exiting abruptly.
		(mode as unknown as { shutdown: (opts?: { fromSignal?: boolean }) => Promise<void> }).shutdown = async (opts) => {
			if (live.stopped) return;
			const alreadyStopping = live.stopping || Boolean(options.signal?.aborted);
			if (!alreadyStopping) {
				live.stopping = true;
				if (!opts?.fromSignal) {
					live.showWarning("Stopping after this generation's handoff (Ctrl-C twice again to kill).");
				}
				options.onStop(false);
				return;
			}
			live.stop();
			options.onStop(true);
		};

		// Keep startup strictly offline so ensureTool() never initiates surprise network downloads.
		const previousOffline = process.env.PI_OFFLINE;
		process.env.PI_OFFLINE = "1";
		try {
			await mode.init();
		} catch (error) {
			live.stop();
			throw error;
		} finally {
			if (previousOffline === undefined) delete process.env.PI_OFFLINE;
			else process.env.PI_OFFLINE = previousOffline;
		}

		// Record explicit Esc-during-streaming pauses so aborting mid-tool-call (where the last assistant
		// message still has stopReason "toolUse") reliably pauses the autonomous loop for operator input.
		const defaultEditor = (mode as unknown as { defaultEditor?: { onEscape?: () => void } }).defaultEditor;
		const origEscape = defaultEditor?.onEscape;
		if (defaultEditor && origEscape) {
			defaultEditor.onEscape = () => {
				if (runtime.session.isStreaming) live.pauseRequested = true;
				origEscape();
			};
		}

		void live.drainUserInputs();
		return live;
	}

	/** Returns true if the operator pressed Esc during an active turn since the last check, then resets it. */
	consumePauseRequest(): boolean {
		const requested = this.pauseRequested;
		this.pauseRequested = false;
		return requested;
	}

	showStatus(message: string): void {
		if (this.stopped) return;
		const mode = this.mode as unknown as { showStatus?: (text: string) => void };
		mode.showStatus?.(message);
	}

	showWarning(message: string): void {
		if (this.stopped) return;
		this.mode.showWarning(message);
	}

	stop(): void {
		if (this.stopped) return;
		this.stopped = true;
		process.off("exit", this.onProcessExit);
		this.mode.stop("transcript");
		// Wake drainUserInputs() so the background loop exits cleanly without holding references.
		const internal = this.mode as unknown as { onInputCallback?: (text: string) => void };
		internal.onInputCallback?.("");
	}

	/**
	 * When the session is streaming, InteractiveMode routes Enter straight to `session.prompt(text, { streamingBehavior: "steer" })`.
	 * When idle (paused after Esc, verifying, or between turns), InteractiveMode resolves `getUserInput()` instead.
	 */
	private async drainUserInputs(): Promise<void> {
		while (!this.stopped) {
			const text = (await this.mode.getUserInput()).trim();
			if (this.stopped || !text) continue;
			if (text.startsWith("/")) {
				const space = text.indexOf(" ");
				const name = space === -1 ? text.slice(1) : text.slice(1, space);
				if (this.runtime.session.extensionRunner.getCommand(name)) {
					try {
						await this.runtime.session.prompt(text);
					} catch (error) {
						this.mode.showError(error instanceof Error ? error.message : String(error));
					}
					continue;
				}
			}
			this.control.queueFromUi(text);
		}
	}
}
