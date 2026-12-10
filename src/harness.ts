/**
 * The generation loop:
 *
 *   while time remains:
 *     start a FRESH Pi session on the same workspace, with the notebook in its system prompt
 *     let it work until the generation timer fires, it calls `done` and that is verified, it calls `blocked`, or it stalls
 *     disable tools and ask it for a handoff, then append that to the notebook
 *     run the external check (grader), and stop on success or when the agent is blocked
 *
 * State that crosses generations: the workspace files plus notebook.jsonl. Pi transcripts stay on
 * disk for lookup but never enter a prompt.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import {
	type AgentSession,
	type AgentSessionEvent,
	type CreateAgentSessionOptions,
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	getAgentDir,
	type ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { type GenerationState, HANDOFF_TOOL, arkaExtension } from "./extension.ts";
import {
	appendRecord,
	type CheckResult,
	type EndReason,
	type GenerationRecord,
	loadNotebook,
	renderNotebook,
	type Review,
} from "./notebook.ts";
import { CONTINUE_PROMPT, generationBrief, HANDOFF_PROMPT, OPERATOR_LEFT_PROMPT, OPERATOR_PRESENT, rejectedPrompt, withOperatorMessage } from "./prompts.ts";
import type { OperatorSessionRequest } from "./dropin.ts";
import { reviewClaim } from "./review.ts";
import type { Steering } from "./steering.ts";
import { webSearchExtension } from "./web-search.ts";
import { HISTORY_PATH, SANDBOX_TOOLS, ToolSandbox, type SandboxOptions } from "./sandbox.ts";
import { lockState, prepareStateDirectory } from "./state.ts";
import { HISTORY_SKILL_DIR, prolongExtension } from "./prolong.ts";

export interface HarnessConfig {
	task: string;
	/** Shared by every generation: the inherited "codebase and environment". */
	workspace: string;
	/** Host-owned notebook and Pi transcripts, outside the writable workspace. */
	stateDir: string;
	sandbox?: SandboxOptions;
	modelRuntime: ModelRuntime;
	/** Omit to use Pi's configured default model. */
	model?: CreateAgentSessionOptions["model"];
	thinkingLevel?: CreateAgentSessionOptions["thinkingLevel"];
	/** Wall clock per generation (default: 90 min). */
	generationMs: number;
	/** Wall clock for the whole lineage (default: 6 h). */
	totalMs: number;
	maxGenerations: number;
	/** Budget for writing the handoff after a generation is stopped. */
	handoffMs: number;
	/** External grader: a shell command run in the workspace, where exit 0 means solved. */
	checkCommand?: string;
	/**
	 * Add Pi's `codemode` tool: the model writes a JavaScript script (QuickJS sandbox) that calls the other
	 * tools and returns only its output. Off by default.
	 */
	codemode?: boolean;
	/** Exa API key. When set, every generation gets the `web_search` tool. */
	exaApiKey?: string;
	/**
	 * Additional skills alongside built-in PRO-LONG: a folder of SKILL.md directories you wrote. The host's skills and any
	 * skill the agent writes into the workspace are not loaded, so every generation gets the same set.
	 */
	skillsDir?: string;
	/** Abort to stop after the current generation writes its handoff. */
	signal?: AbortSignal;
	log: (line: string) => void;
	/** Called as each new session starts, with its number within this invocation (1 = first). */
	onGeneration?: (started: number) => void;
	/** Messages from the operator while the run works (see steering.ts). */
	steering?: Steering;
	/** Runs Pi's chat screen on a session file for the operator (dropin.ts). Without it, `/in` is refused. */
	operatorSession?: (request: OperatorSessionRequest) => Promise<{ idleTimeout: boolean }>;
}

/** check_passed: the --check passed. reviewed: no --check, and the reviewer accepted a `done` claim. */
export type StopReason = "check_passed" | "reviewed" | "blocked" | "time" | "max_generations" | "interrupted";

export interface HarnessResult {
	success: boolean;
	stopReason: StopReason;
	/** The whole lineage, including generations from earlier runs on this workspace. */
	generations: GenerationRecord[];
}

/** Times the agent is told to keep going after it stops without `done`, before the generation ends as "stalled". */
const MAX_CONTINUES = 3;
/**
 * Failed verifications of `done` within one generation before it ends anyway. After that, a fresh agent with the
 * findings in its notebook is likelier to break the pattern than this one arguing with the same evidence.
 */
