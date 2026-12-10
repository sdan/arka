/** Interactive notebook front end. The hardened, sandboxed entry point is src/cli.ts. */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { HANDOFF_TOOL } from "./extension.ts";
import { appendRecord, type GenerationRecord, loadNotebook, renderNotebook } from "./notebook.ts";
import { generationBrief, HANDOFF_PROMPT } from "./prompts.ts";
import { lockState, prepareStateDirectory } from "./state.ts";
import { webSearchExtension } from "./web-search.ts";

export default function arka(pi: ExtensionAPI) {
	let workspace = "", stateDir = "", notebookPath = "";
	let notes: string[] = [];
	let doneClaim: string | undefined;
	let startedAt = new Date().toISOString();
	let handoffPending = false, handoffStarted = false, recording = false;
	let handoffText = "";
	let workingTools: string[] = [];

	const initialize = (ctx: ExtensionContext) => {
		if (workspace === ctx.cwd) return;
		const prepared = prepareStateDirectory(ctx.cwd);
		workspace = ctx.cwd;
		stateDir = prepared;
		notebookPath = join(stateDir, "notebook.jsonl");
	};
	const withState = <T>(ctx: ExtensionContext, action: () => T): T => {
		initialize(ctx);
		const unlock = lockState(stateDir);
		try { return action(); } finally { unlock(); }
	};
	const resetScratch = () => {
		notes = []; doneClaim = undefined; handoffPending = false; handoffStarted = false; handoffText = "";
		startedAt = new Date().toISOString();
	};
	pi.on("session_start", () => { resetScratch(); });

	pi.registerTool({
		name: "note", label: "Note",
		description: "Append one short working note: a hypothesis, attempt, result, or dead end. Notes survive a session interruption.",
		parameters: Type.Object({ text: Type.String({ description: "One line." }) }),
		async execute(_id, params, _signal, _update, ctx) {
			const text = params.text.replace(/\s+/g, " ").trim();
			withState(ctx, () => {
				const gen = loadNotebook(notebookPath).length + 1;
				const file = join(stateDir, "notes", `gen-${gen}.txt`);
				mkdirSync(join(stateDir, "notes"), { recursive: true, mode: 0o700 });
				writeFileSync(file, "", { flag: "a", mode: 0o600 });
				appendFileSync(file, `${text}\n`);
				notes.push(text);
			});
			return { content: [{ type: "text", text: `noted (${notes.length})` }], details: undefined };
		},
	});
	pi.registerTool({
		name: "done", label: "Done", exposure: "model-only",
		description: "Record a completion claim. The operator closes this generation with /arka-handoff and /arka-record.",
		parameters: Type.Object({ summary: Type.String() }),
		async execute(_id, params) {
			doneClaim = params.summary.trim();
			return { content: [{ type: "text", text: "Claim recorded. Run /arka-handoff to finish this generation." }], details: undefined };
		},
	});
	pi.registerTool({
		name: HANDOFF_TOOL, label: "End handoff", defaultActive: false, exposure: "model-only",
		description: "Inert handoff tool. Write your summary as plain text.", parameters: Type.Object({}),
		async execute() { return { content: [{ type: "text", text: "No effect." }], details: undefined }; },
	});
	if (process.env.EXA_API_KEY) webSearchExtension(process.env.EXA_API_KEY)(pi);

	pi.on("message_end", (event) => {
		if (event.message.role === "user") {
			if (handoffPending && messageText(event.message) === HANDOFF_PROMPT) handoffStarted = true;
			else if (handoffStarted) {
				// Subsequent work makes an earlier handoff stale; it cannot be recorded as current.
				handoffPending = false; handoffStarted = false; handoffText = "";
				if (workingTools.length) pi.setActiveTools(workingTools);
			}
		} else if (event.message.role === "assistant" && handoffPending && handoffStarted) {
			handoffText = event.message.stopReason === "error" || event.message.stopReason === "aborted" ? "" : messageText(event.message);
		}
	});
	pi.on("before_agent_start", (event, ctx) => {
		const lineage = withState(ctx, () => loadNotebook(notebookPath));
		const brief = generationBrief({ generation: lineage.length + 1, notebook: renderNotebook(lineage), interactive: true, transcriptsPath: join(stateDir, "sessions") });
		return { systemPrompt: `${event.systemPrompt}\n\n${brief}` };
	});

	pi.registerCommand("arka-handoff", {
		description: "Request a handoff summary, then use /arka-record to save it and start a new session",
		handler: async (_args, ctx) => {
			if (!ctx.isIdle()) { ctx.ui.notify("Wait for the current reply before requesting a handoff.", "warning"); return; }
			initialize(ctx);
			if (!handoffPending) workingTools = pi.getActiveTools();
			handoffPending = true; handoffStarted = false; handoffText = "";
			pi.setActiveTools([HANDOFF_TOOL]);
			pi.sendUserMessage(HANDOFF_PROMPT);
			ctx.ui.notify("Handoff requested. After the summary finishes, run /arka-record.", "info");
		},
	});
	pi.registerCommand("arka-record", {
		description: "Save the requested handoff and create a genuinely fresh Pi session",
		handler: async (_args, ctx) => {
			if (recording) return;
			recording = true;
			let unlock: (() => void) | undefined;
			let committed = false;
			try {
				await ctx.waitForIdle();
				if (!handoffPending || !handoffStarted || !handoffText.trim()) {
					ctx.ui.notify("No completed handoff to record. Run /arka-handoff and wait for its summary.", "warning"); return;
				}
				initialize(ctx);
				unlock = lockState(stateDir);
				const generation = loadNotebook(notebookPath).length + 1;
				const record: GenerationRecord = {
					generation, startedAt, endedAt: new Date().toISOString(), endReason: doneClaim ? "done" : "stalled",
					summary: handoffText.trim(), notes: [...notes], doneClaim,
				};
				// Pi calls setup only after cancellation checks and creating the replacement session.
				const result = await ctx.newSession({ setup: async () => { appendRecord(notebookPath, record); committed = true; } });
				if (result.cancelled) {
					pi.setActiveTools(workingTools);
					ctx.ui.notify("Session reset cancelled; nothing was recorded. Retry /arka-record or continue working.", "warning"); return;
				}
				resetScratch();
				ctx.ui.notify(`Generation ${generation} recorded. Generation ${generation + 1} has a new session; only workspace and notebook carry forward.`, "info");
			} catch (error) {
				if (committed) resetScratch();
				ctx.ui.notify(`${committed ? "Record saved, but session transition did not finish" : "Generation was not recorded"}: ${error instanceof Error ? error.message : error}`, "error");
			} finally { unlock?.(); recording = false; }
		},
	});
	pi.registerCommand("arka-notebook", {
		description: "Show the notebook inherited by the next generation",
		handler: async (_args, ctx) => { ctx.ui.notify(withState(ctx, () => renderNotebook(loadNotebook(notebookPath))) || "(empty notebook)", "info"); },
	});
	pi.registerCommand("arka-status", {
		description: "Show generation and state location",
		handler: async (_args, ctx) => {
			const generation = withState(ctx, () => loadNotebook(notebookPath).length + 1);
			ctx.ui.notify(`Generation ${generation}; ${notes.length} notes; state=${stateDir}. Standalone Pi tools use the host; the Arka CLI provides isolation.`, "info");
		},
	});
}

function messageText(message: { content?: unknown }): string {
	if (typeof message.content === "string") return message.content.trim();
	if (!Array.isArray(message.content)) return "";
	return message.content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join("").trim();
}
