/**
 * Loaded by stock `pi` (-e) while the operator is dropped into a run: see dropin.ts. It gives that Pi the run's own
 * boundary, using only documented extension hooks:
 *   - the seven file/shell tools are replaced by the sandboxed ones (same names, as tool-override.ts does);
 *   - `!` commands run in the same sandbox (`user_bash`), so the operator sees what the agent sees;
 *   - `note` still appends to this generation's notes file;
 *   - /new, /resume, /fork and /clone are refused: the run owns this session file and reopens it afterwards;
 *   - /out hands control back (so does Ctrl-D).
 * `done` and `blocked` are absent on purpose: the harness verifies those, and it is paused while the operator is in.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { Type } from "typebox";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type SandboxOptions, ToolSandbox } from "./sandbox.ts";
import { webSearchExtension } from "./web-search.ts";

/** Written by the harness (mode 600, in the run's state folder) and named by ARKA_DROPIN. It can hold agent keys. */
export interface DropInConfig {
	workspace: string;
	stateDir: string;
	sandbox: SandboxOptions;
	notesFile: string;
	/** Set when the run has web search: the operator's Pi gets the same host-side `web_search` tool. */
	exaApiKey?: string;
}

export default function dropInExtension(pi: ExtensionAPI) {
	const path = process.env.ARKA_DROPIN;
	if (!path) throw new Error("ARKA_DROPIN is not set; this extension is started by `arka`, not by hand");
	const config = JSON.parse(readFileSync(path, "utf8")) as DropInConfig;
	const sandbox = new ToolSandbox(config.workspace, config.stateDir, config.sandbox);
	const ready = sandbox.initialize(); // tools await it; a failed start refuses every tool, there is no host fallback
	ready.catch(() => {});

	sandbox.extension()(pi);
	if (config.exaApiKey) webSearchExtension(config.exaApiKey)(pi);
	pi.registerTool(defineTool({
		name: "note",
		label: "Note",
		description: "Append one short line to your working notes: a hypothesis, an attempt and its result, or a dead end.",
		parameters: Type.Object({ text: Type.String({ description: "One line." }) }),
		async execute(_toolCallId, params) {
			appendFileSync(config.notesFile, `${params.text.replace(/\s+/g, " ").trim()}\n`);
			return { content: [{ type: "text", text: "noted" }], details: undefined };
		},
	}));

	pi.on("user_bash", () => ({
		operations: {
			exec: async (command, _cwd, { onData, signal, timeout }) => {
				await ready;
				return sandbox.shell(command, onData, signal, timeout);
			},
		},
	}));

	const refuse = (_event: unknown, ctx: { ui: { notify(message: string, level: "info" | "warning" | "error"): void } }) => {
		ctx.ui.notify("This session belongs to an Arka run. /out (or Ctrl-D) hands it back.", "warning");
		return { cancel: true };
	};
	pi.on("session_before_switch", refuse);
	pi.on("session_before_fork", refuse);

	pi.registerCommand("out", {
		description: "Hand this session back to the Arka run",
		handler: async (_args, ctx) => ctx.shutdown(),
	});
	pi.on("session_start", (_event, ctx) => {
		ctx.ui.notify("You are in an Arka run. The agent's tools and your ! commands stay in its sandbox. /out or Ctrl-D hands control back.", "info");
	});
	pi.on("session_shutdown", () => sandbox.dispose());
}