const MAX_REJECTIONS = 2;
const CHECK_TIMEOUT_MS = 10 * 60_000;
/** Registered inactive by createCodemodeExtension(); runGeneration activates it when cfg.codemode is set. */
const CODEMODE_TOOL = "codemode";

export async function runHarness(cfg: HarnessConfig): Promise<HarnessResult> {
	cfg = { ...cfg, stateDir: prepareStateDirectory(cfg.workspace, cfg.stateDir) };
	const unlock = lockState(cfg.stateDir);
	let sandbox: ToolSandbox | undefined;
	try {
		sandbox = new ToolSandbox(cfg.workspace, cfg.stateDir, { ...cfg.sandbox, skillsDir: cfg.skillsDir });
		await sandbox.initialize();
		cfg.log(`[arka] sandbox ready; network=${cfg.sandbox?.network ?? "none"}; state=${cfg.stateDir}`);
		return await runLineage(cfg, sandbox);
	} finally {
		sandbox?.dispose();
		unlock();
	}
}

async function runLineage(cfg: HarnessConfig, sandbox: ToolSandbox): Promise<HarnessResult> {
	const notebookPath = join(cfg.stateDir, "notebook.jsonl");
	const lineage = loadNotebook(notebookPath); // non-empty means we're resuming an earlier run
	const crashed = recoverCrashedGeneration(cfg.stateDir, lineage.length + 1);
	if (crashed) {
		appendRecord(notebookPath, crashed);
		lineage.push(crashed);
		cfg.log(`[gen ${crashed.generation}] recovered from a harness crash (${crashed.notes.length} notes)`);
	}
	const exposed = cfg.checkCommand ? graderFilesInWorkspace(cfg.checkCommand, cfg.workspace) : [];
	if (exposed.length) {
		cfg.log(
			`[arka] WARNING: --check uses ${exposed.join(", ")} inside the workspace; the agent can edit it to always pass. ` +
				"Keep graders outside the workspace, ideally outside the agent's container.",
		);
	}
	if (cfg.skillsDir && resolve(cfg.skillsDir).startsWith(cfg.workspace + sep)) {
		cfg.log("[arka] WARNING: --skills is inside the workspace; the agent can rewrite the skills later generations load.");
	}
	const deadline = Date.now() + cfg.totalMs;
	// Don't start a generation that would get less than half a normal slot (capped at a minute).
	const minBudgetMs = Math.min(60_000, cfg.generationMs / 2);

	for (let started = 0; ; started++) {
		const budgetMs = Math.min(cfg.generationMs, deadline - Date.now());
		const stopReason: StopReason | undefined = cfg.signal?.aborted
			? "interrupted"
			: started >= cfg.maxGenerations
				? "max_generations"
				: budgetMs < minBudgetMs
					? "time"
					: undefined;
		if (stopReason) return { success: false, stopReason, generations: lineage };

		sandbox.resetScratch();
		cfg.onGeneration?.(started + 1);
		const record = await runGeneration(cfg, lineage, budgetMs, sandbox);
		appendRecord(notebookPath, record);
		lineage.push(record);
		cfg.log(`[gen ${record.generation}] ended: ${record.endReason}${record.check ? `, check ${record.check.passed ? "PASSED" : "FAILED"}` : ""}`);

		if (record.blocked) cfg.log(`[gen ${record.generation}] needs the operator: ${record.blocked.need}`);

		if (record.check?.passed) return { success: true, stopReason: "check_passed", generations: lineage };
		// Without a grader, a `done` claim counts only once the reviewer accepted it.
		if (!cfg.checkCommand && record.endReason === "done" && record.review?.accepted) return { success: true, stopReason: "reviewed", generations: lineage };
		// A fresh agent would hit the same wall. The operator fixes it, then resumes the run.
		if (record.endReason === "blocked") return { success: false, stopReason: "blocked", generations: lineage };
	}
}

