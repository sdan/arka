import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { HarnessResult } from "../src/harness.ts";
import type { GenerationRecord } from "../src/notebook.ts";
import { formatRunResult, readRunResult, type RunResult } from "../src/run-result.ts";

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "arka-result-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return { root, notebook: join(root, "notebook.jsonl") };
}
const generation = (number: number, changes: Partial<GenerationRecord> = {}): GenerationRecord => ({
	generation: number, startedAt: "2026-11-05T01:00:00.000Z", endedAt: "2026-11-05T01:01:00.000Z",
	endReason: "done", summary: "Handoff for the next session.", notes: [], ...changes,
});
const writeNotebook = (notebook: string, records: GenerationRecord[]) => writeFileSync(notebook, records.map((record) => JSON.stringify(record)).join("\n") + "\n");

test("new completion footers distinguish verified results from reviewed claims and preserve the full plain-text summary", (t) => {
	const { notebook } = fixture(t);
	const cases: { kind: RunResult["kind"]; stopReason: HarnessResult["stopReason"]; record: GenerationRecord; summary: string }[] = [
		{ kind: "reviewed", stopReason: "reviewed", record: generation(1, { doneClaim: "\x1b[32mFinished\x1b[0m\nEvidence saved.\x07", review: { accepted: true, feedback: "Report has every section." } }), summary: "Finished\nEvidence saved." },
		{ kind: "verified", stopReason: "check_passed", record: generation(1, { endReason: "timeout", check: { passed: true, output: "OK" } }), summary: "Handoff for the next session." },
	];
	for (const { kind, stopReason, record, summary } of cases) {
		writeNotebook(notebook, [record]);
		const output = formatRunResult({ success: true, stopReason, generations: [record] }, notebook);
		assert.ok(output.includes(`Agent summary:\n${summary}`));
		assert.doesNotMatch(output, /\x1b|\x07/);
		assert.deepEqual(readRunResult(output), { kind, summary, generation: 1, endedAt: record.endedAt, notebook });
		assert.equal(output.split("\n").at(-2), `Completed generation: 1 (${record.endedAt})`);
	}
});

test("legacy successful footers read their exact generation after a newer run appends to the same notebook", (t) => {
	const { notebook } = fixture(t);
	const first = generation(1, { doneClaim: "Original experiment finished." });
	writeNotebook(notebook, [first, generation(2, { doneClaim: "Different experiment." })]);
	const output = `CLAIMED DONE (no check) (done) after 1 generation(s)\n  gen 1: done\nnotebook: ${notebook}\n`;
	assert.deepEqual(readRunResult(output), { kind: "claimed", summary: "Original experiment finished.", generation: 1, endedAt: first.endedAt, notebook });
	const checked = generation(1, { check: { passed: true, output: "OK" } });
	writeNotebook(notebook, [checked, generation(2)]);
	const verified = `VERIFIED (check_passed) after 1 generation(s)\n  gen 1: done, check passed\nnotebook: ${notebook}`;
	assert.equal(readRunResult(verified)?.kind, "verified");
	assert.equal(readRunResult(`  gen 1: done\nnotebook: ${notebook}`), undefined, "a missing verdict must not be inferred from the notebook");
});

test("new and legacy footers tolerate trailing blank terminal rows containing spaces and tabs", (t) => {
	const { notebook } = fixture(t);
	const record = generation(1, { doneClaim: "Finished the experiment.", review: { accepted: true, feedback: "Report has every section." } });
	writeNotebook(notebook, [record]);
	const outputs = [
		["reviewed", formatRunResult({ success: true, stopReason: "reviewed", generations: [record] }, notebook)],
		["claimed", `CLAIMED DONE (no check) (done) after 1 generation(s)\n  gen 1: done\nnotebook: ${notebook}`],
	] as const;
	for (const [kind, output] of outputs) {
		for (const tail of ["\n  \t\n   ", "\nPane is dead (status 0, Thu Nov  5 14:47:52 2026)\n", "\n\nPane is dead (status 0, Thu Nov  5 14:47:52 2026)"]) {
			assert.deepEqual(readRunResult(`${output}${tail}`), {
				kind, summary: "Finished the experiment.", generation: 1, endedAt: record.endedAt, notebook,
			}, `tail ${JSON.stringify(tail)}`);
		}
	}
});

test("a new footer rejects a reused generation number with a different completion timestamp", (t) => {
	const { notebook } = fixture(t);
	const original = generation(1, { review: { accepted: true, feedback: "Report has every section." } });
	const output = formatRunResult({ success: true, stopReason: "reviewed", generations: [original] }, notebook);
	writeNotebook(notebook, [generation(1, { endedAt: "2026-11-05T02:01:00.000Z", doneClaim: "Replacement history." })]);
	assert.equal(readRunResult(output), undefined);
});

