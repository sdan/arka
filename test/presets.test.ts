import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { applyRunPreset, listRecentPresets, listRunPresets, presetMatchesDraft, recordRecentPreset, saveRunPreset } from "../src/presets.ts";
import { createRunDraft, type RunDraft } from "../src/tui.ts";

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "arka-presets-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return { root, env: { HOME: root }, file: join(root, ".config", "arka", "presets.json") };
}

test("time presets set session limits while preserving the workspace, task, and other configuration", (t) => {
	const { root, env } = fixture(t);
	const presets = listRunPresets(env);
	assert.deepEqual(presets.map(({ name, kind }) => ({ name, kind })), [
		{ name: "Quick", kind: "builtin" }, { name: "Standard", kind: "builtin" }, { name: "Long", kind: "builtin" },
		{ name: "Deep research", kind: "builtin" },
	]);
	const draft: RunDraft = { ...createRunDraft(join(root, "ws-alpha")), task: "Keep this task", network: "host", model: "provider/model", check: "./check.sh" };
	const expected = [
		{ minutesPerGeneration: "15", maxGenerations: "1", totalMinutes: "15" },
		{ minutesPerGeneration: "90", maxGenerations: "4", totalMinutes: "360" },
		{ minutesPerGeneration: "90", maxGenerations: "8", totalMinutes: "720" },
	];
	for (const [index, preset] of presets.slice(0, 3).entries()) {
		const configured = applyRunPreset({ draft, preset });
		assert.deepEqual(configured, { ...draft, ...expected[index] });
		assert.equal(presetMatchesDraft({ draft: { ...configured, workspace: join(root, "ws-other"), task: "A different task" }, preset }), true);
		assert.equal(presetMatchesDraft({ draft: { ...configured, maxGenerations: "99" }, preset }), false);
	}
	assert.equal(draft.maxGenerations, "4", "applying a preset must not mutate the caller's draft");
});

test("saved presets roundtrip harness settings privately in XDG config, without saving or replacing workspace or task", (t) => {
	const { root, env, file: defaultFile } = fixture(t);
	const configuredEnv = { ...env, XDG_CONFIG_HOME: join(root, "custom-config") };
	const file = join(configuredEnv.XDG_CONFIG_HOME, "arka", "presets.json");
	const draft: RunDraft = {
		...createRunDraft(join(root, "ws-alpha")), task: "This task must stay out of the preset", minutesPerGeneration: "12", maxGenerations: "3", totalMinutes: "36",
		network: "host", webSearch: true, model: "custom-model", thinking: "high", check: "python3 'check file.py'", graderDir: "/trusted/checks",
		baseUrl: "http://localhost:8001/v1", context: "65536", stateDir: "/tmp/fixture-state", skills: "/trusted/skills", codemode: true,
	};
	saveRunPreset({ name: " Fast host check ", draft, env: configuredEnv });
	const preset = listRunPresets(configuredEnv).find((entry) => entry.kind === "saved");
	assert.ok(preset);
	const { task, workspace, ...settings } = draft;
	assert.deepEqual(preset, { kind: "saved", name: "Fast host check", settings });
	const persisted = readFileSync(file, "utf8");
	assert.ok(!persisted.includes(task));
	assert.ok(!persisted.includes(workspace));
	assert.ok(!persisted.includes('"task"'));
	assert.ok(!persisted.includes('"workspace"'));
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.equal(existsSync(defaultFile), false, "XDG config must take precedence over HOME config");
	const current = { ...createRunDraft(join(root, "ws-beta")), task: "New run" };
	const restored = applyRunPreset({ draft: current, preset });
	assert.deepEqual(restored, { ...settings, workspace: current.workspace, task: "New run" });
	assert.equal(presetMatchesDraft({ draft: restored, preset }), true);
	assert.equal(presetMatchesDraft({ draft: { ...restored, network: "none" }, preset }), false);
});