async function runGeneration(cfg: HarnessConfig, lineage: GenerationRecord[], budgetMs: number, sandbox: ToolSandbox): Promise<GenerationRecord> {
	const generation = lineage.length + 1;
	const startedAt = new Date().toISOString();
	const state: GenerationState = { notes: [] };
	const notesFile = notesPath(cfg.stateDir, generation);
	mkdirSync(dirname(notesFile), { recursive: true });
	writeFileSync(notesFile, ""); // created up front, so a crash before the first note is still detected on resume
	cfg.log(`[gen ${generation}] starting (${(budgetMs / 60_000).toFixed(1)} min budget, ${lineage.length} notebook entries)`);

	// Workspace settings and executable extensions never configure the host runtime.
	const trustedSettings = SettingsManager.create(homedir(), getAgentDir(), { projectTrusted: false });
	const settingsManager = SettingsManager.inMemory({
		defaultProvider: trustedSettings.getDefaultProvider(), defaultModel: trustedSettings.getDefaultModel(),
		defaultThinkingLevel: trustedSettings.getDefaultThinkingLevel(),
	}, { projectTrusted: false });
	const brief = generationBrief({ generation, minutes: budgetMs / 60_000, notebook: renderNotebook(lineage), check: cfg.checkCommand, transcriptsPath: HISTORY_PATH });
	const sessionsDir = join(cfg.stateDir, "sessions");
	/** Called once per generation, and again on the same session file each time the operator hands it back. */
	const openSession = async (sessionManager: SessionManager) => {
		const resourceLoader = new DefaultResourceLoader({
			cwd: cfg.workspace,
			agentDir: getAgentDir(),
			settingsManager,
			disabledBuiltinExtensions: ["mcp"],
			noThemes: true,
			...ambientResources(cfg),
			appendSystemPromptOverride: (base) => [
				...base,
				brief,
			],
			extensionFactories: [
				{ name: "sandbox", factory: sandbox.extension() },
				{ name: "arka", factory: arkaExtension(state, notesFile) },
				{ name: "prolong", factory: prolongExtension(cfg.stateDir, cfg.log) },
				// The CLI loads codemode as a built-in; SDK hosts must add it. `models: false` keeps classifier and
				// image-model providers out of scripts: the agent gets the same reach as its direct tools, batched.
				...(cfg.codemode ? [{ name: CODEMODE_TOOL, factory: createCodemodeExtension({ mode: "on", models: false }) }] : []),
				...(cfg.exaApiKey ? [{ name: "web-search", factory: webSearchExtension(cfg.exaApiKey) }] : []),
			],
		});
		await resourceLoader.reload();
		// Pi skips a malformed SKILL.md with only a diagnostic, so surface both what loaded and what didn't.
		const skills = resourceLoader.getSkills();
		if (!sessionManager.getEntries().length) cfg.log(`[gen ${generation}] skills: ${skills.skills.map((s) => s.name).join(", ") || "(none loaded)"}`);
		for (const d of skills.diagnostics) cfg.log(`[gen ${generation}] skill ${d.type}: ${d.message}${d.path ? ` (${d.path})` : ""}`);
		const { session } = await createAgentSession({
			cwd: cfg.workspace,
			modelRuntime: cfg.modelRuntime,
			model: cfg.model,
			thinkingLevel: cfg.thinkingLevel ?? (cfg.model ? trustedSettings.getModelThinkingLevel(cfg.model.provider, cfg.model.id) : undefined),
			resourceLoader,
			settingsManager,
			tools: [...SANDBOX_TOOLS, "note", "done", "blocked", HANDOFF_TOOL, ...(cfg.codemode ? [CODEMODE_TOOL] : []), ...(cfg.exaApiKey ? ["web_search"] : [])],
			// Full transcript per generation, for auditing what each agent actually did.
			sessionManager,
		});
		await session.bindExtensions({});
		// Mode "on" keeps the built-ins declared, so the model can still call them directly. writeHandoff later
		// narrows the set to end_handoff, which deactivates codemode for the handoff too.
		session.setActiveToolsByName(session.getActiveToolNames().filter((name) => name !== HANDOFF_TOOL));
		if (cfg.codemode) session.setActiveToolsByName([...session.getActiveToolNames(), CODEMODE_TOOL]);
		const unsubscribe = session.subscribe((event) => logEvent(cfg.log, generation, event));
		return { session, unsubscribe };
	};
	let { session, unsubscribe } = await openSession(SessionManager.create(cfg.workspace, sessionsDir));

	// The generation timer aborts the agent wherever it is, mid-tool-call included.
	let endReason: EndReason | undefined;
	const ended = new AbortController(); // stops a check or review that is verifying `done` when time runs out
	const stop = (reason: EndReason) => {
		endReason ??= reason;
		ended.abort();
		void session.abort();
	};
	// The generation's clock counts the agent's time only: it is paused while the operator is dropped in.
	let remainingMs = budgetMs, clockStarted = Date.now();
	let timer = setTimeout(() => stop("timeout"), remainingMs);
	const operator = { dropIns: 0, ms: 0 };
	const onInterrupt = () => stop("interrupted");
	cfg.signal?.addEventListener("abort", onInterrupt, { once: true });

	let error: string | undefined;
	/** The check run at `done`. Reused after the handoff (which can't change files) unless the agent worked since. */
	let doneCheck: CheckResult | undefined;
	let review: Review | undefined;
	const promptWork = async (prompt: string) => {
		doneCheck = undefined;
		await session.prompt(prompt);
		// Pi may resolve normally after a provider error. Inspect the terminal message,
		// not every historical error event: an SDK retry can have recovered successfully.
		// `/in` interrupts the step on purpose; that abort is not a provider error.
		if (!endReason && !cfg.steering?.dropInRequested) error = terminalProviderError(session.messages);
	};
	/** Verify a `done` claim with --check, or else the reviewer. Returns findings for the agent, or undefined if it holds. */
	const verifyDone = async (claim: string): Promise<string | undefined> => {
		if (cfg.checkCommand) {
			const result = await sandbox.command(cfg.checkCommand, ended.signal, CHECK_TIMEOUT_MS);
			if (endReason) return undefined; // cut off mid-check: the loop ends and the normal check runs after the handoff
			doneCheck = result;
			cfg.log(`[gen ${generation}] check at done: ${result.passed ? "PASSED" : "FAILED"}`);
			return result.passed ? undefined : `The check \`${cfg.checkCommand}\` failed. Output (tail):\n\`\`\`\n${result.output.slice(-1500)}\n\`\`\``;
		}
		cfg.log(`[gen ${generation}] reviewing the done claim`);
		const verdict = await reviewClaim({
			task: cfg.task, claim, agent: session, workspace: cfg.workspace, modelRuntime: cfg.modelRuntime, settingsManager, sandbox,
			signal: ended.signal, log: (line) => cfg.log(`[gen ${generation} review] ${line}`),
		});
		if (endReason) return undefined; // cut off mid-review: never record a verdict the reviewer didn't finish
		review = verdict;
		cfg.log(`[gen ${generation}] review ${verdict.accepted ? "ACCEPTED" : "REJECTED"}: ${oneLine(verdict.feedback, 200)}`);
		return verdict.accepted ? undefined : `A reviewer inspected the workspace and found:\n\n${verdict.feedback}`;
	};
	/**
	 * Hands the session file to the operator's own Pi and takes it back when they leave. Control passes through the
	 * file: this session is closed first and a new one is opened on the same file afterwards (see dropin.ts).
	 */
	const dropIn = async (): Promise<boolean> => {
		cfg.steering!.dropInRequested = false;
		const sessionFile = session.sessionManager.getSessionFile();
		const model = cfg.model ? `${cfg.model.provider}/${cfg.model.id}` : undefined;
		const refusal = !cfg.operatorSession ? "this run has no terminal to drop into"
			: !sessionFile || !existsSync(sessionFile) ? "the session has no saved turns yet"
			: cfg.model?.provider === "local" ? "--base-url models are known only to this process; use a model from Pi's registry"
			: undefined;
		if (refusal) { cfg.log(`[arka] cannot drop in: ${refusal}`); return false; }
		cfg.steering?.detach();
		clearTimeout(timer);
		remainingMs -= Date.now() - clockStarted;
		try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
		finally { unsubscribe(); session.dispose(); }
		const began = Date.now();
		cfg.log(`[gen ${generation}] operator dropped in; the generation clock is paused`);
		try {
			const { idleTimeout } = await cfg.operatorSession!({
				sessionFile: sessionFile!, workspace: cfg.workspace, stateDir: cfg.stateDir, notesFile,
				sandbox: { ...cfg.sandbox, skillsDir: cfg.skillsDir, scratchDir: sandbox.scratch },
				systemPrompt: `${brief}\n\n${OPERATOR_PRESENT}`, model, exaApiKey: cfg.exaApiKey, thinkingLevel: cfg.thinkingLevel,
			});
			if (idleTimeout) cfg.log(`[gen ${generation}] operator idle; resuming without them`);
		} catch (err) {
			cfg.log(`[arka] drop-in failed: ${err instanceof Error ? err.message : err}`);
		}
		operator.dropIns++;
		operator.ms += Date.now() - began;
		state.notes = readFileSync(notesFile, "utf8").split("\n").filter(Boolean); // notes the agent took meanwhile
		({ session, unsubscribe } = await openSession(SessionManager.open(sessionFile!, sessionsDir, cfg.workspace)));
		cfg.steering?.attach(session);
		clockStarted = Date.now();
		timer = setTimeout(() => stop("timeout"), Math.max(remainingMs, 0));
		cfg.log(`[gen ${generation}] operator left after ${Math.round((Date.now() - began) / 1000)}s; autonomous run resumes`);
		return true;
	};
	try {
		// Messages typed while the previous session wrapped up open this one.
		const held = cfg.steering?.take();
		cfg.steering?.attach(session);
		await promptWork(held ? withOperatorMessage(cfg.task, held) : cfg.task);
		// prompt() resolves whenever the model stops calling tools. Then, in order: an operator message is the next prompt
		// (and reopens a finished session); `blocked` ends the session; `done` is verified, and findings send the agent
		// back to work; otherwise the agent is nudged to continue a bounded number of times.
		for (let nudges = 0, rejections = 0, verified = false; !endReason && !error; ) {
			if (cfg.steering?.dropInRequested) {
				if (!(await dropIn())) continue;
				// Whatever was claimed or verified predates the operator's conversation.
				state.doneClaim = state.blocked = undefined;
				if (verified) review = undefined;
				verified = false;
				nudges = 0;
				if (!endReason) await promptWork(cfg.steering?.take() ?? OPERATOR_LEFT_PROMPT);
				continue;
			}
			const typed = cfg.steering?.take();
			if (typed) {
				// The claim, verdict or blocker predates the message; the agent must make it again.
				// A rejected review stays: its findings still matter to the notebook if the agent then runs out of time.
				state.doneClaim = state.blocked = undefined;
				if (verified) review = undefined;
				verified = false;
				await promptWork(typed);
			} else if (state.blocked || verified) break;
			else if (state.doneClaim) {
				const findings = await verifyDone(state.doneClaim);
				if (findings === undefined) verified = true; // one more pass, so a message typed during verification still lands
				else if (++rejections >= MAX_REJECTIONS) break;
				else {
					state.doneClaim = undefined;
					await promptWork(rejectedPrompt(findings));
				}
			} else if (nudges++ < MAX_CONTINUES) await promptWork(CONTINUE_PROMPT);
			else break;
		}
	} catch (err) {
		if (!endReason) error = err instanceof Error ? err.message : String(err);
	} finally {
		// Before the handoff prompt: from here on, typed messages wait for the next session.
		cfg.steering?.detach();
		clearTimeout(timer);
		cfg.signal?.removeEventListener("abort", onInterrupt);
	}
	endReason ??= error ? "error" : state.blocked ? "blocked" : state.doneClaim ? "done" : "stalled";

	let handoff: string;
	try { handoff = await writeHandoff(session, cfg.handoffMs); }
	finally {
		try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
		finally { unsubscribe(); session.dispose(); }
	}
	// Persist the completed handoff even when the operator stops before checking.
	const check = doneCheck ?? (cfg.checkCommand && !cfg.signal?.aborted ? await sandbox.command(cfg.checkCommand, cfg.signal, CHECK_TIMEOUT_MS) : undefined);

	return {
		generation,
		startedAt,
		endedAt: new Date().toISOString(),
		endReason,
		summary: handoff || fallbackSummary(state),
		notes: state.notes,
		doneClaim: state.doneClaim,
		check,
		review,
		blocked: state.blocked,
		error,
		operator: operator.dropIns ? operator : undefined,
	};
}

