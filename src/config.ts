/**
 * YAML configuration loader for single Arka runs (`arka --config run.yaml`) and
 * multi-trial experiment suites (`arka suite experiment.yaml`).
 *
 * All relative paths inside a YAML file resolve against that YAML file's directory so configs are
 * portable regardless of the caller's current working directory.
 */
import { readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { parse as parseYaml } from "yaml";
import { DEFAULT_LIMITS, resolveRunLimits } from "./limits.ts";
import { validateWorkspace } from "./preflight.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

const thinkingSchema = Type.Union(THINKING_LEVELS.map((level) => Type.Literal(level)));
const networkSchema = Type.Union([Type.Literal("none"), Type.Literal("host")]);
const sandboxSchema = Type.Union([Type.Literal("bwrap"), Type.Literal("none")]);
const positiveNumber = Type.Number({ exclusiveMinimum: 0 });
const positiveInt = Type.Integer({ minimum: 1 });
const nonEmptyString = Type.String({ minLength: 1 });

const runFieldsProps = {
	workspace: Type.Optional(nonEmptyString),
	scratch: Type.Optional(Type.Boolean()),
	task: Type.Optional(Type.String()),
	task_file: Type.Optional(nonEmptyString),
	state_dir: Type.Optional(nonEmptyString),
	sandbox: Type.Optional(sandboxSchema),
	sandbox_network: Type.Optional(networkSchema),
	grader_dir: Type.Optional(nonEmptyString),
	model: Type.Optional(nonEmptyString),
	base_url: Type.Optional(nonEmptyString),
	api_key: Type.Optional(Type.String()),
	api_key_env: Type.Optional(nonEmptyString),
	context: Type.Optional(positiveInt),
	vision: Type.Optional(Type.Boolean()),
	thinking: Type.Optional(thinkingSchema),
	check: Type.Optional(Type.String()),
	judge_model: Type.Optional(nonEmptyString),
	judge_base_url: Type.Optional(nonEmptyString),
	judge_api_key: Type.Optional(Type.String()),
	judge_api_key_env: Type.Optional(nonEmptyString),
	judge_context: Type.Optional(positiveInt),
	judge_vision: Type.Optional(Type.Boolean()),
	judge_thinking: Type.Optional(thinkingSchema),
	judge_prompt: Type.Optional(Type.String()),
	judge_prompt_file: Type.Optional(nonEmptyString),
	codemode: Type.Optional(Type.Boolean()),
	web_search: Type.Optional(Type.Boolean()),
	skills: Type.Optional(nonEmptyString),
	gen_minutes: Type.Optional(positiveNumber),
	total_minutes: Type.Optional(positiveNumber),
	max_generations: Type.Optional(positiveInt),
};

const runConfigSchema = Type.Object({
	...runFieldsProps,
	foreground: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

const runFieldsSchema = Type.Object(runFieldsProps, { additionalProperties: false });

const namedEntrySchema = Type.Object({
	name: nonEmptyString,
	copy_workspace: Type.Optional(Type.Boolean()),
	repeat: Type.Optional(positiveInt),
	...runFieldsProps,
}, { additionalProperties: false });

const matrixAxisSchema = Type.Object({
	name: nonEmptyString,
	copy_workspace: Type.Optional(Type.Boolean()),
	...runFieldsProps,
}, { additionalProperties: false });

const suiteConfigSchema = Type.Object({
	name: Type.Optional(nonEmptyString),
	concurrency: Type.Optional(positiveInt),
	output: Type.Optional(nonEmptyString),
	copy_workspace: Type.Optional(Type.Boolean()),
	mode: Type.Optional(Type.Union([Type.Literal("tmux"), Type.Literal("headless")])),
	repeat: Type.Optional(positiveInt),
	defaults: Type.Optional(runFieldsSchema),
	runs: Type.Optional(Type.Array(namedEntrySchema)),
	matrix: Type.Optional(Type.Object({
		tasks: Type.Array(matrixAxisSchema, { minItems: 1 }),
		variants: Type.Array(matrixAxisSchema, { minItems: 1 }),
	}, { additionalProperties: false })),
}, { additionalProperties: false });

export type RawRunConfig = Static<typeof runConfigSchema>;
export type RawSuiteConfig = Static<typeof suiteConfigSchema>;

/** Normalized single-run configuration, with paths resolved and env keys looked up. */
export interface ResolvedRunConfig {
	workspace?: string;
	scratch?: boolean;
	task?: string;
	taskFile?: string;
	stateDir?: string;
	sandbox?: "bwrap" | "none";
	sandboxNetwork?: "none" | "host";
	graderDir?: string;
	model?: string;
	baseUrl?: string;
	apiKey?: string;
	context?: number;
	vision?: boolean;
	thinking?: ThinkingLevel;
	check?: string;
	judgeModel?: string;
	judgeBaseUrl?: string;
	judgeApiKey?: string;
	judgeContext?: number;
	judgeVision?: boolean;
	judgeThinking?: ThinkingLevel;
	judgePrompt?: string;
	codemode?: boolean;
	webSearch?: boolean;
	skills?: string;
	genMinutes?: number;
	totalMinutes?: number;
	maxGenerations?: number;
	foreground?: boolean;
}

export interface SuiteTrialSpec {
	id: string;
	name: string;
	repeatIndex?: number;
	taskName?: string;
	variantName?: string;
	workspace: string;
	copyWorkspace: boolean;
	/** Explicit state_dir from YAML, if any; otherwise suite assigns `<output>/trials/<id>/state`. */
	stateDir?: string;
	task: string;
	sandbox: "bwrap" | "none";
	sandboxNetwork: "none" | "host";
	graderDir?: string;
	model?: string;
	baseUrl?: string;
	apiKey?: string;
	context: number;
	vision: boolean;
	thinking?: ThinkingLevel;
	check?: string;
	judgeModel?: string;
	judgeBaseUrl?: string;
	judgeApiKey?: string;
	judgeContext: number;
	judgeVision: boolean;
	judgeThinking?: ThinkingLevel;
	judgePrompt?: string;
	codemode: boolean;
	webSearch: boolean;
	skills?: string;
	genMinutes: number;
	totalMinutes: number;
	maxGenerations: number;
}

export interface ResolvedSuiteConfig {
	name: string;
	configPath: string;
	outputDir: string;
	concurrency: number;
	mode: "tmux" | "headless";
	copyWorkspace: boolean;
	trials: SuiteTrialSpec[];
}

export interface SuiteLoadOverrides {
	concurrency?: number;
	outputDir?: string;
	mode?: "tmux" | "headless";
	sandbox?: "bwrap" | "none";
	filter?: RegExp;
	now?: Date;
}

function parseYamlDocument(filePath: string): unknown {
	const raw = readFileSync(filePath, "utf8");
	try {
		return parseYaml(raw);
	} catch (error) {
		throw new Error(`Invalid YAML in ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function formatSchemaErrors(schema: TSchema, value: unknown, filePath: string): string {
	const errors = [...Value.Errors(schema, value)].slice(0, 5);
	const detail = errors.map((e) => `${e.instancePath || "/"}: ${e.message}`).join("; ");
	return `Invalid config in ${filePath}: ${detail}`;
}

function resolveOptionalPath(baseDir: string, p?: string): string | undefined {
	return p ? resolve(baseDir, p) : undefined;
}

function resolveApiKey(
	literal: string | undefined,
	envName: string | undefined,
	env: NodeJS.ProcessEnv,
	fieldName: string,
): string | undefined {
	if (literal !== undefined && envName !== undefined) {
		throw new Error(`Set only one of ${fieldName} or ${fieldName}_env, not both.`);
	}
	if (envName) {
		const value = env[envName]?.trim();
		if (!value) throw new Error(`${fieldName}_env references unset or empty environment variable: ${envName}`);
		return value;
	}
	return literal;
}

function normalizeRunFields(
	raw: Static<typeof runFieldsSchema> & { foreground?: boolean },
	baseDir: string,
	env: NodeJS.ProcessEnv,
): ResolvedRunConfig {
	if (raw.task !== undefined && raw.task_file !== undefined) {
		throw new Error("Set only one of task or task_file, not both.");
	}
	if (raw.judge_prompt !== undefined && raw.judge_prompt_file !== undefined) {
		throw new Error("Set only one of judge_prompt or judge_prompt_file, not both.");
	}
	const taskFile = resolveOptionalPath(baseDir, raw.task_file);
	const task = raw.task ?? (taskFile ? readFileSync(taskFile, "utf8") : undefined);
	const judgePromptFile = resolveOptionalPath(baseDir, raw.judge_prompt_file);
	const judgePrompt = raw.judge_prompt ?? (judgePromptFile ? readFileSync(judgePromptFile, "utf8") : undefined);

	return {
		workspace: resolveOptionalPath(baseDir, raw.workspace),
		scratch: raw.scratch,
		task,
		taskFile,
		stateDir: resolveOptionalPath(baseDir, raw.state_dir),
		sandbox: raw.sandbox,
		sandboxNetwork: raw.sandbox_network,
		graderDir: resolveOptionalPath(baseDir, raw.grader_dir),
		model: raw.model,
		baseUrl: raw.base_url,
		apiKey: resolveApiKey(raw.api_key, raw.api_key_env, env, "api_key"),
		context: raw.context,
		vision: raw.vision,
		thinking: raw.thinking,
		check: raw.check,
		judgeModel: raw.judge_model,
		judgeBaseUrl: raw.judge_base_url,
		judgeApiKey: resolveApiKey(raw.judge_api_key, raw.judge_api_key_env, env, "judge_api_key"),
		judgeContext: raw.judge_context,
		judgeVision: raw.judge_vision,
		judgeThinking: raw.judge_thinking,
		judgePrompt,
		codemode: raw.codemode,
		webSearch: raw.web_search,
		skills: resolveOptionalPath(baseDir, raw.skills),
		genMinutes: raw.gen_minutes,
		totalMinutes: raw.total_minutes,
		maxGenerations: raw.max_generations,
		foreground: raw.foreground,
	};
}

/** Load and validate a single-run YAML config (`arka --config run.yaml`). */
export function loadRunConfig(filePath: string, env: NodeJS.ProcessEnv = process.env): ResolvedRunConfig {
	const absPath = resolve(filePath);
	const doc = parseYamlDocument(absPath);
	if (!Value.Check(runConfigSchema, doc)) {
		throw new Error(formatSchemaErrors(runConfigSchema, doc, absPath));
	}
	return normalizeRunFields(doc, dirname(absPath), env);
}

/** Merge run-field layers where later layers override earlier ones (ignoring undefined fields). */
function mergeRawFields(...layers: Array<Partial<Static<typeof runFieldsSchema>> | undefined>): Static<typeof runFieldsSchema> {
	const merged: Record<string, unknown> = {};
	for (const layer of layers) {
		if (!layer) continue;
		for (const [key, value] of Object.entries(layer)) {
			if (value === undefined) continue;
			// Override exclusive pairs cleanly when a narrower layer specifies the other member.
			if (key === "task") delete merged.task_file;
			if (key === "task_file") delete merged.task;
			if (key === "judge_prompt") delete merged.judge_prompt_file;
			if (key === "judge_prompt_file") delete merged.judge_prompt;
			if (key === "api_key") delete merged.api_key_env;
			if (key === "api_key_env") delete merged.api_key;
			if (key === "judge_api_key") delete merged.judge_api_key_env;
			if (key === "judge_api_key_env") delete merged.judge_api_key;
			merged[key] = value;
		}
	}
	return merged as Static<typeof runFieldsSchema>;
}

function sanitizeId(raw: string): string {
	const clean = raw.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
	return clean || "trial";
}

function timestampSlug(now: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function validateModelSpec(prefix: string, model?: string, baseUrl?: string): void {
	if (baseUrl && !model) throw new Error(`${prefix}base_url requires ${prefix}model`);
	if (!baseUrl && model && !model.includes("/")) {
		throw new Error(`${prefix}model must be provider/id when ${prefix}base_url is not set (got "${model}")`);
	}
}

function stripEntryMeta<T extends Record<string, unknown>>(entry: T): Partial<Static<typeof runFieldsSchema>> {
	const { name: _name, copy_workspace: _cw, repeat: _rep, ...fields } = entry;
	return fields as Partial<Static<typeof runFieldsSchema>>;
}

/** Load, validate, and expand a suite YAML config (`arka suite experiment.yaml`). */
export function loadSuiteConfig(
	filePath: string,
	overrides: SuiteLoadOverrides = {},
	env: NodeJS.ProcessEnv = process.env,
): ResolvedSuiteConfig {
	const absPath = resolve(filePath);
	const baseDir = dirname(absPath);
	const doc = parseYamlDocument(absPath);
	if (!Value.Check(suiteConfigSchema, doc)) {
		throw new Error(formatSchemaErrors(suiteConfigSchema, doc, absPath));
	}
	const hasRuns = Boolean(doc.runs?.length);
	const hasMatrix = Boolean(doc.matrix);
	if (!hasRuns && !hasMatrix) {
		throw new Error(`Suite ${absPath} must define at least one entry in \`runs\` or a \`matrix\`.`);
	}

	const name = doc.name?.trim() || basename(absPath, extname(absPath));
	const concurrency = overrides.concurrency ?? doc.concurrency ?? 1;
	if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
		throw new Error("Suite concurrency must be a positive integer.");
	}
	const mode = overrides.mode ?? doc.mode ?? "tmux";
	const defaultCopyWorkspace = doc.copy_workspace ?? true;
	const defaultRepeat = doc.repeat ?? 1;
	const outputDir = overrides.outputDir
		? resolve(overrides.outputDir)
		: doc.output
			? resolve(baseDir, doc.output)
			: resolve(baseDir, "arka-suites", `${sanitizeId(name)}-${timestampSlug(overrides.now ?? new Date())}`);

	interface Candidate {
		baseName: string;
		taskName?: string;
		variantName?: string;
		copyWorkspace: boolean;
		repeat: number;
		raw: Static<typeof runFieldsSchema>;
	}
	const candidates: Candidate[] = [];

	for (const run of doc.runs ?? []) {
		candidates.push({
			baseName: run.name,
			copyWorkspace: run.copy_workspace ?? defaultCopyWorkspace,
			repeat: run.repeat ?? defaultRepeat,
			raw: mergeRawFields(doc.defaults, stripEntryMeta(run)),
		});
	}

	if (doc.matrix) {
		for (const taskEntry of doc.matrix.tasks) {
			for (const variantEntry of doc.matrix.variants) {
				candidates.push({
					baseName: `${taskEntry.name}__${variantEntry.name}`,
					taskName: taskEntry.name,
					variantName: variantEntry.name,
					copyWorkspace: variantEntry.copy_workspace ?? taskEntry.copy_workspace ?? defaultCopyWorkspace,
					repeat: defaultRepeat,
					raw: mergeRawFields(doc.defaults, stripEntryMeta(taskEntry), stripEntryMeta(variantEntry)),
				});
			}
		}
	}

	const trials: SuiteTrialSpec[] = [];
	const seenIds = new Set<string>();
	const sharedWorkspaces = new Map<string, string>();

	for (const candidate of candidates) {
		const normalized = normalizeRunFields(candidate.raw, baseDir, env);
		if (!normalized.workspace) {
			throw new Error(`Trial "${candidate.baseName}" is missing \`workspace\` (set it on the trial, matrix task, or defaults).`);
		}
		validateWorkspace(normalized.workspace, {
			stateDir: normalized.stateDir,
			graderDir: normalized.graderDir,
			skillsDir: normalized.skills,
		});
		if (!normalized.task?.trim()) {
			throw new Error(`Trial "${candidate.baseName}" is missing \`task\` or \`task_file\`.`);
		}
		validateModelSpec("", normalized.model, normalized.baseUrl);
		validateModelSpec("judge_", normalized.judgeModel, normalized.judgeBaseUrl);
		const limits = resolveRunLimits(DEFAULT_LIMITS, {
			minutesPerGeneration: normalized.genMinutes !== undefined ? String(normalized.genMinutes) : undefined,
			totalMinutes: normalized.totalMinutes !== undefined ? String(normalized.totalMinutes) : undefined,
			maxGenerations: normalized.maxGenerations !== undefined ? String(normalized.maxGenerations) : undefined,
		});

		for (let r = 1; r <= candidate.repeat; r++) {
			const trialName = candidate.repeat > 1 ? `${candidate.baseName} (r${r})` : candidate.baseName;
			const id = sanitizeId(candidate.repeat > 1 ? `${candidate.baseName}__r${r}` : candidate.baseName);
			if (overrides.filter && !overrides.filter.test(id) && !overrides.filter.test(trialName)) continue;
			if (seenIds.has(id)) {
				throw new Error(`Duplicate trial ID "${id}" in ${absPath}. Give each run/matrix entry a unique name.`);
			}
			seenIds.add(id);

			if (!candidate.copyWorkspace && concurrency > 1) {
				const prior = sharedWorkspaces.get(normalized.workspace);
				if (prior) {
					throw new Error(
						`Trials "${prior}" and "${id}" share workspace ${normalized.workspace} with copy_workspace: false and concurrency > 1. ` +
							"Enable copy_workspace: true or set concurrency: 1.",
					);
				}
				sharedWorkspaces.set(normalized.workspace, id);
			}

			trials.push({
				id,
				name: trialName,
				repeatIndex: candidate.repeat > 1 ? r : undefined,
				taskName: candidate.taskName,
				variantName: candidate.variantName,
				workspace: normalized.workspace,
				copyWorkspace: candidate.copyWorkspace,
				stateDir: normalized.stateDir,
				task: normalized.task,
				sandbox: overrides.sandbox ?? normalized.sandbox ?? "bwrap",
				sandboxNetwork: normalized.sandboxNetwork ?? "none",
				graderDir: normalized.graderDir,
				model: normalized.model,
				baseUrl: normalized.baseUrl,
				apiKey: normalized.apiKey,
				context: normalized.context ?? 131_072,
				vision: normalized.vision ?? false,
				thinking: normalized.thinking,
				check: normalized.check,
				judgeModel: normalized.judgeModel,
				judgeBaseUrl: normalized.judgeBaseUrl,
				judgeApiKey: normalized.judgeApiKey,
				judgeContext: normalized.judgeContext ?? 131_072,
				judgeVision: normalized.judgeVision ?? false,
				judgeThinking: normalized.judgeThinking,
				judgePrompt: normalized.judgePrompt,
				codemode: normalized.codemode ?? false,
				webSearch: normalized.webSearch ?? false,
				skills: normalized.skills,
				genMinutes: limits.minutesPerGeneration,
				totalMinutes: limits.totalMinutes,
				maxGenerations: limits.maxGenerations,
			});
		}
	}

	if (trials.length === 0) {
		throw new Error(overrides.filter ? `No trials matched filter ${overrides.filter}.` : `Suite ${absPath} expanded to zero trials.`);
	}

	return { name, configPath: absPath, outputDir, concurrency, mode, copyWorkspace: defaultCopyWorkspace, trials };
}

/** Build foreground CLI flags + private env overrides for one trial (never puts API keys in argv). */
export function trialToCliInvocation(
	trial: SuiteTrialSpec,
	runtimePaths: { workspace: string; stateDir: string },
): { flags: Record<string, string | boolean | undefined>; envOverrides: Record<string, string> } {
	const flags: Record<string, string | boolean | undefined> = {
		workspace: runtimePaths.workspace,
		"state-dir": runtimePaths.stateDir,
		"no-sandbox": trial.sandbox === "none",
		"sandbox-network": trial.sandboxNetwork,
		"grader-dir": trial.graderDir,
		model: trial.model,
		"base-url": trial.baseUrl,
		context: String(trial.context),
		vision: trial.vision,
		thinking: trial.thinking,
		check: trial.check,
		"judge-model": trial.judgeModel,
		"judge-base-url": trial.judgeBaseUrl,
		"judge-context": String(trial.judgeContext),
		"judge-vision": trial.judgeVision,
		"judge-thinking": trial.judgeThinking,
		"judge-prompt": trial.judgePrompt,
		codemode: trial.codemode,
		"web-search": trial.webSearch,
		skills: trial.skills,
		"gen-minutes": String(trial.genMinutes),
		"total-minutes": String(trial.totalMinutes),
		"max-generations": String(trial.maxGenerations),
	};
	const envOverrides: Record<string, string> = {};
	if (trial.apiKey !== undefined) envOverrides.ARKA_API_KEY = trial.apiKey;
	if (trial.judgeApiKey !== undefined) envOverrides.ARKA_JUDGE_API_KEY = trial.judgeApiKey;
	return { flags, envOverrides };
}