test("invalid names, invalid limits, and duplicate names cannot replace existing presets", (t) => {
	const { env, file } = fixture(t);
	const draft = createRunDraft();
	for (const name of ["", "\t", "bad\nname"]) assert.throws(() => saveRunPreset({ name, draft, env }), /preset name/i);
	assert.throws(() => saveRunPreset({ name: "Bad limits", draft: { ...draft, maxGenerations: "1.5" }, env }), /max-generations/);
	assert.throws(() => saveRunPreset({ name: " qUiCk ", draft, env }), /already exists/);
	saveRunPreset({ name: "Nightly", draft, env });
	const before = readFileSync(file, "utf8");
	assert.throws(() => saveRunPreset({ name: "nightly", draft: { ...draft, network: "host" }, env }), /already exists/);
	assert.equal(readFileSync(file, "utf8"), before);
	assert.equal(listRunPresets(env).filter((entry) => entry.kind === "saved").length, 1);
});

test("malformed, invalid, or duplicate persisted presets fail without overwriting the file", (t) => {
	const { env, file } = fixture(t);
	const draft = createRunDraft();
	saveRunPreset({ name: "Fixture", draft, env });
	const { task: _task, workspace: _workspace, ...settings } = draft;
	const record = { name: "Fixture", settings };
	for (const source of [
		"{not json",
		JSON.stringify([{ ...record, settings: { ...settings, network: "lan" } }]),
		JSON.stringify([{ ...record, settings: { ...settings, task: "Must not load task text" } }]),
		JSON.stringify([{ ...record, settings: { ...settings, workspace: "/tmp/must-not-load" } }]),
		JSON.stringify([record, { ...record, name: "fixture" }]),
		JSON.stringify([{ ...record, name: "Quick" }]),
	]) {
		writeFileSync(file, source);
		assert.throws(() => listRunPresets(env), (error: unknown) => error instanceof Error && error.message.includes(file));
		assert.throws(() => saveRunPreset({ name: "Another", draft, env }));
		assert.equal(readFileSync(file, "utf8"), source, "a save must not discard an unreadable configuration file");
	}
});

test("launches are remembered newest first, once per configuration, at most eight; workspace and task stay separate", (t) => {
	const { root, env } = fixture(t);
	assert.deepEqual(listRecentPresets(env), []);
	const base = createRunDraft(join(root, "ws-alpha"));
	recordRecentPreset({ draft: { ...base, task: "first\n   task" }, env, now: new Date("2026-11-05T10:00:00Z") });
	recordRecentPreset({ draft: { ...base, workspace: join(root, "ws-beta"), network: "host", webSearch: true, task: "second" }, env, now: new Date("2026-11-05T11:00:00Z") });
	recordRecentPreset({ draft: { ...base, workspace: join(root, "ws-gamma"), task: "first again" }, env, now: new Date("2026-11-05T12:00:00Z") });
	const recents = listRecentPresets(env);
	assert.deepEqual(recents.map(({ name, task, usedAt }) => ({ name, task, usedAt })), [
		{ name: "4×90m · offline", task: "first again", usedAt: "2026-11-05T12:00:00.000Z" },
		{ name: "4×90m · host network · web search", task: "second", usedAt: "2026-11-05T11:00:00.000Z" },
	]);
	const targetWorkspace = join(root, "ws-target");
	assert.deepEqual(applyRunPreset({ draft: { ...createRunDraft(targetWorkspace), task: "keep me" }, preset: recents[1] }),
		{ ...base, workspace: targetWorkspace, network: "host", webSearch: true, task: "keep me" });
	for (let i = 1; i <= 10; i++) recordRecentPreset({ draft: { ...base, maxGenerations: String(i) }, env });
	assert.equal(listRecentPresets(env).length, 8);
	const file = join(root, ".local", "state", "arka", "recent-presets.json");
	assert.equal(statSync(file).mode & 0o777, 0o600);
	writeFileSync(file, "not json");
	assert.deepEqual(listRecentPresets(env), [], "a damaged recents file means no recents, not a broken dashboard");
});