/** The minimum of AgentSession that writeHandoff touches, so it can be unit-tested with a fake. */
export type HandoffSession = Pick<AgentSession, "setActiveToolsByName" | "getActiveToolNames" | "prompt" | "messages" | "abort">;

/** Asks the stopped agent for its notebook entry. Returns "" if it fails or runs out of time. */
export async function writeHandoff(session: HandoffSession, budgetMs: number): Promise<string> {
	// Text-only handoff, but with one inert tool active instead of none: an empty tools array is rejected
	// by some OpenAI-compatible servers (vLLM/GLM) with "`tools` must not be an empty array", which loses
	// every handoff. One inert tool keeps the request valid; the agent still can't make "one more fix".
	session.setActiveToolsByName([HANDOFF_TOOL]);
	// Guard the invariant directly: if this ever regresses to an empty set, fail loudly here rather than
	// letting the provider 400 mid-run. The handoff is what carries work across generations.
	if (session.getActiveToolNames().length === 0) throw new Error("handoff must keep at least one tool active; got an empty set");
	const firstNew = session.messages.length;
	const timer = setTimeout(() => void session.abort(), budgetMs);
	try {
		await session.prompt(HANDOFF_PROMPT);
	} catch {
		// Fall through: an aborted handoff may still have produced partial text below.
	} finally {
		clearTimeout(timer);
	}
	// Read only messages produced after the handoff prompt, so we never mistake a work message for the summary.
	return session.messages
		.slice(firstNew)
		.map(assistantText)
		.filter(Boolean)
		.join("\n")
		.trim();
}

