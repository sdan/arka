/**
 * PRO-LONG's recorder and Pi adapter, adapted for Arka's host-owned state.
 * Upstream: alexisfox7/PRO-LONG@9d2f2d46fea8759ed494ce5b0166c7004a2e97c4
 * Sources: templates/runtime.mjs, templates/clients/pi.ts. MIT: skills/history/LICENSE.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";

export const PROLONG_HISTORY_PATH = "/arka/history";
/** The retrieval instructions (PRO-LONG's skill, named `history` in Arka). */
export const HISTORY_SKILL_DIR = fileURLToPath(new URL("../skills/history/", import.meta.url));
export const prolongLogPath = (stateDir: string) => join(stateDir, "history", "log.jsonl");

type HistoryEvent = Record<string, any>;

function eventType(event: HistoryEvent): string {
	const name = String(event.hook_event_name ?? event.type ?? "event");
	const lower = name.toLowerCase();
	if (lower.includes("session") && (lower.includes("start") || lower.includes("created"))) return "session_start";
	if (lower.includes("session") && (lower.includes("end") || lower.includes("shutdown") || lower.includes("idle"))) return "session_end";
	if (lower.includes("prompt") || (lower.includes("message") && event.message?.role === "user")) return "user_prompt";
	if (lower.includes("tool") && (lower.includes("result") || lower.includes("after") || lower.includes("end") || lower.includes("post"))) return "tool_result";
	if (lower.includes("tool")) return "tool_call";
	if (lower.includes("stop") || (lower.includes("message") && event.message?.role === "assistant")) return "assistant_message";
	return name;
}

function json(value: unknown): string | undefined {
	const seen = new WeakSet();
	return JSON.stringify(value, (_key, candidate) => {
		if (typeof candidate === "bigint") return candidate.toString();
		if (typeof candidate === "object" && candidate !== null) {
			if (seen.has(candidate)) return "[circular]";
			seen.add(candidate);
		}
		return candidate;
	});
}

/** Loaded explicitly by Arka; project extensions and hooks remain disabled. */
export function prolongExtension(stateDir: string, log: (line: string) => void): ExtensionFactory {
	const logPath = prolongLogPath(stateDir);
	mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
	appendFileSync(logPath, "", { mode: 0o600 });
	return (pi) => {
		const historyReads = new Set<string>();
		const omitted = "History lookup output omitted; the original records are already in this log.";
		const record = (event: HistoryEvent, ctx: ExtensionContext) => {
			try {
				const entry = {
					timestamp: new Date().toISOString(), client: "pi", sessionId: ctx.sessionManager.getSessionId(),
					type: eventType(event), content: { ...event, cwd: ctx.cwd },
				};
				appendFileSync(logPath, `${json(entry)}\n`, { encoding: "utf8", mode: 0o600 });
			} catch (error) {
				log(`[arka] PRO-LONG could not record an event: ${error instanceof Error ? error.message : String(error)}`);
			}
		};
		pi.on("session_start", (event, ctx) => { record(event, ctx); });
		pi.on("message_end", (event, ctx) => {
			// tool_execution_end already records the result, including nested tool calls.
			if (event.message.role !== "toolResult") record(event, ctx);
		});
		pi.on("tool_execution_start", (event, ctx) => {
			const input = json(event.args) ?? "";
			if (input.includes(PROLONG_HISTORY_PATH) || input.includes("/harness-history") || input.includes(logPath) || (event.parentToolCallId && historyReads.has(event.parentToolCallId))) {
				historyReads.add(event.toolCallId);
			}
			record(event, ctx);
		});
		pi.on("tool_execution_end", (event, ctx) => {
			const historyRead = historyReads.delete(event.toolCallId);
			record(historyRead && !event.isError ? { ...event, result: omitted } : event, ctx);
		});
		pi.on("session_shutdown", (event, ctx) => { record(event, ctx); });
	};
}