test("missing, malformed, or ambiguous notebooks never supply a summary or get repaired by the reader", (t) => {
	const { root, notebook } = fixture(t);
	const record = generation(1, { review: { accepted: true, feedback: "Report has every section." } });
	const output = formatRunResult({ success: true, stopReason: "reviewed", generations: [record] }, notebook);
	assert.equal(readRunResult(output), undefined);
	for (const source of [
		"{broken",
		`${JSON.stringify(record)}\n{"generation":2`,
		`${JSON.stringify(record)}\n${JSON.stringify(record)}\n`,
		JSON.stringify({ ...record, doneClaim: 123 }),
		JSON.stringify({ ...record, check: { passed: "yes", output: "OK" } }),
		JSON.stringify(generation(2)),
	]) {
		writeFileSync(notebook, source);
		assert.equal(readRunResult(output), undefined);
		assert.equal(readFileSync(notebook, "utf8"), source);
		assert.deepEqual(readdirSync(root), ["notebook.jsonl"], "viewing a run must not quarantine or rewrite notebook records");
	}
	assert.equal(readRunResult(output.replace(notebook, "relative-notebook.jsonl")), undefined);
});

test("failed checks and interrupted runs cannot inherit a completion claim from older history", (t) => {
	const { notebook } = fixture(t);
	const historical = generation(1, { doneClaim: "An older run finished." });
	writeNotebook(notebook, [historical]);
	const interrupted = formatRunResult({ success: false, stopReason: "interrupted", generations: [historical] }, notebook);
	assert.doesNotMatch(interrupted, /Agent summary|Completed generation/);
	assert.equal(readRunResult(interrupted), undefined);
	assert.equal(readRunResult(`NOT SOLVED (interrupted) after 1 generation(s)\n  gen 1: done\nnotebook: ${notebook}`), undefined);
	const failed = generation(1, { doneClaim: "The agent says it worked.", check: { passed: false, output: "Not solved" } });
	writeNotebook(notebook, [failed]);
	assert.equal(readRunResult(`CLAIMED DONE (no check) (done) after 1 generation(s)\n  gen 1: done, check failed\nnotebook: ${notebook}`), undefined);
	assert.equal(readRunResult(`VERIFIED (check_passed) after 1 generation(s)\n  gen 1: done, check passed\nnotebook: ${notebook}`), undefined);
	const unsuccessful = formatRunResult({ success: false, stopReason: "max_generations", generations: [failed] }, notebook);
	assert.equal(readRunResult(unsuccessful), undefined);
	// A REVIEWED footer must match a notebook record whose review actually accepted it.
	const rejected = generation(1, { doneClaim: "Report written.", review: { accepted: false, feedback: "Section 3 is missing." } });
	writeNotebook(notebook, [rejected]);
	assert.equal(readRunResult(`REVIEWED (no check) (reviewed) after 1 generation(s)\nCompleted generation: 1 (${rejected.endedAt})\nnotebook: ${notebook}`), undefined);
});

test("a blocked run says what it needs from the operator and is never read as a completion", (t) => {
	const { notebook } = fixture(t);
	const blocked = generation(1, { endReason: "blocked", blocked: { need: "Grant read access to the private registry.\x1b[31m", tried: "curl returned HTTP 401." } });
	writeNotebook(notebook, [blocked]);
	const output = formatRunResult({ success: false, stopReason: "blocked", generations: [blocked] }, notebook);
	assert.match(output, /^Needs you:\nGrant read access to the private registry\.\n\nNOT SOLVED \(blocked\) after 1 generation\(s\)\n/);
	assert.doesNotMatch(output, /\x1b|Agent summary|Completed generation/);
	assert.equal(readRunResult(output), undefined);
});

test("the final footer still identifies a full summary when long history and summary text exceed the preview", (t) => {
	const { notebook } = fixture(t);
	const summary = Array.from({ length: 150 }, (_, index) => `Evidence item ${index + 1}`).join("\n");
	const records = Array.from({ length: 100 }, (_, index) => generation(index + 1, { endReason: "timeout" }));
	const completed = generation(101, { doneClaim: summary, review: { accepted: true, feedback: "Report has every section." } });
	records.push(completed);
	writeNotebook(notebook, records);
	const output = `${records.map((record) => `  gen ${record.generation}: ${record.endReason}`).join("\n")}\n${formatRunResult({ success: true, stopReason: "reviewed", generations: records }, notebook)}`;
	const capturedTail = output.split("\n").slice(-60).join("\n");
	assert.ok(!capturedTail.includes("Evidence item 1\n"));
	assert.deepEqual(readRunResult(capturedTail), { kind: "reviewed", summary, generation: 101, endedAt: completed.endedAt, notebook });
});
