/**
 * Model selection, in two forms:
 *   --model provider/id              any model Pi already knows, using Pi's stored credentials or env keys
 *   --base-url URL --model <name>    any OpenAI-compatible server (vLLM, SGLang, llama.cpp), registered as provider "local"
 * With neither, Pi's default from ~/.pi/agent/settings.json is used.
 */
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { HarnessConfig } from "./harness.ts";

export interface ModelSpec {
	model?: string;
	baseUrl?: string;
	apiKey?: string;
	contextWindow: number;
	/** Enable image input for --base-url models (Pi registry models already declare their own vision support). */
	vision?: boolean;
}

export function resolveModelOnRuntime(
	modelRuntime: ModelRuntime,
	spec: ModelSpec,
	options: { localProvider?: string; flagPrefix?: string } = {},
): HarnessConfig["model"] {
	const localProvider = options.localProvider ?? "local";
	const prefix = options.flagPrefix ?? "--";

	if (spec.baseUrl) {
		if (!spec.model) throw new Error(`${prefix}base-url needs ${prefix}model <served model name>`);
		modelRuntime.registerProvider(localProvider, {
			baseUrl: spec.baseUrl,
			apiKey: spec.apiKey ?? "none", // vLLM ignores it unless started with --api-key
			api: "openai-completions",
			models: [
				{
					id: spec.model,
					name: spec.model,
					reasoning: true,
					input: spec.vision ? ["text", "image"] : ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: spec.contextWindow,
					maxTokens: Math.min(32_768, Math.floor(spec.contextWindow / 4)),
				},
			],
		});
		return mustGet(modelRuntime, localProvider, spec.model);
	}

	if (!spec.model) return undefined;
	const slash = spec.model.indexOf("/");
	if (slash < 0) throw new Error(`${prefix}model must be provider/id (got "${spec.model}")`);
	return mustGet(modelRuntime, spec.model.slice(0, slash), spec.model.slice(slash + 1));
}

export async function resolveModel(spec: ModelSpec): Promise<Pick<HarnessConfig, "modelRuntime" | "model">> {
	const modelRuntime = await ModelRuntime.create();
	return { modelRuntime, model: resolveModelOnRuntime(modelRuntime, spec) };
}

export async function resolveModels(
	worker: ModelSpec,
	judge?: ModelSpec,
): Promise<Pick<HarnessConfig, "modelRuntime" | "model" | "judgeModel">> {
	const modelRuntime = await ModelRuntime.create();
	const model = resolveModelOnRuntime(modelRuntime, worker, { localProvider: "local", flagPrefix: "--" });
	const judgeModel = judge && (judge.model || judge.baseUrl)
		? resolveModelOnRuntime(modelRuntime, judge, { localProvider: "local-judge", flagPrefix: "--judge-" })
		: undefined;
	return { modelRuntime, model, judgeModel };
}

export interface ModelOption {
	ref: string;
	provider: string;
	id: string;
	name: string;
	configured: boolean;
	vision: boolean;
	reasoning: boolean;
}

/** List all models Pi knows offline, putting providers with configured credentials first. */
export async function listKnownModels(): Promise<ModelOption[]> {
	const runtime = await ModelRuntime.create({ refreshOnCreate: false });
	const models = runtime.getModels().map((m) => ({
		ref: `${m.provider}/${m.id}`,
		provider: m.provider,
		id: m.id,
		name: m.name || m.id,
		configured: runtime.hasConfiguredAuth(m.provider),
		vision: m.input.includes("image"),
		reasoning: Boolean(m.reasoning),
	}));
	models.sort((a, b) => Number(b.configured) - Number(a.configured) || a.ref.localeCompare(b.ref));
	return models;
}

function mustGet(runtime: ModelRuntime, provider: string, id: string) {
	const model = runtime.getModel(provider, id);
	if (!model) throw new Error(`Unknown model ${provider}/${id}. List Pi's models with: npx pi --list-models`);
	return model;
}
