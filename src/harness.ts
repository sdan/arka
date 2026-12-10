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
 *
 * When `interactive` is true (default for TTY / tmux runs), Pi's native `InteractiveMode` TUI is
 * mounted onto the live `AgentSessionRuntime` for the whole run: attaching shows the real Pi TUI,
 * Enter steers mid-turn natively, Esc pauses for operator input, and `runtime.newSession()` swaps
 * generations cleanly in-place without closing or respawning Pi.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import type { Terminal } from "@earendil-works/pi-tui";
import {
	type AgentSession,
	type AgentSessionEvent,
	type AgentSessionRuntime,
	type CreateAgentSessionOptions,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	createCodemodeExtension,
	type DefaultResourceLoader,
	getAgentDir,
	type ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { RunControl } from "./control.ts";
import { type GenerationState, HANDOFF_TOOL, arkaExtension } from "./extension.ts";
import { arkaTuiExtension, LivePiTui } from "./live-tui.ts";
import {
	appendRecord,
	type CheckResult,
	type EndReason,
	type GenerationRecord,
	loadNotebook,
	renderNotebook,
	type Review,
} from "./notebook.ts";
import { CONTINUE_PROMPT, generationBrief, HANDOFF_PROMPT, rejectedPrompt, withOperatorMessage } from "./prompts.ts";
import { reviewClaim } from "./review.ts";
import { webSearchExtension } from "./web-search.ts";
import { SANDBOX_TOOLS, ToolSandbox, type SandboxOptions } from "./sandbox.ts";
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
	/** Optional separate LLM judge model. When set (or when `judgePrompt` is set), also judges after `--check` passes. */
	judgeModel?: CreateAgentSessionOptions["model"];
	/** Optional thinking level for the LLM judge model. */
	judgeThinkingLevel?: CreateAgentSessionOptions["thinkingLevel"];
	/** Optional extra acceptance criteria / rubric for the LLM judge. */
	judgePrompt?: string;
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
	/** Live run controller: steering, pause/resume, status, and Unix control socket (see control.ts). */
	control?: RunControl;
	/** Mount Pi's native InteractiveMode TUI onto the live runtime (default: false). */
	interactive?: boolean;
	/** Optional Terminal implementation for interactive mode (e.g. a FakeTerminal in tests). */
	terminal?: Terminal;
	/** Called when the operator requests stop from the live TUI (/quit, Ctrl-D, double Ctrl-C). */
	onStop?: (force: boolean) => void;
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
 * findings in its notebook is likelier to break a pattern than this one arguing with the same evidence.
 */
const MAX_REJECTIONS = 2;
const CHECK_TIMEOUT_MS = 10 * 60_000;
/** Registered inactive by createCodemodeExtension(); runLineage activates it when cfg.codemode is set. */
const CODEMODE_TOOL = "codemode";

export async function runHarness(cfg: HarnessConfig): Promise<HarnessResult> {
	cfg = { ...cfg, stateDir: prepareStateDirectory(cfg.workspace, cfg.stateDir) };
	const unlock = lockState(cfg.stateDir);
	let sandbox: ToolSandbox | undefined;
	try {
		sandbox = new ToolSandbox(cfg.workspace, cfg.stateDir, { ...cfg.sandbox, skillsDir: cfg.skillsDir });
		await sandbox.initialize();
		if (sandbox.mode === "none") {
			cfg.log(`[arka] WARNING: --no-sandbox enabled; agent tools and checks run directly on the host. state=${cfg.stateDir}`);
		} else {
			cfg.log(`[arka] sandbox ready; network=${cfg.sandbox?.network ?? "none"}; state=${cfg.stateDir}`);
		}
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

	const control = cfg.control ?? new RunControl({ log: cfg.log, onStop: cfg.onStop });
	const sessionsDir = join(cfg.stateDir, "sessions");
	// Workspace settings and executable extensions never configure the host runtime.
	const trustedSettings = SettingsManager.create(homedir(), getAgentDir(), { projectTrusted: false });
	const settingsManager = SettingsManager.inMemory({
		defaultProvider: trustedSettings.getDefaultProvider(),
		defaultModel: trustedSettings.getDefaultModel(),
		defaultThinkingLevel: trustedSettings.getDefaultThinkingLevel(),
		theme: trustedSettings.getThemeSetting(),
		quietStartup: true,
	}, { projectTrusted: false });

	// Mutable per-generation state captured by the AgentSessionRuntime factory across `runtime.newSession()`.
	let currentGen = 0;
	let startedInInvocation = 0;
	let currentState: GenerationState = { notes: [] };
	let currentNotesFile = "";
	let currentBrief = "";
	let allowHarnessSwitch = false;
	let inHandoff = false;
	const getStatusLine = () => `gen ${currentGen} (${startedInInvocation}/${cfg.maxGenerations}) · /detach`;

	const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			modelRuntime: cfg.modelRuntime,
			settingsManager,
			resourceLoaderOptions: {
				disabledBuiltinExtensions: ["mcp"],
				noThemes: !cfg.interactive,
				...ambientResources(cfg),
				appendSystemPromptOverride: (base) => [...base, currentBrief],
				extensionFactories: [
					{ name: "sandbox", factory: sandbox.extension() },
					{ name: "arka", factory: arkaExtension(currentState, currentNotesFile) },
					{ name: "prolong", factory: prolongExtension(cfg.stateDir, cfg.log) },
					...(cfg.interactive ? [{
						name: "arka-tui",
						factory: arkaTuiExtension({
							control,
							sandbox,
							allowHarnessSwitch: () => allowHarnessSwitch,
							isInHandoff: () => inHandoff,
							getStatusLine,
						}),
					}] : []),
					// The CLI loads codemode as a built-in; SDK hosts must add it. `models: false` keeps classifier and
					// image-model providers out of scripts: the agent gets the same reach as its direct tools, batched.
					...(cfg.codemode ? [{ name: CODEMODE_TOOL, factory: createCodemodeExtension({ mode: "on", models: false }) }] : []),
					...(cfg.exaApiKey ? [{ name: "web-search", factory: webSearchExtension(cfg.exaApiKey) }] : []),
				],
			},
		});
		// Pi skips a malformed SKILL.md with only a diagnostic, so surface both what loaded and what didn't.
		const skills = services.resourceLoader.getSkills();
		cfg.log(`[gen ${currentGen}] skills: ${skills.skills.map((s) => s.name).join(", ") || "(none loaded)"}`);
		for (const d of skills.diagnostics) cfg.log(`[gen ${currentGen}] skill ${d.type}: ${d.message}${d.path ? ` (${d.path})` : ""}`);
		const created = await createAgentSessionFromServices({
			services,
			sessionManager,
			sessionStartEvent,
			model: cfg.model,
			thinkingLevel: cfg.thinkingLevel ?? (cfg.model ? trustedSettings.getModelThinkingLevel(cfg.model.provider, cfg.model.id) : undefined),
			tools: [...SANDBOX_TOOLS, "note", "done", "blocked", HANDOFF_TOOL, ...(cfg.codemode ? [CODEMODE_TOOL] : []), ...(cfg.exaApiKey ? ["web_search"] : [])],
		});
		return { ...created, services, diagnostics: services.diagnostics };
	};

	const hasExplicitJudge = Boolean(cfg.judgeModel || cfg.judgePrompt);
	const deadline = Date.now() + cfg.totalMs;
	// Don't start a generation that would get less than half a normal slot (capped at a minute).
	const minBudgetMs = Math.min(60_000, cfg.generationMs / 2);

	let runtime: AgentSessionRuntime | undefined;
	let liveTui: LivePiTui | undefined;
	try {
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
			startedInInvocation = started + 1;
			cfg.onGeneration?.(startedInInvocation);
			currentGen = lineage.length + 1;
			currentState = { notes: [] };
			currentNotesFile = notesPath(cfg.stateDir, currentGen);
			mkdirSync(dirname(currentNotesFile), { recursive: true });
			writeFileSync(currentNotesFile, ""); // created up front, so a crash before the first note is still detected on resume
			currentBrief = generationBrief({
				generation: currentGen,
				minutes: budgetMs / 60_000,
				notebook: renderNotebook(lineage),
				check: cfg.checkCommand,
				judge: hasExplicitJudge,
				transcriptsPath: sandbox.transcriptsPath,
				historyLogPath: sandbox.historyLogPath,
			});
			control.updateStatus({
				generation: currentGen,
				maxGenerations: cfg.maxGenerations,
				phase: "starting",
				workspace: cfg.workspace,
				stateDir: cfg.stateDir,
				task: cfg.task,
			});
			cfg.log(`[gen ${currentGen}] starting (${(budgetMs / 60_000).toFixed(1)} min budget, ${lineage.length} notebook entries)`);

			if (!runtime) {
				runtime = await createAgentSessionRuntime(createRuntime, {
					cwd: cfg.workspace,
					agentDir: getAgentDir(),
					sessionManager: SessionManager.create(cfg.workspace, sessionsDir),
				});
				if (cfg.interactive) {
					liveTui = await LivePiTui.start(runtime, {
						control,
						signal: cfg.signal,
						onStop: (force) => {
							if (cfg.onStop) cfg.onStop(force);
							else control.stop(force);
						},
						terminal: cfg.terminal,
					});
					if (exposed.length) {
						liveTui.showWarning(`--check uses ${exposed.join(", ")} inside the workspace; keep graders outside the workspace.`);
					}
				} else {
					await runtime.session.bindExtensions({});
				}
			} else {
				allowHarnessSwitch = true;
				try {
					const replaced = await runtime.newSession();
					if (replaced.cancelled) throw new Error("Generation transition was unexpectedly cancelled");
				} finally {
					allowHarnessSwitch = false;
				}
				if (!cfg.interactive) {
					await runtime.session.bindExtensions({});
				}
			}

			const session = runtime.session;
			// Mode "on" keeps the built-ins declared, so the model can still call them directly. writeHandoff later
			// narrows the set to end_handoff, which deactivates codemode for the handoff too.
			session.setActiveToolsByName(session.getActiveToolNames().filter((name) => name !== HANDOFF_TOOL));
			if (cfg.codemode) session.setActiveToolsByName([...session.getActiveToolNames(), CODEMODE_TOOL]);

			const record = await runGeneration({
				cfg,
				session,
				generation: currentGen,
				state: currentState,
				budgetMs,
				sandbox,
				control,
				settingsManager,
				trustedSettings,
				hasExplicitJudge,
				liveTui,
				setInHandoff: (value) => { inHandoff = value; },
			});
			appendRecord(notebookPath, record);
			lineage.push(record);
			cfg.log(`[gen ${record.generation}] ended: ${record.endReason}${record.check ? `, check ${record.check.passed ? "PASSED" : "FAILED"}` : ""}${record.review ? `, review ${record.review.accepted ? "ACCEPTED" : "REJECTED"}` : ""}`);

			if (record.blocked) cfg.log(`[gen ${record.generation}] needs the operator: ${record.blocked.need}`);

			if (cfg.checkCommand) {
				if (record.check?.passed && (!hasExplicitJudge || record.review?.accepted)) {
					return { success: true, stopReason: "check_passed", generations: lineage };
				}
			} else if (record.endReason === "done" && record.review?.accepted) {
				// Without a grader, a `done` claim counts only once the reviewer accepted it.
				return { success: true, stopReason: "reviewed", generations: lineage };
			}
			// A fresh agent would hit the same wall. The operator fixes it, then resumes the run.
			if (record.endReason === "blocked") return { success: false, stopReason: "blocked", generations: lineage };
		}
	} finally {
		control.updateStatus({ phase: "done" });
		liveTui?.stop();
		if (runtime) await runtime.dispose();
	}
}

