import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { HarnessResult } from "./harness.ts";

/** verified: --check passed. reviewed: the reviewer accepted `done`. claimed: unreviewed `done`, from Arka before reviews. */
export type RunResult = { kind: "verified" | "reviewed" | "claimed"; summary: string; generation: number; endedAt: string; notebook: string };

const recordSchema = Type.Object({
	generation: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }), startedAt: Type.String(), endedAt: Type.String({ minLength: 1 }),
	endReason: Type.Union(["done", "blocked", "timeout", "stalled", "error", "interrupted", "crashed"].map((reason) => Type.Literal(reason))),
	summary: Type.String(), notes: Type.Array(Type.String()), doneClaim: Type.Optional(Type.String()),
	check: Type.Optional(Type.Object({ passed: Type.Boolean(), output: Type.String() })),
	review: Type.Optional(Type.Object({ accepted: Type.Boolean(), feedback: Type.String(), model: Type.Optional(Type.String()) })),
	blocked: Type.Optional(Type.Object({ need: Type.String(), tried: Type.String() })),
});
const verdictLine = /^(VERIFIED \(check_passed\)|REVIEWED \(no check\) \(reviewed\)|CLAIMED DONE \(no check\) \(done\)) after [1-9]\d* generation\(s\)$/;
const generationLine = /^  gen ([1-9]\d*): (done|blocked|timeout|stalled|error|interrupted|crashed)(?:, check (passed|failed))?$/;
const plainText = (text: string) => stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");

/** Keep the outcome beside its identity even when the lineage or agent summary is long. */
export function formatRunResult(result: HarnessResult, notebook: string): string {
	const last = result.generations.at(-1);
	const kind = result.success && last
		? result.stopReason === "check_passed" && last.check?.passed && (last.review === undefined || last.review.accepted) ? "verified"
			: result.stopReason === "reviewed" && last.endReason === "done" && last.review?.accepted && !last.check ? "reviewed" : undefined
		: undefined;
	const lines: string[] = [];
	if (kind && last) lines.push(`Agent summary:\n${plainText(last.doneClaim?.trim() || last.summary).trim()}\n`);
	if (result.stopReason === "blocked" && last?.blocked) lines.push(`Needs you:\n${plainText(last.blocked.need).trim()}\n`);
	lines.push(`${kind === "verified" ? "VERIFIED" : kind === "reviewed" ? "REVIEWED (no check)" : "NOT SOLVED"} (${result.stopReason}) after ${result.generations.length} generation(s)`);
	if (kind && last) lines.push(`Completed generation: ${last.generation} (${last.endedAt})`);
	lines.push(`notebook: ${notebook}`);
	return lines.join("\n");
}

/** Match this pane's completed generation, never the latest entry in a shared notebook. */
export function readRunResult(output: string): RunResult | undefined {
	const lines = plainText(output).trimEnd().split("\n");
	// tmux writes "Pane is dead (status 0, <time>)" under a finished run's output (remain-on-exit-format).
	while (/^Pane is dead \(.*\)\s*$/.test(lines.at(-1) ?? "")) {
		lines.pop();
		while (lines.length && !lines.at(-1)!.trim()) lines.pop();
	}
	const notebook = lines.at(-1)?.match(/^notebook: (.+)$/)?.[1];
	if (!notebook || !isAbsolute(notebook)) return undefined;
	let index = lines.length - 2;
	const completed = lines[index]?.match(/^Completed generation: ([1-9]\d*) \(([^()]+)\)$/);
	const legacy = completed ? undefined : lines[index]?.match(generationLine);
	if (!completed && !legacy) return undefined;
	const generation = Number(completed?.[1] ?? legacy?.[1]);
	if (!Number.isSafeInteger(generation)) return undefined;
	if (completed) index--;
	else while (generationLine.test(lines[index] ?? "")) index--;
	const verdict = lines[index]?.match(verdictLine);
	if (!verdict) return undefined;
	const kind = verdict[1].startsWith("VERIFIED") ? "verified" : verdict[1].startsWith("REVIEWED") ? "reviewed" : "claimed";
	let record: Static<typeof recordSchema> | undefined;
	try {
		const seen = new Set<number>();
		for (const line of readFileSync(notebook, "utf8").split("\n")) {
			if (!line.trim()) continue;
			const value: unknown = JSON.parse(line);
			if (!Value.Check(recordSchema, value) || seen.has(value.generation)) return undefined;
			seen.add(value.generation);
			if (value.generation === generation) record = value;
		}
	} catch { return undefined; }
	if (!record || (completed && record.endedAt !== completed[2])) return undefined;
	if (legacy && (record.endReason !== legacy[2] || (record.check ? record.check.passed ? "passed" : "failed" : undefined) !== legacy[3])) return undefined;
	if (kind === "verified" ? (!record.check?.passed || (record.review !== undefined && !record.review.accepted)) : record.endReason !== "done" || record.check !== undefined) return undefined;
	if (kind === "reviewed" && !record.review?.accepted) return undefined;
	return { kind, summary: plainText(record.doneClaim?.trim() || record.summary).trim(), generation, endedAt: record.endedAt, notebook };
}
