/**
 * Inline Pi extension loaded into every generation's session. Adds the only two tools the
 * harness needs on top of Pi's built-ins (read/bash/edit/write):
 *   note: working notes, appended to disk as they are logged so they survive even a harness crash
 *   done: an explicit completion claim; the harness verifies it before the generation ends (harness.ts verifyDone)
 *   blocked: the agent cannot continue without the operator; ends the generation and stops the run
 *   end_handoff: an inert tool kept active during the handoff so the request's tool list is never empty
 *
 * `done`, `blocked` and `end_handoff` are `model-only`: the model calls them directly, but a codemode script cannot.
 * `note` stays `direct`, so a script may log notes too (they still reach disk at once).
 */
import { appendFileSync } from "node:fs";
import { Type } from "typebox";
import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";

/** Per-generation scratch the tools write and the harness reads after the agent stops. */
export interface GenerationState {
	notes: string[];
	doneClaim?: string;
	blocked?: Blocker;
}

/** What the agent needs from the operator before it can continue, and the evidence that it can't do without it. */
export interface Blocker {
	need: string;
	tried: string;
}

/** The lone inert tool left active during the handoff, so the tool list is never empty (see endHandoff below). */
export const HANDOFF_TOOL = "end_handoff";

export function arkaExtension(state: GenerationState, notesFile: string): ExtensionFactory {
	const note = defineTool({
		name: "note",
		label: "Note",
		description:
			"Append one short line to your working notes: a hypothesis, an attempt and its result, or a dead end. " +
			"Notes are handed to the next generation even if you are cut off mid-task.",
		parameters: Type.Object({ text: Type.String({ description: "One line." }) }),
		async execute(_toolCallId, params) {
			const text = params.text.replace(/\s+/g, " ").trim(); // one line, so the notes file stays one note per line
			state.notes.push(text);
			appendFileSync(notesFile, `${text}\n`); // on disk at once: recoverable even if the harness process dies
			return { content: [{ type: "text", text: `noted (${state.notes.length})` }], details: undefined };
		},
	});

	const done = defineTool({
		name: "done",
		label: "Done",
		description:
			"Call once the task is complete AND you have verified it. The harness then verifies it independently; if that fails, you get the findings and keep working.",
		parameters: Type.Object({ summary: Type.String({ description: "What you did and how you verified it." }) }),
		// Pi honors `terminate` only for the model's own top-level tool calls. Called from a codemode
		// script, `done` would record the claim but the run would keep going, so scripts can't reach it.
		exposure: "model-only",
		async execute(_toolCallId, params) {
			state.doneClaim = params.summary.trim();
			// terminate: skip the automatic follow-up model call, so the run ends right here.
			return { content: [{ type: "text", text: "Recorded." }], details: undefined, terminate: true };
		},
	});

	const blocked = defineTool({
		name: "blocked",
		label: "Blocked",
		description:
			"Call only when you cannot make progress without the operator: missing external resources, access you lack, " +
			"or a decision only they can make. Stops the run until they fix it. Never call it because the task is hard, slow, or uncertain.",
		parameters: Type.Object({
			need: Type.String({ description: "What the operator must do or provide, in one or two sentences." }),
			tried: Type.String({ description: "What you tried and the exact errors that show you cannot get past this yourself." }),
		}),
		exposure: "model-only",
		async execute(_toolCallId, params) {
			state.blocked = { need: params.need.trim(), tried: params.tried.trim() };
			return { content: [{ type: "text", text: "Recorded. The run stops after your handoff." }], details: undefined, terminate: true };
		},
	});

	// Handoffs run with tools "disabled", but some OpenAI-compatible servers (e.g. vLLM serving GLM)
	// reject a request whose tools array is empty: "`tools` must not be an empty array". So instead of
	// zero active tools we keep this one inert tool active. It does nothing, so there is still no way to
	// make "one more fix", but the array is non-empty and every provider accepts the request.
	const endHandoff = defineTool({
		name: HANDOFF_TOOL,
		label: "End handoff",
		description: "Do not call this. Write your handoff as plain text. This tool exists only for protocol reasons and has no effect.",
		parameters: Type.Object({}),
		exposure: "model-only",
		// Declared only during the handoff (writeHandoff activates it by name), not while the agent works.
		defaultActive: false,
		async execute() {
			return { content: [{ type: "text", text: "No effect. Write the handoff as plain text." }], details: undefined };
		},
	});

	return (pi) => {
		pi.registerTool(note);
		pi.registerTool(done);
		pi.registerTool(blocked);
		pi.registerTool(endHandoff);
	};
}