interface GenerationContext {
	cfg: HarnessConfig;
	session: AgentSession;
	generation: number;
	state: GenerationState;
	budgetMs: number;
	sandbox: ToolSandbox;
	control: RunControl;
	settingsManager: SettingsManager;
	trustedSettings: SettingsManager;
	hasExplicitJudge: boolean;
	liveTui?: LivePiTui;
	setInHandoff: (value: boolean) => void;
}

async function runGeneration(ctx: GenerationContext): Promise<GenerationRecord> {
	const { cfg, session, generation, state, budgetMs, sandbox, control, settingsManager, trustedSettings, hasExplicitJudge, liveTui, setInHandoff } = ctx;
	const startedAt = new Date().toISOString();
	const unsubscribe = liveTui ? undefined : session.subscribe((event) => logEvent(cfg.log, generation, event));

	// The generation timer aborts the agent wherever it is, mid-tool-call included.
	let endReason: EndReason | undefined;
	const ended = new AbortController(); // stops a check, review, or operator pause when time runs out
	const stop = (reason: EndReason) => {
		endReason ??= reason;
		ended.abort();
		void session.abort();
	};
	const timer = setTimeout(() => stop("timeout"), budgetMs);
	const onInterrupt = () => stop("interrupted");
	cfg.signal?.addEventListener("abort", onInterrupt, { once: true });

	let error: string | undefined;
	/** The check run at `done`. Reused after the handoff (which can't change files) unless the agent worked since. */
	let doneCheck: CheckResult | undefined;
	let review: Review | undefined;
	let pausedByEsc = false;

	const promptWork = async (prompt: string) => {
		doneCheck = undefined;
		pausedByEsc = false;
		liveTui?.consumePauseRequest();
		control.updateStatus({ phase: "working" });
		await session.prompt(prompt, { source: "extension", expandPromptTemplates: false });
		// Pi may resolve normally after a provider error. Inspect the terminal message,
		// not every historical error event: an SDK retry can have recovered successfully.
		if (!endReason) {
			error = terminalProviderError(session.messages);
			// In the live TUI, Esc aborts the active turn (mid-text or mid-tool) so the operator can type a correction.
			if (liveTui && !error && (liveTui.consumePauseRequest() || lastAssistantAborted(session.messages))) {
				pausedByEsc = true;
			}
		}
	};

	const runJudge = async (claim: string, signal: AbortSignal): Promise<Review | undefined> => {
		const judgeModel = cfg.judgeModel;
		const judgeThinkingLevel = cfg.judgeThinkingLevel ?? (judgeModel ? trustedSettings.getModelThinkingLevel(judgeModel.provider, judgeModel.id) : undefined);
		const modelInfo = judgeModel ? ` (${judgeModel.provider}/${judgeModel.id})` : "";
		cfg.log(`[gen ${generation}] reviewing the done claim${modelInfo}`);
		liveTui?.showStatus(`Reviewing completion claim${modelInfo}…`);
		const verdict = await reviewClaim({
			task: cfg.task, claim, agent: session, model: judgeModel, thinkingLevel: judgeThinkingLevel, rubric: cfg.judgePrompt,
			workspace: cfg.workspace, modelRuntime: cfg.modelRuntime, settingsManager, sandbox,
			signal, log: (line) => cfg.log(`[gen ${generation} review] ${line}`),
		});
		if (signal.aborted) return undefined;
		cfg.log(`[gen ${generation}] review ${verdict.accepted ? "ACCEPTED" : "REJECTED"}: ${oneLine(verdict.feedback, 200)}`);
		return verdict;
	};

	/** Verify a `done` claim with --check, the LLM judge, or both. Returns findings for the agent, or undefined if it holds. */
	const verifyDone = async (claim: string): Promise<string | undefined> => {
		control.updateStatus({ phase: "verifying" });
		if (cfg.checkCommand) {
			liveTui?.showStatus(`Running check: ${cfg.checkCommand}`);
			const result = await sandbox.command(cfg.checkCommand, ended.signal, CHECK_TIMEOUT_MS);
			if (endReason) return undefined; // cut off mid-check: the loop ends and the normal check runs after the handoff
			doneCheck = result;
			cfg.log(`[gen ${generation}] check at done: ${result.passed ? "PASSED" : "FAILED"}`);
			if (!result.passed) return `The check \`${cfg.checkCommand}\` failed. Output (tail):\n\`\`\`\n${result.output.slice(-1500)}\n\`\`\``;
			if (!hasExplicitJudge) return undefined;
		}
		const verdict = await runJudge(claim, ended.signal);
		if (endReason || !verdict) return undefined; // cut off mid-review: never record a verdict the reviewer didn't finish
		review = verdict;
		return verdict.accepted ? undefined : `A reviewer inspected the workspace and found:\n\n${verdict.feedback}`;
	};

	try {
		// Messages sent while the previous session wrapped up open this one.
		const held = control.take();
		control.attach(session);
		await promptWork(held ? withOperatorMessage(cfg.task, held) : cfg.task);
		// prompt() resolves whenever the model stops calling tools. Then, in order: an Esc pause waits for
		// operator input; a queued operator message is the next prompt (and reopens a finished session);
		// `blocked` ends the session; `done` is verified, and findings send the agent back to work;
		// otherwise the agent is nudged to continue a bounded number of times.
		for (let nudges = 0, rejections = 0, verified = false; !endReason && !error; ) {
			if (pausedByEsc) {
				pausedByEsc = false;
				state.doneClaim = state.blocked = undefined;
				if (verified) review = undefined;
				verified = false;
				nudges = 0;
				control.updateStatus({ phase: "paused" });
				liveTui?.showStatus("Paused — send a message to steer, or /continue to resume autonomously.");
				const next = await control.waitForInput(ended.signal);
				if (next.kind === "aborted" || endReason) break;
				if (next.kind === "message") await promptWork(next.text);
				else await promptWork(CONTINUE_PROMPT);
				continue;
			}
			const typed = control.take();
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
				if (findings === undefined) verified = true; // one more pass, so a message sent during verification still lands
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
		// Before the handoff prompt: from here on, operator messages wait for the next session.
		control.detach();
		clearTimeout(timer);
		cfg.signal?.removeEventListener("abort", onInterrupt);
	}
	endReason ??= error ? "error" : state.blocked ? "blocked" : state.doneClaim ? "done" : "stalled";

	control.updateStatus({ phase: "handoff" });
	setInHandoff(true);
	liveTui?.showStatus("Writing generation handoff…");
	let handoff: string;
	try { handoff = await writeHandoff(session, cfg.handoffMs); }
	finally {
		setInHandoff(false);
		unsubscribe?.();
	}
	// Persist the completed handoff even when the operator stops before checking.
	const check = doneCheck ?? (cfg.checkCommand && !cfg.signal?.aborted ? await sandbox.command(cfg.checkCommand, cfg.signal, CHECK_TIMEOUT_MS) : undefined);
	// When both --check and an explicit LLM judge are configured, a post-handoff check pass still needs the judge's verdict.
	if (hasExplicitJudge && check?.passed && !review && !cfg.signal?.aborted) {
		const postSignal = cfg.signal ?? new AbortController().signal;
		const postVerdict = await runJudge(state.doneClaim ?? (handoff || "(Generation ended after check passed.)"), postSignal);
		if (postVerdict) review = postVerdict;
	}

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
		await session.prompt(HANDOFF_PROMPT, { source: "extension", expandPromptTemplates: false });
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

function lastAssistantAborted(messages: readonly SessionMessage[]): boolean {
	const last = messages.findLast((message) => message.role === "assistant");
	return last?.role === "assistant" && last.stopReason === "aborted";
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
