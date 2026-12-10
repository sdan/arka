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
}

export async function resolveModel(spec: ModelSpec): Promise<Pick<HarnessConfig, "modelRuntime" | "model">> {
	const modelRuntime = await ModelRuntime.create();

	if (spec.baseUrl) {
		if (!spec.model) throw new Error("--base-url needs --model <served model name>");
		modelRuntime.registerProvider("local", {
			baseUrl: spec.baseUrl,
			apiKey: spec.apiKey ?? "none", // vLLM ignores it unless started with --api-key
			api: "openai-completions",
			models: [
				{
					id: spec.model,
					name: spec.model,
					reasoning: true,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: spec.contextWindow,
					maxTokens: Math.min(32_768, Math.floor(spec.contextWindow / 4)),
				},
			],
		});
		return { modelRuntime, model: mustGet(modelRuntime, "local", spec.model) };
	}

	if (!spec.model) return { modelRuntime };
	const slash = spec.model.indexOf("/");
	if (slash < 0) throw new Error(`--model must be provider/id (got "${spec.model}")`);
	return { modelRuntime, model: mustGet(modelRuntime, spec.model.slice(0, slash), spec.model.slice(slash + 1)) };
}

function mustGet(runtime: ModelRuntime, provider: string, id: string) {
	const model = runtime.getModel(provider, id);
	if (!model) throw new Error(`Unknown model ${provider}/${id}. List Pi's models with: npx pi --list-models`);
	return model;
}
