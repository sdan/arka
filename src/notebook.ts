/**
 * The notebook is the only thing besides the workspace that crosses a generation boundary.
 * Generations start with these records in their prompt, never each other's transcripts (those stay on
 * disk for lookup), which is what lets a fresh agent drop a predecessor's wrong theory instead of
 * re-reading its whole argument for it.
 *
 * Stored as append-only JSONL. An interrupted final append is quarantined on load;
 * malformed complete records are errors, so resume never silently loses history.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Blocker } from "./extension.ts";

export type EndReason =
	| "done" // agent called the `done` tool (see `check` or `review` for whether it held up)
	| "blocked" // agent called `blocked`: it needs the operator, so the run stops
	| "timeout" // generation wall clock ran out
	| "stalled" // agent kept stopping without calling `done`
	| "error" // provider/runtime failure
	| "interrupted" // Ctrl-C
	| "crashed"; // harness process died mid-generation; rebuilt from its notes file on the next run

export interface CheckResult {
	passed: boolean;
	/** Tail of the check command's stdout+stderr. */
	output: string;
}

/** The reviewer/judge verdict on the generation's `done` claim. */
export interface Review {
	accepted: boolean;
	/** What it found missing, or the evidence it accepted. */
	feedback: string;
	/** Which judge model produced the verdict (provider/id), when known. */
	model?: string;
}

export interface GenerationRecord {
	generation: number;
	startedAt: string;
	endedAt: string;
	endReason: EndReason;
	/** Handoff doc the agent wrote at the end; falls back to its working notes if that step failed. */
	summary: string;
	/** Lines logged with the `note` tool during the generation. */
	notes: string[];
	/** What the agent claimed when it called `done`. A claim, not a verdict; `check` or `review` is the verdict. */
	doneClaim?: string;
	/** Result of the external --check command (the "grader"), if configured. */
	check?: CheckResult;
	/** Without --check: the reviewer's verdict on the last `done` claim. */
	review?: Review;
	blocked?: Blocker;
	error?: string;
	/** Legacy field from earlier notebooks that recorded separate operator drop-in sessions. */
	operator?: { dropIns: number; ms: number };
}

export function loadNotebook(path: string): GenerationRecord[] {
	if (!existsSync(path)) return [];
	const text = readFileSync(path, "utf8");
	const lines = text.split("\n");
	const records: GenerationRecord[] = [];
	for (const [index, line] of lines.entries()) {
		if (!line.trim()) continue;
		let record: unknown;
		try { record = JSON.parse(line); }
		catch (error) {
			// Only an unterminated final fragment can be an interrupted append. Interior or
			// newline-terminated corruption is not recoverable without an explicit operator decision.
			if (index !== lines.length - 1 || text.endsWith("\n")) throw new Error(`Invalid notebook JSON at line ${index + 1}: ${path}`, { cause: error });
			const quarantine = `${path}.partial-${randomUUID()}`;
			writeFileSync(quarantine, line, { mode: 0o600, flag: "wx", flush: true });
			const temporary = `${path}.repair-${randomUUID()}`;
			writeFileSync(temporary, lines.slice(0, index).join("\n") + (index ? "\n" : ""), { mode: 0o600, flag: "wx", flush: true });
			renameSync(temporary, path);
			process.emitWarning(`Recovered notebook prefix; incomplete final record saved to ${quarantine}`);
			break;
		}
		if (!isGenerationRecord(record)) throw new Error(`Invalid notebook record at line ${index + 1}: ${path}`);
		records.push(record);
	}
	return records;
}

function isGenerationRecord(value: unknown): value is GenerationRecord {
	if (!value || typeof value !== "object") return false;
	const r = value as GenerationRecord;
	return Number.isSafeInteger(r.generation) && r.generation > 0 && typeof r.startedAt === "string" && typeof r.endedAt === "string"
		&& ["done", "blocked", "timeout", "stalled", "error", "interrupted", "crashed"].includes(r.endReason)
		&& typeof r.summary === "string" && Array.isArray(r.notes) && r.notes.every((note) => typeof note === "string")
		&& (r.check === undefined || (typeof r.check?.passed === "boolean" && typeof r.check.output === "string"))
		&& (r.review === undefined || (typeof r.review?.accepted === "boolean" && typeof r.review.feedback === "string" && (r.review.model === undefined || typeof r.review.model === "string")))
		&& (r.blocked === undefined || (typeof r.blocked?.need === "string" && typeof r.blocked.tried === "string"));
}

export function appendRecord(path: string, record: GenerationRecord): void {
	mkdirSync(dirname(path), { recursive: true });
	let separator = "";
	if (existsSync(path) && !readFileSync(path, "utf8").endsWith("\n")) {
		loadNotebook(path); // recover a partial tail before extending the log
		const repaired = readFileSync(path, "utf8");
		if (repaired.length && !repaired.endsWith("\n")) separator = "\n";
	}
	appendFileSync(path, `${separator}${JSON.stringify(record)}\n`, { mode: 0o600, flush: true });
}

/** One generation as the next agent sees it. */
export function formatRecord(record: GenerationRecord): string {
	const verdict = record.check ? (record.check.passed ? "check PASSED" : "check FAILED")
		: record.review ? (record.review.accepted ? "review ACCEPTED" : "review REJECTED") : "no check";
	const parts = [`### Generation ${record.generation} (ended: ${record.endReason}, ${verdict})`, record.summary.trim()];
	if (record.doneClaim && !record.check?.passed && !record.review?.accepted) parts.push(`It claimed to be done: "${record.doneClaim}"`);
	if (record.check && !record.check.passed) parts.push(`Check output (tail):\n\`\`\`\n${record.check.output.slice(-800)}\n\`\`\``);
	if (record.review && !record.review.accepted) parts.push(`The reviewer rejected it:\n${record.review.feedback}`);
	if (record.blocked) parts.push(`It stopped as blocked. Needed from the operator: ${record.blocked.need}\nTried: ${record.blocked.tried}`);
	return parts.join("\n\n");
}

/**
 * Decides what the next generation inherits in its prompt.
 * This is the main lever against fixation. Show too little and generations repeat each
 * other's dead ends; show too much and the new agent re-anchors on the same wrong theory.
 */
export function renderNotebook(records: GenerationRecord[]): string {
	// Keep the full handoff history until a task comparison establishes a better selection policy.
	return records.map(formatRecord).join("\n\n");
}