type AmbientResources = Pick<
	ConstructorParameters<typeof DefaultResourceLoader>[0],
	"noSkills" | "additionalSkillPaths" | "noExtensions" | "noContextFiles" | "noPromptTemplates"
>;

/**
 * Which Pi resources a generation loads beyond its workspace and notebook. Each is inherited context, so it
 * changes what a lineage measures:
 *   - skills: built-in PRO-LONG plus --skills. `noSkills` turns off discovery (~/.agents/skills, ~/.pi/agent/skills, and the
 *     workspace's .pi/skills or .agents/skills), so a skill the agent writes never reaches its successors.
 *   - executable extensions, project settings, and ambient prompt/context files: disabled. The agent
 *     cannot turn a workspace edit into host-side code loading on the next generation.
 * Arka's note/done tools, codemode, and web_search load either way: inline factories ignore `noExtensions`.
 */
function ambientResources(cfg: HarnessConfig): AmbientResources {
	return { noSkills: true, additionalSkillPaths: [HISTORY_SKILL_DIR, ...(cfg.skillsDir ? [cfg.skillsDir] : [])], noExtensions: true, noContextFiles: true, noPromptTemplates: true };
}

function fallbackSummary(state: GenerationState): string {
	const notes = state.notes.length ? state.notes.map((n) => `- ${n}`).join("\n") : "(no notes logged)";
	return `(No handoff was written. Working notes:)\n${notes}`;
}

