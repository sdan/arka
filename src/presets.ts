import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { resolveRunLimits } from "./limits.ts";
import type { RunDraft } from "./tui.ts";

/** Every run setting except workspace and task, which stay separate from presets. */
const settingsSchema = Type.Object({
	minutesPerGeneration: Type.String(), maxGenerations: Type.String(), totalMinutes: Type.String(),
	network: Type.Union([Type.Literal("none"), Type.Literal("host")]), webSearch: Type.Boolean(),
	model: Type.String(), thinking: Type.String(), check: Type.String(), graderDir: Type.String(),
	baseUrl: Type.String(), context: Type.String(), stateDir: Type.String(), skills: Type.String(), codemode: Type.Boolean(),
	judgeModel: Type.Optional(Type.String()),
	vision: Type.Optional(Type.Boolean()),
	sandbox: Type.Optional(Type.Union([Type.Literal("bwrap"), Type.Literal("none")])),
}, { additionalProperties: false });
const savedPresetSchema = Type.Object({
	name: Type.String({ minLength: 1, maxLength: 60, pattern: "^[^\\u0000-\\u001f\\u007f]+$" }),
	settings: settingsSchema,
}, { additionalProperties: false });
/** Recent launches: settings plus when, and the start of the task only as a reminder of what the run was for. */
const recentPresetsSchema = Type.Array(Type.Object({ usedAt: Type.String(), task: Type.String(), settings: settingsSchema }, { additionalProperties: false }));
const RECENT_LIMIT = 8;
const savedPresetsSchema = Type.Array(savedPresetSchema);

export type RunPreset =
	| { kind: "builtin"; name: string; settings: Pick<RunDraft, "minutesPerGeneration" | "maxGenerations" | "totalMinutes"> & Partial<Pick<RunDraft, "thinking" | "network" | "webSearch" | "codemode">> }
	| ({ kind: "saved" } & Static<typeof savedPresetSchema>)
	| { kind: "recent"; name: string; usedAt: string; task: string; settings: Static<typeof settingsSchema> };

const builtins: RunPreset[] = [
	{ kind: "builtin", name: "Quick", settings: { minutesPerGeneration: "15", maxGenerations: "1", totalMinutes: "15" } },
	{ kind: "builtin", name: "Standard", settings: { minutesPerGeneration: "90", maxGenerations: "4", totalMinutes: "360" } },
	{ kind: "builtin", name: "Long", settings: { minutesPerGeneration: "90", maxGenerations: "8", totalMinutes: "720" } },
	{ kind: "builtin", name: "Deep research", settings: {
		minutesPerGeneration: "360", maxGenerations: "3", totalMinutes: "1080",
		thinking: "max", network: "host", webSearch: true, codemode: true,
	} },
];

function presetsFile(env: NodeJS.ProcessEnv): string {
	return join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "arka", "presets.json");
}

export function listRunPresets(env: NodeJS.ProcessEnv = process.env): RunPreset[] {
	const file = presetsFile(env);
	let source: string;
	try { source = readFileSync(file, "utf8"); }
	catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return structuredClone(builtins);
		throw error;
	}
	let saved: unknown;
	try { saved = JSON.parse(source); }
	catch { throw new Error(`Invalid presets file: ${file}. Fix its JSON before loading or saving presets.`); }
	if (!Value.Check(savedPresetsSchema, saved)) throw new Error(`Invalid preset settings in ${file}.`);
	const names = new Set(builtins.map((preset) => preset.name.toLowerCase()));
	for (const preset of saved) {
		const name = preset.name.trim().toLowerCase();
		if (!name || names.has(name)) throw new Error(`Duplicate or empty preset name in ${file}.`);
		names.add(name);
		resolveRunLimits(undefined, preset.settings);
	}
	return [...structuredClone(builtins), ...saved.map((preset): RunPreset => ({ kind: "saved", ...preset }))];
}

export function saveRunPreset({ name, draft, env = process.env }: { name: string; draft: RunDraft; env?: NodeJS.ProcessEnv }): void {
	const { task: _task, workspace: _workspace, ...settings } = draft;
	const preset = { name: name.trim(), settings };
	if (!Value.Check(savedPresetSchema, preset)) throw new Error("Use a preset name of 1–60 characters and valid settings.");
	resolveRunLimits(undefined, settings);
	const existing = listRunPresets(env);
	if (existing.some((entry) => entry.name.toLowerCase() === preset.name.toLowerCase())) {
		throw new Error(`Preset “${preset.name}” already exists. Choose another name.`);
	}
	const saved = existing.filter((entry) => entry.kind === "saved").map(({ name, settings }) => ({ name, settings }));
	const file = presetsFile(env);
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const temporary = `${file}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, `${JSON.stringify([...saved, preset], null, 2)}\n`, { flag: "wx", mode: 0o600 });
		renameSync(temporary, file);
	} finally { rmSync(temporary, { force: true }); }
}

export function applyRunPreset({ draft, preset }: { draft: RunDraft; preset: RunPreset }): RunDraft {
	return { ...draft, ...preset.settings, workspace: draft.workspace, task: draft.task };
}

export function presetMatchesDraft({ draft, preset }: { draft: RunDraft; preset: RunPreset }): boolean {
	const fields = new Map(Object.entries(draft));
	return Object.entries(preset.settings).every(([key, value]) => fields.get(key) === value);
}

function recentPresetsFile(env: NodeJS.ProcessEnv): string {
	return join(env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state"), "arka", "recent-presets.json");
}

/** A readable name from the settings themselves, e.g. "3×360m · offline · web search". */
function recentName(settings: Static<typeof settingsSchema>): string {
	return [`${settings.maxGenerations}×${settings.minutesPerGeneration}m`, settings.network === "host" ? "host network" : "offline",
		settings.webSearch && "web search", settings.codemode && "codemode", settings.model && settings.model.split("/").pop(), settings.check && "checker",
	].filter(Boolean).join(" · ");
}

/** Same settings regardless of key order. */
const settingsKey = (settings: object) => JSON.stringify(Object.entries(settings).sort(([a], [b]) => a.localeCompare(b)));

/** Configurations launched from the dashboard, newest first. A convenience: a missing or damaged file means none. */
export function listRecentPresets(env: NodeJS.ProcessEnv = process.env): Extract<RunPreset, { kind: "recent" }>[] {
	let entries: unknown;
	try { entries = JSON.parse(readFileSync(recentPresetsFile(env), "utf8")); } catch { return []; }
	if (!Value.Check(recentPresetsSchema, entries)) return [];
	return entries.map((entry) => ({ kind: "recent", name: recentName(entry.settings), ...entry }));
}

/** Remember a launched configuration. Launching the same settings again moves them to the top instead of adding a copy. */
export function recordRecentPreset({ draft, env = process.env, now = new Date() }: { draft: RunDraft; env?: NodeJS.ProcessEnv; now?: Date }): void {
	const { task, workspace: _workspace, ...settings } = draft;
	if (!Value.Check(settingsSchema, settings)) return;
	const entry = { usedAt: now.toISOString(), task: task.replace(/\s+/g, " ").trim().slice(0, 120), settings };
	const older = listRecentPresets(env).filter((preset) => settingsKey(preset.settings) !== settingsKey(settings))
		.map(({ usedAt, task, settings }) => ({ usedAt, task, settings }));
	const file = recentPresetsFile(env);
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const temporary = `${file}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, `${JSON.stringify([entry, ...older].slice(0, RECENT_LIMIT), null, 2)}\n`, { flag: "wx", mode: 0o600 });
		renameSync(temporary, file);
	} finally { rmSync(temporary, { force: true }); }
}
