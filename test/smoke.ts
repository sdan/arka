/**
 * End-to-end test of the generation loop against a scripted model (pi-ai's faux provider); no network or keys.
 *
 * Scenario (fixation recovery in miniature):
 *   gen 1 notes a wrong hypothesis, then hangs in `sleep 30` until the generation timer kills it.
 *         Tools are disabled and it writes a handoff.
 *   gen 2 starts fresh, must see gen 1's handoff, the check command, and the transcripts path in its system prompt,
 *         writes solved.txt, and calls `done`.
 *   The --check grader (`test -f solved.txt`) passes, so the lineage stops.
 * Then a simulated harness crash: a gen-3 notes file with no notebook record must be recovered on the next run,
 * and a grader that lives inside the workspace must be flagged.
 * Then a codemode lineage: one script writes solved.txt and finds `done` unreachable from scripts, and the
 * model's direct `done` call still ends the generation.
 * Then --skills and --web-search: built-in PRO-LONG and the --skills folder reach the prompt (not the host's), and
 * web_search sends the key and query to Exa (stubbed fetch) and formats the result.
 * Finally a unit test of writeHandoff against a fake session that behaves like vLLM/GLM (rejects a handoff
 * sent with no active tools), proving the inert-tool fix keeps the handoff working on that provider.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { HandoffSession } from "../src/harness.ts";
import { writeHandoff } from "../src/harness.ts";
import { type HarnessConfig, runHarness } from "../src/harness.ts";

const workspace = mkdtempSync(join(tmpdir(), "arka-test-"));
process.env.PI_CODING_AGENT_DIR = join(workspace, ".pi-agent"); // keep the user's ~/.pi out of the test

let gen2SawHandoff = false;
let gen2SawBrief = false;
const script: FauxResponseFactory = (context) => {
	const transcript = JSON.stringify(context.messages);
	const generation = Number(/generation (\d+) in a lineage/.exec(transcript)?.[1]);
	const turnsSoFar = context.messages.filter((m) => m.role === "assistant").length;
	const toolCall = (name: string, args: Record<string, string>) =>
		fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

	if (JSON.stringify(context.messages.at(-1)).includes("Your time for this generation is up")) {
		return fauxAssistantMessage(`HANDOFF-${generation}: blamed package versions (guess, never verified). Untested: the endpoint itself.`);
	}
	if (generation === 1) {
		return turnsSoFar === 0 ? toolCall("note", { text: "hypothesis: package versions" }) : toolCall("bash", { command: "sleep 30" });
	}
	gen2SawHandoff ||= transcript.includes("HANDOFF-1");
	gen2SawBrief ||= transcript.includes("`test -f solved.txt`") && transcript.includes("/harness-history");
	return turnsSoFar === 0
		? toolCall("write", { path: "solved.txt", content: "ok\n" })
		: toolCall("done", { summary: "wrote solved.txt" });
};

const faux = createFauxCore({ provider: "faux", models: [{ id: "scripted" }] });
faux.setResponses(Array(50).fill(script));
const modelRuntime = await ModelRuntime.create({ authPath: join(workspace, ".pi-agent", "auth.json"), modelsPath: null });
modelRuntime.registerProvider("faux", {
	api: faux.api,
	baseUrl: "http://faux.invalid", // required for custom models, never contacted: streamSimple handles every call
	apiKey: "unused",
	streamSimple: faux.streamSimple,
	models: [
		{
			id: "scripted",
			name: "scripted",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
		},
	],
});

const stateDir = mkdtempSync(join(tmpdir(), "arka-test-state-"));
const config: HarnessConfig = {
	task: "Make the grader pass.",
	workspace,
	stateDir,
	modelRuntime,
	model: modelRuntime.getModel("faux", "scripted"),
	generationMs: 6_000,
	totalMs: 60_000,
	maxGenerations: 3,
	handoffMs: 5_000,
	checkCommand: "test -f solved.txt",
	log: (line) => console.log(line),
};

const startedAt = Date.now();
const result = await runHarness(config);
const elapsedMs = Date.now() - startedAt;

const [gen1, gen2] = result.generations;
assert.equal(result.success, true);
assert.equal(result.stopReason, "check_passed");
assert.equal(result.generations.length, 2);
assert.equal(gen1.endReason, "timeout");
assert.deepEqual(gen1.notes, ["hypothesis: package versions"]);
assert.match(gen1.summary, /^HANDOFF-1/);
assert.equal(gen1.check?.passed, false);
assert.equal(gen2.endReason, "done");
assert.equal(gen2.check?.passed, true);
assert.ok(gen2SawHandoff, "gen 2's prompt must contain gen 1's handoff");
assert.ok(gen2SawBrief, "gen 2's prompt must name the check command and the transcripts folder");
assert.ok(elapsedMs < 25_000, `the generation timer must kill the hung tool call (took ${elapsedMs} ms)`);
assert.equal(readFileSync(join(stateDir, "notebook.jsonl"), "utf8").trim().split("\n").length, 2);
assert.equal(readFileSync(join(stateDir, "notes", "gen-1.txt"), "utf8"), "hypothesis: package versions\n");

// Simulated crash: gen 3 logged a note, then the harness died before writing its notebook record.
writeFileSync(join(stateDir, "notes", "gen-3.txt"), "tried the endpoint\n");
writeFileSync(join(workspace, "grade.sh"), "exit 0\n");
const logs: string[] = [];
// maxGenerations 0: run only the startup steps (recovery and the grader warning), then stop.
const resumed = await runHarness({ ...config, maxGenerations: 0, checkCommand: "sh grade.sh", log: (line) => logs.push(line) });
const gen3 = resumed.generations[2];
assert.equal(resumed.generations.length, 3);
assert.equal(gen3.endReason, "crashed");
assert.deepEqual(gen3.notes, ["tried the endpoint"]);
assert.match(gen3.summary, /tried the endpoint/);
assert.ok(logs.some((line) => line.includes("WARNING") && line.includes("grade.sh")), "a grader inside the workspace must be flagged");

// --- codemode: activated in SDK sessions, and `done` stays a direct call ---
// Turn 0 runs one script that writes solved.txt and then tries `done` from inside the script. Turn 1 calls
// `done` directly. The script must run, must not reach `done`, and the direct call must still end the generation.
const SCRIPT = [
	'await tools.write({ path: "solved.txt", content: "ok\\n" });',
	'try { await tools.done({ summary: "from a script" }); text("done-callable"); } catch { text("done-blocked"); }',
].join("\n");
let codemodeResult = "";
const codemodeScript: FauxResponseFactory = (context) => {
	const toolCall = (name: string, args: Record<string, string>) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
	if (JSON.stringify(context.messages.at(-1)).includes("Your time for this generation is up")) return fauxAssistantMessage("HANDOFF-codemode");
	const turnsSoFar = context.messages.filter((m) => m.role === "assistant").length;
	if (turnsSoFar === 0) return toolCall("codemode", { code: SCRIPT });
	codemodeResult ||= JSON.stringify(context.messages.at(-1));
	return toolCall("done", { summary: "script wrote solved.txt" });
};
faux.setResponses(Array(10).fill(codemodeScript));
const codemodeWorkspace = mkdtempSync(join(tmpdir(), "arka-codemode-"));
const codemodeRun = await runHarness({
	...config,
	workspace: codemodeWorkspace,
	stateDir: mkdtempSync(join(tmpdir(), "arka-codemode-state-")),
	generationMs: 30_000, // room for the QuickJS worker's first start
	maxGenerations: 1,
	codemode: true,
});
assert.match(codemodeResult, /Script completed/, `the codemode tool must be active and run the script: ${codemodeResult}`);
assert.match(codemodeResult, /done-blocked/, "a codemode script must not be able to call `done`");
assert.equal(codemodeRun.generations[0].endReason, "done", "a direct `done` call must still end the generation");
assert.equal(codemodeRun.success, true, "the script's write must reach the workspace, so the check passes");

// --- --skills and --web-search ---
const writeSkill = (root: string, name: string) => {
	mkdirSync(join(root, name), { recursive: true });
	writeFileSync(join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: Fixture ${name} for the smoke test.\n---\n\nDo nothing.\n`);
};
const skillsDir = mkdtempSync(join(tmpdir(), "arka-skills-"));
writeSkill(skillsDir, "fixture-skill");
writeSkill(join(workspace, ".pi-agent", "skills"), "host-skill"); // user-level skill: default discovery would load it

const realFetch = globalThis.fetch;
let exaRequest: { key: string | null; query?: string } | undefined;
globalThis.fetch = async (input, init) => {
	if (!String(input instanceof Request ? input.url : input).startsWith("https://api.exa.ai/")) return realFetch(input, init);
	exaRequest = { key: new Headers(init?.headers).get("x-api-key"), query: JSON.parse(String(init?.body)).query };
	return Response.json({
		requestId: "r1",
		costDollars: { total: 0.005 },
		results: [{ title: "Exa fixture", url: "https://example.com/a", publishedDate: "2026-10-01T00:00:00.000Z", highlights: ["fixture highlight"] }],
	});
};

let skillsPrompt = "";
let searchResult = "";
const toolsScript: FauxResponseFactory = (context) => {
	const toolCall = (name: string, args: Record<string, string>) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
	if (JSON.stringify(context.messages.at(-1)).includes("Your time for this generation is up")) return fauxAssistantMessage("HANDOFF-tools");
	// No --check here, so `done` goes to the reviewer: a separate session that starts with the review prompt.
	if (JSON.stringify(context.messages.find((m) => m.role === "user")).includes("You are reviewing another agent's work")) {
		return fauxAssistantMessage(fauxToolCall("verdict", { accept: true, feedback: "The search result is in the transcript." }), { stopReason: "toolUse" });
	}
	if (context.messages.filter((m) => m.role === "assistant").length === 0) {
		skillsPrompt = JSON.stringify(context.messages);
		return toolCall("web_search", { query: "fixture query" });
	}
	searchResult ||= JSON.stringify(context.messages.at(-1));
	return toolCall("done", { summary: "searched" });
};
faux.setResponses(Array(10).fill(toolsScript));
const toolsWorkspace = mkdtempSync(join(tmpdir(), "arka-tools-"));
const toolsLogs: string[] = [];
const toolsRun = await runHarness({
	...config,
	workspace: toolsWorkspace,
	stateDir: mkdtempSync(join(tmpdir(), "arka-tools-state-")),
	maxGenerations: 1,
	checkCommand: undefined,
	exaApiKey: "test-key",
	skillsDir,
	log: (line) => toolsLogs.push(line),
});
globalThis.fetch = realFetch;
assert.ok(skillsPrompt.includes("fixture-skill"), "a skill from --skills must be listed in the system prompt");
assert.ok(!skillsPrompt.includes("host-skill"), "the host's own skills must not load");
// Built-in PRO-LONG is always listed too, so match the --skills entry anywhere in the skills line.
assert.ok(toolsLogs.some((line) => /skills: .*\bfixture-skill\b/.test(line)), "loaded skills must be logged");
assert.deepEqual(exaRequest, { key: "test-key", query: "fixture query" }, "web_search must send the key and the query to Exa");
assert.match(searchResult, /1\. Exa fixture\\n {3}https:\/\/example\.com\/a \(2026-10-01\)\\n {3}> fixture highlight/);
assert.equal(toolsRun.stopReason, "reviewed");

// --- writeHandoff: the inert-tool fix for vLLM/GLM ---
// A fake session standing in for an OpenAI-compatible server that rejects a prompt sent with no active
// tools (the real error: "`tools` must not be an empty array"). The fix sets one inert tool before the
// handoff prompt, so this prompt succeeds and the handoff text comes through instead of being lost.
function fakeVllmSession(): HandoffSession {
	let active: string[] = ["note", "done", "end_handoff", "bash"];
	const messages: HandoffSession["messages"] = [];
	return {
		setActiveToolsByName(names: string[]) {
			active = names;
		},
		getActiveToolNames() {
			return active;
		},
		async prompt() {
			if (active.length === 0) throw new Error("400: `tools` must not be an empty array");
			messages.push({ role: "assistant", content: [{ type: "text", text: "HANDOFF: done, verified" }] } as (typeof messages)[number]);
		},
		async abort() {},
		messages,
	};
}

const handoffText = await writeHandoff(fakeVllmSession(), 1_000);
assert.equal(handoffText, "HANDOFF: done, verified", "handoff must survive a provider that rejects empty tool lists");

// And the guard itself: if the fix regresses to an empty active set, writeHandoff must fail loudly.
const noToolSession: HandoffSession = { ...fakeVllmSession(), setActiveToolsByName() {} /* ignore, so the set stays empty */ };
noToolSession.setActiveToolsByName([]); // force empty regardless
await assert.rejects(() => writeHandoff({ ...noToolSession, getActiveToolNames: () => [] }, 1_000), /at least one tool active/);

console.log(
	`\nok: 2 generations, handoff inherited, notes on disk, crash recovered, grader flagged, codemode active with done blocked from scripts, explicit skills load, web_search reaches Exa, handoff survives empty-tools provider (${(elapsedMs / 1000).toFixed(1)}s)  workspace=${workspace}`,
);