function notesPath(stateDir: string, generation: number): string {
	return join(stateDir, "notes", `gen-${generation}.txt`);
}

/**
 * A notes file with no notebook record means the harness process died mid-generation (kill, reboot,
 * second Ctrl-C). Rebuild a record from it so the next generation still inherits those notes.
 */
function recoverCrashedGeneration(stateDir: string, generation: number): GenerationRecord | undefined {
	const file = notesPath(stateDir, generation);
	if (!existsSync(file)) return undefined;
	const notes = readFileSync(file, "utf8").split("\n").filter(Boolean);
	const { birthtime, mtime } = statSync(file);
	return {
		generation,
		startedAt: birthtime.toISOString(),
		endedAt: mtime.toISOString(), // the last note written: the latest sign of life
		endReason: "crashed",
		summary: fallbackSummary({ notes }),
		notes,
	};
}

/** Check-command tokens that name existing paths inside the workspace, where the agent could rewrite them to pass. */
function graderFilesInWorkspace(command: string, workspace: string): string[] {
	return command
		.split(/\s+/)
		.map((token) => token.replace(/^["']|["']$/g, ""))
		.filter((token) => {
			const path = resolve(workspace, token);
			return path.startsWith(workspace + sep) && existsSync(path);
		});
}

type SessionMessage = AgentSession["messages"][number];

export function terminalProviderError(messages: readonly SessionMessage[]): string | undefined {
	const last = messages.findLast((message) => message.role === "assistant");
	return last?.role === "assistant" && last.stopReason === "error" ? last.errorMessage || "Provider returned an error without details" : undefined;
}

function assistantText(message: SessionMessage): string {
	if (message.role !== "assistant") return "";
	return message.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("");
}

function logEvent(log: HarnessConfig["log"], generation: number, event: AgentSessionEvent): void {
	if (event.type === "tool_execution_start") {
		log(`[gen ${generation}] → ${event.toolName} ${oneLine(JSON.stringify(event.args), 160)}`);
	} else if (event.type === "message_end") {
		if (event.message.role === "assistant" && event.message.stopReason === "error") {
			log(`[gen ${generation}] provider error: ${oneLine(event.message.errorMessage || "no details", 240)}`);
		}
		const text = assistantText(event.message);
		if (text) log(`[gen ${generation}] ${oneLine(text, 240)}`);
	}
}

function oneLine(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
