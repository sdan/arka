/**
 * The reviewer / LLM judge: verifies a `done` claim when the run has no --check, or after --check passes
 * when an explicit judge (--judge-model or --judge-prompt) is configured.
 *
 * A fresh read-only Pi session inspects the workspace (including images via `read` when the judge model
 * supports vision) and answers with one `verdict` call. It gets read, ls, find and grep only — it cannot
 * run commands or change files, so it cannot "fix" the work it is judging, and text the agent planted in
 * the workspace cannot make it execute anything.
 *
 * A review that ends without a verdict (timeout, provider error, the model never calls `verdict`) is a
 * rejection: an unverified claim must never count as success.
 */
import { Type } from "typebox";
import {
	type AgentSession,
	type CreateAgentSessionOptions,
	createAgentSession,
	DefaultResourceLoader,
	defineTool,
	getAgentDir,
	type ModelRuntime,
	SessionManager,
	type SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Review } from "./notebook.ts";
import { reviewPrompt } from "./prompts.ts";
import type { ToolSandbox } from "./sandbox.ts";

const READ_ONLY_TOOLS = ["read", "ls", "find", "grep"] as const;
/** A review reads files; it should take minutes, not a generation. */
const REVIEW_MS = 5 * 60_000;

export interface ReviewRequest {
	task: string;
	claim: string;
	/** The working agent's session. Used as the default model/thinking level when no separate judge model is set. */
	agent: Pick<AgentSession, "model" | "thinkingLevel">;
	/** Optional separate LLM judge model (e.g. from --judge-model). */
	model?: CreateAgentSessionOptions["model"];
	/** Optional thinking level for the judge model. */
	thinkingLevel?: CreateAgentSessionOptions["thinkingLevel"];
	/** Optional extra acceptance criteria / rubric for the judge. */
	rubric?: string;
	workspace: string;
	modelRuntime: ModelRuntime;
	/** The generation's host-only settings: workspace settings never configure the reviewer either. */
	settingsManager: SettingsManager;
	sandbox: ToolSandbox;
	/** Fires when the generation ends (time, Ctrl-C); the review stops with it. */
	signal: AbortSignal;
	log: (line: string) => void;
}

export async function reviewClaim(request: ReviewRequest): Promise<Review> {
	const judgeModel = request.model ?? request.agent.model;
	const judgeThinking = request.thinkingLevel ?? (request.model ? undefined : request.agent.thinkingLevel);
	const modelLabel = judgeModel ? `${judgeModel.provider}/${judgeModel.id}` : undefined;

	let verdict: Review | undefined;
	const verdictTool = defineTool({
		name: "verdict",
		label: "Verdict",
		description: "Record your verdict on the agent's claim. Call once, after inspecting the workspace.",
		parameters: Type.Object({
			accept: Type.Boolean({ description: "true only if the workspace shows every part of the task is done." }),
			feedback: Type.String({ description: "If rejecting: exactly what is missing or wrong. If accepting: the evidence you checked." }),
		}),
		async execute(_toolCallId, params) {
			verdict ??= { accepted: params.accept, feedback: params.feedback.trim(), ...(modelLabel ? { model: modelLabel } : {}) };
			return { content: [{ type: "text", text: "Recorded." }], details: undefined, terminate: true };
		},
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd: request.workspace,
		agentDir: getAgentDir(),
		settingsManager: request.settingsManager,
		disabledBuiltinExtensions: ["mcp"],
		noThemes: true,
		// No skills, extensions, context files or templates: the reviewer sees only the task, the claim and the files.
		noSkills: true, noExtensions: true, noContextFiles: true, noPromptTemplates: true,
		extensionFactories: [
			{ name: "sandbox", factory: request.sandbox.extension(READ_ONLY_TOOLS) },
			{ name: "review", factory: (pi) => pi.registerTool(verdictTool) },
		],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: request.workspace,
		modelRuntime: request.modelRuntime,
		model: judgeModel,
		thinkingLevel: judgeThinking,
		resourceLoader,
		settingsManager: request.settingsManager,
		tools: [...READ_ONLY_TOOLS, "verdict"],
		sessionManager: SessionManager.inMemory(), // its verdict goes in the notebook; its transcript is not kept
	});
	await session.bindExtensions({});
	const unsubscribe = session.subscribe((event) => {
		if (event.type === "tool_execution_start" && event.toolName !== "verdict") {
			request.log(`→ ${event.toolName} ${JSON.stringify(event.args).replace(/\s+/g, " ").slice(0, 160)}`);
		}
	});
	const abort = () => void session.abort();
	const timer = setTimeout(abort, REVIEW_MS);
	request.signal.addEventListener("abort", abort, { once: true });
	try {
		await session.prompt(reviewPrompt(request.task, request.claim, request.rubric));
	} catch {
		// Aborted or failed: handled below as a missing verdict.
	} finally {
		clearTimeout(timer);
		request.signal.removeEventListener("abort", abort);
		unsubscribe();
		session.dispose();
	}
	return verdict ?? {
		accepted: false,
		feedback: "The reviewer could not reach a verdict. Make the evidence for each part of the task easy to find in the workspace, then call `done` again.",
		...(modelLabel ? { model: modelLabel } : {}),
	};
}
