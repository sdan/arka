/**
 * Messages you type into a run's tmux pane, or send with the dashboard's Steer. Delivery uses Pi's own steering:
 *
 *   agent working          session.steer(): read after its current tool calls, before its next model call
 *   between two prompts    becomes the harness's next prompt, instead of a "keep working" nudge
 *   handoff, check, setup  held, then added to the next session's first prompt
 *
 * The harness detaches the session before asking for the handoff, so a message can never leak into a notebook
 * entry. Anything still held when the run ends is reported as not delivered.
 *
 * `/in` is not a message: it asks to drop in (dropin.ts). The current step is interrupted, as Esc does in Pi.
 */
import type { AgentSession } from "@earendil-works/pi-coding-agent";

export type SteerableSession = Pick<AgentSession, "isStreaming" | "steer" | "clearQueue" | "abort">;

export class Steering {
	private held: string[] = [];
	private session?: SteerableSession;
	/** Set by `/in`; the harness clears it when it hands the session to the operator. */
	dropInRequested = false;
	private readonly log: (line: string) => void;

	constructor(log: (line: string) => void) {
		this.log = log;
	}

	/** One typed line. Blank lines are ignored. */
	send(line: string): void {
		const text = line.trim();
		if (!text) return;
		const session = this.session;
		if (text === "/in") {
			this.dropInRequested = true;
			this.log(`[arka] dropping in${session ? "" : " once the next session starts"}…`);
			if (session?.isStreaming) void session.abort();
			return;
		}
		if (text.length === 1) {
			// A stray key (q, y, a habit from other screens), not a message worth interrupting the agent with.
			this.log(`[arka] "${text}" not sent. Type a full message to steer, /in for Pi's chat screen, Ctrl-C to stop.`);
			return;
		}
		if (session?.isStreaming) {
			this.log(`[you] ${text}`);
			session.steer(text).catch((error) => this.log(`[arka] not delivered: ${error instanceof Error ? error.message : error}`));
			return;
		}
		this.held.push(text);
		this.log(`[you] ${text}${session ? "" : " (held for the next session)"}`);
	}

	attach(session: SteerableSession): void {
		this.session = session;
	}

	/** Stop steering the current session. Messages it queued but never read are held for the next session. */
	detach(): void {
		this.reclaim();
		this.session = undefined;
	}

	/** All undelivered messages as one prompt, or undefined. Call only between prompts, never while the agent works. */
	take(): string | undefined {
		this.reclaim();
		const text = this.held.join("\n\n");
		this.held = [];
		return text || undefined;
	}

	/** A steer can land just as the agent finishes; Pi then keeps it queued, so take it back rather than lose it. */
	private reclaim(): void {
		if (this.session) this.held.unshift(...this.session.clearQueue().steering);
	}
}
