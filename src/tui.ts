/** A small Pi terminal UI for configuring and watching autonomous Arka runs. */
import { statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Container, Editor, Input, ProcessTerminal, SelectList, Text, TuiMainScreen, matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth, type Component, type Focusable, type SelectItem, type Terminal } from "@earendil-works/pi-tui";
import { DEFAULT_LIMITS, resolveRunLimits } from "./limits.ts";
import { getExaApiKey } from "./credentials.ts";
import { listKnownModels, type ModelOption } from "./model.ts";
import { assertLaunchReady, collectSetupChecks, createScratchWorkspace, type PreflightCheck, saveDefaultPiModel, validateWorkspace } from "./preflight.ts";
import { applyRunPreset, listRecentPresets, listRunPresets, presetMatchesDraft, recordRecentPreset, saveRunPreset, type RunPreset } from "./presets.ts";
import { readRunResult, type RunResult } from "./run-result.ts";
import { attachArkaRun, captureArkaRun, foregroundArgs, launchInTmux, listArkaRuns, steerArkaRun, stopArkaRun, type ArkaRun } from "./tmux.ts";

export interface RunDraft {
	workspace: string;
	task: string;
	minutesPerGeneration: string;
	maxGenerations: string;
	totalMinutes: string;
	network: "none" | "host";
	webSearch: boolean;
	model: string;
	thinking: string;
	check: string;
	graderDir: string;
	baseUrl: string;
	context: string;
	stateDir: string;
	skills: string;
	codemode: boolean;
	judgeModel?: string;
	vision?: boolean;
	sandbox?: "bwrap" | "none";
}

export function createRunDraft(workspace: string = process.cwd()): RunDraft {
	return {
		workspace, task: "", minutesPerGeneration: String(DEFAULT_LIMITS.minutesPerGeneration), maxGenerations: String(DEFAULT_LIMITS.maxGenerations),
		totalMinutes: String(DEFAULT_LIMITS.totalMinutes), network: "none", webSearch: false, model: "", thinking: "",
		check: "", graderDir: "", baseUrl: "", context: "131072",
		stateDir: "", skills: "", codemode: false,
	};
}

const THINKING = ["", "off", "minimal", "low", "medium", "high", "xhigh", "max"];
const networkLabel = (value: RunDraft["network"]) => value === "host" ? "Host (Internet + LAN + localhost)" : "None (offline tools)";
const sandboxLabel = (value?: RunDraft["sandbox"]) => value === "none" ? "Host (--no-sandbox)" : "Bubblewrap (Linux)";
const directory = (path: string, label: string) => {
	if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${label} is not a directory: ${path}`);
};

/** Validate the form and hand it to the same CLI used by command-line runs. */
export function buildTuiLaunch(draft: RunDraft, env: NodeJS.ProcessEnv = process.env): Parameters<typeof launchInTmux>[0] {
	if (!draft.workspace.trim()) throw new Error("Enter a workspace directory before starting.");
	if (!draft.task.trim()) throw new Error("Enter a task before starting.");
	const workspace = resolve(draft.workspace.trim());
	directory(workspace, "Workspace");
	for (const [label, path] of [["Check directory", draft.graderDir], ["Skills directory", draft.skills]]) {
		if (path.trim()) directory(resolve(path.trim()), label);
	}
	validateWorkspace(workspace, {
		stateDir: draft.stateDir.trim() ? resolve(draft.stateDir.trim()) : undefined,
		graderDir: draft.graderDir.trim() ? resolve(draft.graderDir.trim()) : undefined,
		skillsDir: draft.skills.trim() ? resolve(draft.skills.trim()) : undefined,
	});
	resolveRunLimits(DEFAULT_LIMITS, {
		minutesPerGeneration: draft.minutesPerGeneration, maxGenerations: draft.maxGenerations, totalMinutes: draft.totalMinutes,
	});
	if (draft.webSearch && !getExaApiKey(env)) throw new Error("Advanced web search needs a key in ~/.config/arka/exa-api-key or EXA_API_KEY.");
	if (!THINKING.includes(draft.thinking)) throw new Error("Choose a supported thinking level.");
	if (draft.context.trim() && (!Number.isSafeInteger(Number(draft.context)) || Number(draft.context) <= 0)) throw new Error("Context size must be a positive integer.");
	if (draft.baseUrl.trim() && !draft.model.trim()) throw new Error("A custom server needs a model name.");
	if (!draft.baseUrl.trim() && draft.model.trim() && !draft.model.includes("/")) throw new Error("Use provider/model, or specify a custom server URL.");
	if (draft.judgeModel?.trim() && !draft.judgeModel.trim().includes("/")) throw new Error("Judge model must be provider/id.");
	const flags: Record<string, string | boolean> = {
		workspace,
		"gen-minutes": draft.minutesPerGeneration, "max-generations": draft.maxGenerations, "total-minutes": draft.totalMinutes,
		"sandbox-network": draft.network, "web-search": draft.webSearch, codemode: draft.codemode, check: draft.check,
		...(draft.vision ? { vision: true } : {}),
		...(draft.sandbox === "none" ? { "no-sandbox": true } : {}),
	};
	for (const [key, value] of [
		["model", draft.model], ["thinking", draft.thinking], ["judge-model", draft.judgeModel ?? ""],
		["grader-dir", draft.graderDir], ["base-url", draft.baseUrl],
		["context", draft.context], ["state-dir", draft.stateDir], ["skills", draft.skills],
	]) if (value.trim()) flags[key] = value.trim();
	return {
		label: basename(workspace), cwd: process.cwd(),
		argv: [fileURLToPath(new URL("./cli.ts", import.meta.url)), ...foregroundArgs(flags, draft.task)],
	};
}

export interface TuiServices {
	launch(options: Parameters<typeof launchInTmux>[0]): string;
	list(): ArkaRun[];
	attach(run: ArkaRun): void;
	stop(run: ArkaRun): void | Promise<void>;
	steer(run: ArkaRun, message: string): void | Promise<void>;
	capture(run: ArkaRun): string;
	preflight(draft: RunDraft): void;
	setupChecks(draft: RunDraft): PreflightCheck[];
	listModels(): Promise<ModelOption[]>;
	saveDefaultModel(provider: string, id: string): Promise<void>;
	createScratch(): string;
}

export interface ArkaTuiOptions {
	workspace?: string;
	terminal?: Terminal;
	initialScreen?: "home" | "setup";
	services?: Partial<TuiServices>;
}

/** Terminal and service injection keep UI tests independent of tmux and models. */
export async function openArkaTui(options: ArkaTuiOptions = {}): Promise<void> {
	const terminal = options.terminal ?? new ProcessTerminal();
	const tui = new TuiMainScreen(terminal);
	const root = new Container();
	const defaultPreflight = (current: RunDraft) => {
		if (options.services?.launch) return; // mocked launch in UI tests
		assertLaunchReady({
			workspace: resolve(current.workspace.trim()),
			stateDir: current.stateDir.trim() ? resolve(current.stateDir.trim()) : undefined,
			graderDir: current.graderDir.trim() ? resolve(current.graderDir.trim()) : undefined,
			skillsDir: current.skills.trim() ? resolve(current.skills.trim()) : undefined,
			sandbox: current.sandbox !== "none",
			needsTmux: true,
			network: current.network,
			model: current.model.trim() || undefined,
			baseUrl: current.baseUrl.trim() || undefined,
		});
	};
	const defaultSetupChecks = (current: RunDraft): PreflightCheck[] => collectSetupChecks({
		workspace: resolve(current.workspace.trim() || process.cwd()),
		stateDir: current.stateDir.trim() ? resolve(current.stateDir.trim()) : undefined,
		graderDir: current.graderDir.trim() ? resolve(current.graderDir.trim()) : undefined,
		skillsDir: current.skills.trim() ? resolve(current.skills.trim()) : undefined,
		sandbox: current.sandbox !== "none",
		needsTmux: true,
		network: current.network,
		model: current.model.trim() || undefined,
		baseUrl: current.baseUrl.trim() || undefined,
		probeBwrap: true,
	});
	const services: TuiServices = {
		launch: launchInTmux, list: listArkaRuns, attach: attachArkaRun, stop: stopArkaRun, steer: steerArkaRun, capture: captureArkaRun,
		preflight: defaultPreflight, setupChecks: defaultSetupChecks, listModels: listKnownModels,
		saveDefaultModel: saveDefaultPiModel, createScratch: () => createScratchWorkspace(),
		...options.services,
	};
	const style = (code: string) => (text: string) => process.env.NO_COLOR ? text : `\x1b[${code}m${text}\x1b[0m`;
	const color = {
		title: style("1;38;5;183"), accent: style("38;5;117"), selected: style("1;38;5;117"), metric: style("38;5;222"),
		muted: style("38;5;245"), success: style("38;5;114"), warning: style("38;5;215"), error: style("38;5;210"),
	};
	let draft = createRunDraft(options.workspace);
	let selectedPreset: RunPreset | undefined;
	let notice = "";
	const stopping = new Set<string>();
	const results = new Map<string, RunResult>();
	const theme = {
		selectedPrefix: color.selected, selectedText: color.selected,
		description: color.muted, scrollInfo: color.muted, noMatch: color.muted,
	};
	const networkStatus = () => draft.network === "host" ? color.warning(networkLabel("host")) : color.success(networkLabel("none"));
	const runStatus = (run: ArkaRun) => {
		if (run.kind === "exited") {
			// The outcome label is written by Arka itself (not the agent), so it is trusted; pane parsing is for older runs.
			if (run.exitCode === 0 && run.outcome === "check_passed") return color.success("Verified");
			if (run.exitCode === 0 && run.outcome === "reviewed") return color.success("Reviewed");
			const result = run.exitCode === 0 ? results.get(`${run.name}:${run.pane}`) : undefined;
			if (result) return result.kind === "claimed" ? color.warning("Claimed done") : color.success(result.kind === "verified" ? "Verified" : "Reviewed");
			// Unsolved runs exit 1 like crashes; the run's own label says which one it was.
			const ended = { blocked: "Blocked · needs you", time: "Out of time", max_generations: "Out of sessions", interrupted: "Stopped" } as const;
			if (run.exitCode === 1 && run.outcome && run.outcome in ended) return color.warning(ended[run.outcome as keyof typeof ended]);
			const label = `Exited (${run.exitCode ?? "unknown"})`;
			return run.exitCode === null || run.exitCode === 0 ? color.warning(label) : color.error(label);
		}
		return stopping.has(`${run.name}:${run.pane}`) ? color.warning("Stop requested") : color.accent("Running");
	};
	// Run list rows: "14:01  project" · "Running · session 2/4 · 37m · “task”". Runs without labels keep their tmux name.
	const pad = (n: number) => String(n).padStart(2, "0");
	const startLabel = (ms: number) => {
		const date = new Date(ms), time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
		return date.toDateString() === new Date().toDateString() ? time : `${date.toLocaleDateString("en-US", { month: "short", day: "numeric" })} ${time}`;
	};
	const duration = (ms: number) => {
		const minutes = Math.floor(ms / 60_000);
		return minutes < 1 ? "<1m" : minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
	};
	const runLabel = (run: ArkaRun) => run.startedAt ? `${startLabel(run.startedAt)}  ${run.name.replace(/^arka-|-[a-f0-9]{8}$/g, "")}` : run.name;
	const runSummary = (run: ArkaRun) => {
		const sessions = !run.generation ? undefined : run.kind === "running"
			? `session ${run.generation}${run.maxGenerations ? `/${run.maxGenerations}` : ""}`
			: `${run.generation} session${run.generation === 1 ? "" : "s"}`;
		const elapsed = run.startedAt ? duration((run.endedAt ?? Date.now()) - run.startedAt) : undefined;
		return [runStatus(run), sessions, elapsed, run.task && `“${run.task}”`].filter(Boolean).join(color.muted(" · "));
	};
	const runFacts = (run: ArkaRun) => [run.workspace, run.startedAt && `started ${startLabel(run.startedAt)}`,
		run.endedAt && `ended ${startLabel(run.endedAt)}`, run.task && `“${run.task}”`].filter(Boolean).join(" · ");
	const divider = (label = ""): Component => ({
		render: (width) => [color.muted(truncateToWidth(` ── ${label} ${"─".repeat(Math.max(0, width))}`, width, ""))],
		invalidate() {},
	});
	const frameInput = (input: Input, label: string): Component & Focusable => ({
		get focused() { return input.focused; },
		set focused(value: boolean) { input.focused = value; },
		handleInput(data) { input.handleInput(data); },
		render(width) {
			if (width < 6) return input.render(width);
			const heading = truncateToWidth(`─ ${label} `, width - 2, "");
			return [
				color.accent(`╭${heading}${"─".repeat(width - 2 - visibleWidth(heading))}╮`),
				...input.render(width - 4).map((line) => `${color.accent("│ ")}${line}${" ".repeat(Math.max(0, width - 4 - visibleWidth(line)))}${color.accent(" │")}`),
				color.accent(`╰${"─".repeat(width - 2)}╯`),
			];
		},
		handleMouse(event) {
			if (event.width < 6) return input.handleMouse(event);
			if (event.y !== 1 || event.x < 2 || event.x >= event.width - 2) return undefined;
			return input.handleMouse({ ...event, x: event.x - 2, y: 0, width: event.width - 4, height: 1 });
		},
		invalidate() { input.invalidate(); },
	});
	let finished = false;
	let watching: ReturnType<typeof setInterval> | undefined;
	const stopWatching = () => { if (watching) { clearInterval(watching); watching = undefined; } };
	return new Promise<void>((done, reject) => {
		const finish = () => { if (!finished) { finished = true; cleanup(); done(); } };
		tui.addChild(root);
		const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
		const screen = (title: string, component: Component, hint = "↑/↓ select · Enter open · Esc back · Ctrl-C exit UI") => {
			stopWatching();
			root.clear();
			const header = new Container();
			header.addChild(new Text(`${color.title("Arka")} ${color.muted("/")} ${color.accent(title)}`, 1, 1));
			if (notice) header.addChild(new Text(notice, 1, 0));
			header.addChild(divider());
			const footer = new Text(color.muted(hint), 1, 1);
			root.addChild(header);
			root.addChild(component);
			root.addChild(footer);
			tui.setFocus(component);
			tui.requestRender();
			return (width: number) => Math.max(1, terminal.rows - header.render(width).length - footer.render(width).length);
		};
		type Action = { label: string; description?: string; select: () => void };
		const item = (label: string, select: () => void, description?: string): Action => ({ label, select, description });
		const actionList = (actions: Action[], back: () => void, maxVisible = Math.max(3, Math.min(14, terminal.rows - 9))) => {
			const choices = new Map(actions.map((action, index) => [String(index), action]));
			const items: SelectItem[] = actions.map((action, index) => ({ value: String(index), label: action.label, description: action.description }));
			const list = new SelectList(items, maxVisible, theme);
			list.onSelect = ({ value }) => {
				try { choices.get(value)?.select(); } catch (error) { notice = color.error(errorText(error)); back(); }
			};
			list.onCancel = back;
			return list;
		};
		const menu = (title: string, actions: Action[], back: () => void) => screen(title, actionList(actions, back));
		type TextField = Exclude<keyof RunDraft, "network" | "webSearch" | "codemode" | "vision" | "sandbox">;
		const edit = (field: TextField, title: string, back: () => void, hint = "Enter save · Esc cancel · Ctrl-C exit UI") => {
			const input = new Input({ prompt: color.selected("› ") });
			input.setValue(draft[field] ?? "");
			input.handleInput("\x05"); // Cursor at the end of the existing value.
			input.onSubmit = (value) => { draft[field] = value; notice = ""; back(); };
			input.onEscape = back;
			screen(title, frameInput(input, title), hint);
			tui.setFocus(input);
		};
		const workspaceError = (path: string): string | undefined => {
			try { validateWorkspace(path, { stateDir: draft.stateDir.trim() || undefined }); return undefined; }
			catch (error) { return errorText(error); }
		};
		const useScratch = (back: () => void, thenLaunch = false) => {
			try {
				draft.workspace = services.createScratch();
				notice = color.success(`Created scratch workspace: ${draft.workspace}`);
				if (thenLaunch) startRun(back);
				else back();
			} catch (error) { notice = color.error(errorText(error)); back(); }
		};
		const chooseModel = (field: "model" | "judgeModel", title: string, back: () => void, persistDefault = false) => {
			screen(title, new Text(color.muted("Loading Pi models…"), 1, 0), "Esc cancel");
			void services.listModels().then((models) => {
				if (finished) return;
				const clearLabel = field === "judgeModel" ? "Same as worker (clear)" : "Pi default (clear)";
				const hasConfigured = models.some((m) => m.configured);
				let readyOnly = false;
				const search = new Input({ prompt: color.selected("› "), placeholder: "Type to filter (e.g. opus, sonnet, gpt, gemini)…", placeholderStyle: color.muted });
				const framedSearch = frameInput(search, "Filter models");
				let list!: SelectList;
				let choices = new Map<string, () => void>();
				const applySelectedModel = (ref: string) => {
					draft[field] = ref;
					if (persistDefault && field === "model" && ref.includes("/")) {
						const slash = ref.indexOf("/");
						const provider = ref.slice(0, slash), id = ref.slice(slash + 1);
						void services.saveDefaultModel(provider, id).then(() => {
							if (finished) return;
							notice = color.success(`Saved ${ref} as your default model.`);
							back();
						}, (error) => {
							if (finished) return;
							notice = color.warning(`Selected ${ref} for this run (could not save Pi default: ${errorText(error)}).`);
							back();
						});
						return;
					}
					notice = "";
					back();
				};

				const rebuildList = () => {
					const query = search.getValue().trim();
					const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
					const matched = models.filter((m) => {
						if (readyOnly && !m.configured) return false;
						if (!terms.length) return true;
						const hay = `${m.ref} ${m.name} ${m.configured ? "ready" : "auth"} ${m.vision ? "vision" : ""} ${m.reasoning ? "reasoning" : ""}`.toLowerCase();
						return terms.every((term) => hay.includes(term));
					});
					const actions: Action[] = [];
					if (!query) {
						actions.push(item("Type custom provider/id…", () => edit(field, title, back, "Enter save · Esc cancel · Use provider/id or served name with --base-url"), "Enter manually"));
						actions.push(item(clearLabel, () => { draft[field] = ""; notice = ""; back(); }));
					}
					for (const m of matched) {
						const tags = [m.configured ? "ready" : "needs auth", m.vision ? "vision" : undefined, m.reasoning ? "reasoning" : undefined].filter(Boolean).join(" · ");
						const currentMark = draft[field]?.trim() === m.ref ? " (current)" : "";
						actions.push(item(`${m.configured ? m.ref : color.muted(m.ref)}${currentMark}`, () => applySelectedModel(m.ref), tags));
					}
					if (query) {
						actions.push(item(`Use “${query}”`, () => applySelectedModel(query), "Use typed model ID"));
					}
					choices = new Map(actions.map((a, i) => [String(i), a.select]));
					const items: SelectItem[] = actions.map((a, i) => ({ value: String(i), label: a.label, description: a.description }));
					const maxVisible = Math.max(4, Math.min(12, terminal.rows - 13));
					list = new SelectList(items, maxVisible, theme, { minPrimaryColumnWidth: 34, maxPrimaryColumnWidth: 52 });
					list.onSelect = ({ value }) => { choices.get(value)?.(); };
					list.onCancel = back;
				};

				rebuildList();
				const status = new Text("", 1, 0);
				const updateStatus = () => {
					const scope = readyOnly ? color.success("Ready only") : "All models";
					const count = models.filter((m) => !readyOnly || m.configured).length;
					status.setText(`${color.muted("Showing")} ${scope} ${color.muted(`(${count})`)}  ${hasConfigured ? color.muted("· Tab toggle ready-only") : ""}`);
				};
				updateStatus();

				const picker: Component & Focusable = {
					get focused() { return search.focused; },
					set focused(v: boolean) { search.focused = v; },
					render(width) {
						return [...framedSearch.render(width), ...status.render(width), ...list.render(width)];
					},
					handleInput(data) {
						if (matchesKey(data, "escape")) { back(); return; }
						if (matchesKey(data, "up") || matchesKey(data, "down") || matchesKey(data, "pageUp") || matchesKey(data, "pageDown") || matchesKey(data, "enter") || matchesKey(data, "return")) {
							list.handleInput(data);
							tui.requestRender();
							return;
						}
						if (matchesKey(data, "tab") && hasConfigured) {
							readyOnly = !readyOnly;
							rebuildList();
							updateStatus();
							tui.requestRender();
							return;
						}
						const before = search.getValue();
						search.handleInput(data);
						if (search.getValue() !== before) {
							rebuildList();
						}
						tui.requestRender();
					},
					invalidate() { framedSearch.invalidate(); status.invalidate(); list.invalidate(); },
				};
				screen(title, picker, "Type to filter · ↑/↓ select · Enter choose · Tab ready-only · Esc back");
				tui.setFocus(picker);
			}, (error) => {
				if (finished) return;
				notice = color.warning(`Could not list models (${errorText(error)}); enter manually.`);
				edit(field, title, back, "Enter save · Esc cancel");
			});
		};
		function setup(back: () => void = home) {
			let checks: PreflightCheck[] = [];
			try { checks = services.setupChecks(draft); }
			catch (error) { checks = [{ name: "setup", ok: false, detail: errorText(error) }]; }

			const requiredFailures = checks.filter((c) => !c.ok && !c.optional);
			const allReady = requiredFailures.length === 0;
			const checklistLines: string[] = [
				allReady
					? color.success("✓ Everything required is set up — you're ready to run Arka.")
					: color.warning(`${requiredFailures.length === 1 ? "1 required item needs" : `${requiredFailures.length} required items need`} attention before starting a run:`),
				"",
			];
			for (const check of checks) {
				const mark = check.ok ? color.success("✓") : check.optional ? color.muted("○") : color.error("✗");
				const label = check.ok ? check.name : check.optional ? color.muted(check.name) : color.error(check.name);
				checklistLines.push(`${mark} ${label} ${color.muted("—")} ${check.detail}`);
				if (!check.ok && check.fix) {
					checklistLines.push(`  ${color.muted("→")} ${check.optional ? color.muted(check.fix) : check.fix}`);
				}
			}

			const actions: Action[] = [];
			const modelFailed = requiredFailures.some((c) => c.name === "model");
			const workspaceFailed = requiredFailures.some((c) => c.name === "workspace");
			const sandboxFailed = requiredFailures.some((c) => c.name === "platform" || c.name === "bubblewrap" || c.name === "flock");

			if (modelFailed) {
				actions.push(item(color.accent("Pick default model"), () => chooseModel("model", "Choose default model", () => setup(back), true), "Choose from Pi's registry and save as default"));
			}
			if (workspaceFailed) {
				actions.push(item(color.accent("Create scratch workspace"), () => useScratch(() => setup(back)), "Creates a fresh folder in ~/arka-work/"));
				actions.push(item("Enter workspace path…", () => edit("workspace", "Workspace directory", () => setup(back)), "Choose an existing project folder"));
			}
			if (sandboxFailed && draft.sandbox !== "none") {
				actions.push(item(color.warning("Use host tools (--no-sandbox)"), () => {
					draft.sandbox = "none";
					notice = color.warning("Switched this session to --no-sandbox (host tools without bubblewrap).");
					setup(back);
				}, "Run without bubblewrap (macOS / containers)"));
			}
			if (!modelFailed) {
				actions.push(item("Change default model", () => chooseModel("model", "Choose default model", () => setup(back), true), summary(draft.model, "Pi default")));
			}
			actions.push(item("Re-check setup", () => { notice = ""; setup(back); }, "Run all checks again"));
			actions.push(item(allReady ? color.success("Continue to dashboard") : "Back", () => { notice = ""; back(); }));

			const body = new Container();
			body.addChild(new Text(checklistLines.join("\n"), 1, 0));
			body.addChild(divider("Actions"));
			const list = actionList(actions, () => { notice = ""; back(); }, Math.min(8, actions.length));
			body.addChild(list);
			screen("Setup", body, "↑/↓ select · Enter run action · Esc back · Ctrl-C exit UI");
			tui.setFocus(list);
		}

		const summary = (value: string | undefined, fallback = "Not set") => (value ?? "").replace(/\s+/g, " ").trim() || fallback;
		const presetLabel = () => selectedPreset && presetMatchesDraft({ draft, preset: selectedPreset }) ? selectedPreset.name : "Custom";
		function selectDefaultPreset() {
			try { selectedPreset = listRunPresets().find((preset) => preset.kind === "builtin" && presetMatchesDraft({ draft, preset })); }
			catch (error) { selectedPreset = undefined; notice = color.error(errorText(error)); }
			const badWs = workspaceError(draft.workspace);
			if (badWs && !notice) {
				notice = color.warning(`${badWs} Use /scratch to create one or /workspace to choose a folder.`);
			} else if (!notice && (!options.services?.launch || options.services?.setupChecks)) {
				try {
					const missing = services.setupChecks(draft).filter((c) => !c.ok && !c.optional);
					if (missing.length) {
						notice = color.warning(`Setup check: ${missing.map((c) => c.name).join(", ")} need attention — run /setup.`);
					}
				} catch {}
			}
		}

		const commands: { name: string; description: string; run: () => void }[] = [
			{ name: "workspace", description: "Choose the workspace directory", run: () => edit("workspace", "Workspace directory", home) },
			{ name: "preset", description: "Load a run configuration", run: () => choosePreset(home) },
			{ name: "settings", description: "Change model, time limits, and tools", run: form },
			{ name: "runs", description: "Watch runs and read their results", run: runs },
			{ name: "setup", description: "Check prerequisites, model, and workspace", run: () => setup(home) },
			{ name: "model", description: "Pick the model from Pi's registry", run: () => chooseModel("model", "Model", home) },
			{ name: "scratch", description: "Create a fresh scratch workspace in ~/arka-work", run: () => useScratch(home) },
			{ name: "save", description: "Save this configuration as a preset", run: () => savePreset(home) },
			{ name: "start", description: "Run the last task again", run: () => startRun(home) },
			{ name: "help", description: "Show all commands", run: () => menu("Commands", commands.map((command) => item(`/${command.name}`, command.run, command.description)), home) },
			{ name: "quit", description: "Close the UI; background runs continue", run: finish },
		];
		const composer = new Editor(tui, { borderColor: color.accent, selectList: theme }, { paddingX: 1, autocompleteMaxVisible: 3 });
		composer.setAutocompleteProvider({
			triggerCharacters: ["/"],
			async getSuggestions(lines, cursorLine, cursorCol) {
				const prefix = lines[0]?.slice(0, cursorCol) ?? "";
				if (lines.length !== 1 || cursorLine !== 0 || cursorCol !== lines[0].length || !/^\/[a-z]*$/.test(prefix)) return null;
				const items = commands.filter((command) => `/${command.name}`.startsWith(prefix))
					.map((command) => ({ value: `/${command.name}`, label: `/${command.name}`, description: command.description }));
				return items.length ? { items, prefix } : null;
			},
			applyCompletion(lines, cursorLine, cursorCol, completion, prefix) {
				if (lines.length !== 1 || cursorLine !== 0 || cursorCol !== lines[0].length || lines[0] !== prefix) {
					return { lines, cursorLine, cursorCol };
				}
				const text = `${completion.value} `;
				return { lines: [text], cursorLine: 0, cursorCol: text.length };
			},
			shouldTriggerFileCompletion: () => false,
		});
		composer.onSubmit = (value) => {
			const text = value.trim();
			if (!text) return;
			const command = commands.find((command) => `/${command.name}` === text);
			if (command) { command.run(); return; }
			if (text.startsWith("/")) {
				notice = color.warning(`Unknown command: ${text}. Type / to see commands.`);
				composer.setText(value); home(); return;
			}
			composer.addToHistory(value);
			draft.task = value;
			startRun(() => { composer.setText(value); home(); });
		};

		function home() {
			stopWatching();
			root.clear();
			const content = new Container();
			content.addChild(new Text(`${color.title("Arka")}  ${color.muted("autonomous agent harness")}`, 1, 1));
			content.addChild(divider("Next run"));
			const wsInvalid = Boolean(workspaceError(draft.workspace));
			content.addChild(new Text(`${color.muted("Workspace")} ${(wsInvalid ? color.warning : color.accent)(summary(draft.workspace))}    ${color.muted("Preset")} ${color.metric(presetLabel())}`, 1, 0));
			content.addChild(new Text(`${color.muted("Sessions")} ${color.metric(`${draft.maxGenerations} × ${draft.minutesPerGeneration} min`)}    ${color.muted("Budget")} ${color.metric(`${draft.totalMinutes} min`)}`, 1, 0));
			content.addChild(new Text(`${color.muted("Network")} ${networkStatus()}${draft.sandbox === "none" ? `  ${color.muted("· Sandbox")} ${color.warning("Off (--no-sandbox)")}` : ""}`, 1, 0));
			content.addChild(new Text(`${color.muted("Advanced web search")} ${draft.webSearch ? color.success("On") : color.muted("Off")}  ${color.muted("· Codemode")} ${draft.codemode ? color.success("On") : color.muted("Off")}  ${color.muted("· Check")} ${draft.check.trim() ? color.success("On") : color.muted("None")}`, 1, 0));
			content.addChild(new Text(`${color.muted("Model")} ${summary(draft.model, "Pi default")}  ${color.muted("· Thinking")} ${color.metric(summary(draft.thinking, "Pi default"))}${draft.judgeModel?.trim() ? `  ${color.muted("· Judge")} ${summary(draft.judgeModel)}` : ""}`, 1, 0));
			if (notice) content.addChild(new Text(notice, 1, 1));
			const footer = new Container();
			footer.addChild(new Text(color.accent("Task for a new run"), 1, 0));
			footer.addChild(composer);
			footer.addChild({
				render: (width) => new Text(color.muted(composer.isShowingAutocomplete()
					? "↑/↓ choose · Tab completes · Enter opens · Esc dismisses"
					: composer.getText().startsWith("/") ? "Enter opens command · Tab completes · Ctrl-U clears"
						: "Enter runs task · Alt+Enter newline · ↑/↓ task history"), 1, 0).render(width),
				invalidate() {},
			});
			footer.addChild(new Text(color.muted("Type / for commands · Ctrl-C closes UI; runs continue"), 1, 0));
			root.addChild({
				render(width) {
					const bottom = footer.render(width);
					const room = Math.max(0, terminal.rows - bottom.length);
					const top = content.render(width).slice(0, room);
					return [...top, ...Array.from({ length: room - top.length }, () => ""), ...bottom];
				},
				invalidate() { content.invalidate(); footer.invalidate(); },
			});
			tui.setFocus(composer);
			tui.requestRender();
		}

		function choosePreset(back: () => void) {
			try {
				const presets = listRunPresets();
				menu("Presets", [...presets.map((preset) => {
					const configured = applyRunPreset({ draft, preset });
					const description = `${configured.maxGenerations} × ${configured.minutesPerGeneration} min · ${configured.totalMinutes} min budget`;
					return item(preset.name, () => {
						draft = applyRunPreset({ draft, preset }); selectedPreset = preset;
						notice = color.success(`Loaded ${preset.name}.`); back();
					}, description);
				}), ...listRecentPresets().map((preset) => {
					// The label column is narrow: session size there, the rest of the name beside it.
					const [size, ...rest] = preset.name.split(" · ");
					return item(`Recent: ${size}`, () => {
						draft = applyRunPreset({ draft, preset }); selectedPreset = preset;
						notice = color.success("Loaded a recent configuration. /save gives it a name."); back();
					}, [...rest, `used ${startLabel(Date.parse(preset.usedAt))}`, preset.task && `“${preset.task}”`].filter(Boolean).join(" · "));
				}),
				item("Save current configuration", () => savePreset(back)), item("Back", back)], back);
			} catch (error) { notice = color.error(errorText(error)); back(); }
		}

		function savePreset(back: () => void) {
			const input = new Input({ prompt: color.selected("› "), placeholder: "Preset name", placeholderStyle: color.muted });
			const show = () => {
				screen("Save preset", frameInput(input, "Preset name"), "Configuration only; workspace and task stay separate · Enter save · Esc cancel");
				tui.setFocus(input);
			};
			input.onSubmit = (name) => {
				try {
					saveRunPreset({ name, draft });
					selectedPreset = listRunPresets().find((preset) => preset.kind === "saved" && preset.name === name.trim());
					notice = color.success(`Saved ${name.trim()}. Use /preset to load it.`); back();
				} catch (error) { notice = color.error(errorText(error)); show(); }
			};
			input.onEscape = back;
			show();
		}

		function startRun(back: () => void) {
			const badWs = workspaceError(draft.workspace);
			if (badWs) {
				notice = color.warning(badWs);
				menu("Choose a workspace", [
					item(color.success("Use scratch workspace & start"), () => useScratch(back, true), "Creates a fresh folder in ~/arka-work/"),
					item("Enter workspace path…", () => edit("workspace", "Workspace directory", back), "Choose an existing project directory"),
					item("Back", back),
				], back);
				return;
			}
			try {
				const launch = buildTuiLaunch(draft);
				services.preflight(draft);
				const name = services.launch(launch);
				// Offered later under /preset → Recent. A convenience, so failing to save it never affects the run.
				try { recordRecentPreset({ draft }); } catch {}
				notice = color.success(`Created ${name}. Open it to inspect progress or startup errors.`); runs();
			}
			catch (error) { notice = color.error(errorText(error)); back(); }
		}

		function form() {
			menu("Configure a run", [
				item("Workspace", () => edit("workspace", "Workspace directory", form), summary(draft.workspace)), item("Preset", () => choosePreset(form), color.metric(presetLabel())),
				item("Task", () => edit("task", "Task", form), summary(draft.task)),
				item("Minutes per session", () => edit("minutesPerGeneration", "Minutes per session", form), draft.minutesPerGeneration),
				item("Maximum sessions", () => edit("maxGenerations", "Maximum sessions", form), draft.maxGenerations),
				item("Total run budget (minutes)", () => edit("totalMinutes", "Total run budget (minutes)", form), draft.totalMinutes),
				item("Tool network", () => menu("Tool network", [
					item(networkLabel("none"), () => { draft.network = "none"; notice = ""; form(); }, "Work with workspace files without network access"),
					item(color.warning(networkLabel("host")), () => { draft.network = "host"; notice = ""; form(); }, "Use this computer's network (unrestricted host network access)"),
				], form), networkStatus()),
				item("Advanced web search", () => { draft.webSearch = !draft.webSearch; notice = ""; form(); }, draft.webSearch ? color.accent("On") : color.muted("Off")),
				item("Advanced settings", advanced, "Model, thinking, check, paths"),
				item("Save as preset", () => savePreset(form), "Name this configuration"),
				item(color.success("Start in tmux"), () => startRun(form), "Return here while the run works"), item("Back", home),
			], home);
		}

		function advanced() {
			const fields: [TextField, string, string?][] = [
				["model", "Model", "Pi default"], ["thinking", "Thinking", "Pi default"], ["judgeModel", "Judge model", "Same as worker"],
				["check", "Success check command", "None"], ["graderDir", "Check directory", "None"],
				["baseUrl", "Custom server URL", "None"], ["context", "Custom server context size", "131072"],
				["stateDir", "State directory", "Workspace default"], ["skills", "Extra skills directory", "Built-in PRO-LONG only"],
			];
			menu("Advanced settings", [...fields.map(([key, label, fallback]) => item(label, () => {
				if (key === "model" || key === "judgeModel") {
					chooseModel(key, label, advanced);
				} else if (key === "thinking") {
					menu("Thinking level", THINKING.map((level) => item(level || "Pi default", () => {
						draft.thinking = level; notice = ""; advanced();
					})), advanced);
				} else edit(key, label, advanced, "Enter save · Esc cancel · Optional values may be blank");
			}, summary(draft[key], fallback))),
				item("Custom server vision", () => { draft.vision = !draft.vision; notice = ""; advanced(); }, draft.vision ? "On" : "Off"),
				item("Sandbox", () => { draft.sandbox = draft.sandbox === "none" ? "bwrap" : "none"; notice = ""; advanced(); }, draft.sandbox === "none" ? color.warning(sandboxLabel("none")) : sandboxLabel("bwrap")),
				item("Codemode", () => { draft.codemode = !draft.codemode; notice = ""; advanced(); }, draft.codemode ? "On" : "Off"),
				item("Back", form),
			], form);
		}

		function runs() {
			let current: ArkaRun[] = [];
			try { current = services.list(); } catch (error) { notice = color.error(errorText(error)); }
			for (const run of current) {
				if (run.kind !== "exited" || run.exitCode !== 0) continue;
				try { rememberResult(run, services.capture(run)); } catch { results.delete(`${run.name}:${run.pane}`); }
			}
			current.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0)); // newest first
			menu("Runs", [...current.map((run) => item(runLabel(run), () => runActions(run), runSummary(run))),
				item("Refresh", runs, current.length ? undefined : "No Arka runs found"), item("Back", home)], home);
		}

		function rememberResult(run: ArkaRun, output: string) {
			const key = `${run.name}:${run.pane}`;
			const result = run.kind === "exited" && run.exitCode === 0 ? readRunResult(output) : undefined;
			if (result) results.set(key, result); else results.delete(key);
		}

		function runActions(run: ArkaRun) {
			notice = "";
			const stopKey = `${run.name}:${run.pane}`;
			const output = new Text("", 1, 0);
			if (run.kind === "exited") {
				try {
					const captured = services.capture(run);
					rememberResult(run, captured);
					output.setText(stripTerminalSequences(captured) || "(No output recorded)");
				} catch (error) { results.delete(stopKey); output.setText(color.error(errorText(error))); }
			}
			const result = run.kind === "exited" && run.exitCode === 0 ? results.get(stopKey) : undefined;
			if (result) output.setText(`${color.accent("Agent summary")}\n${result.summary}`);
			const list = actionList([
				item("Watch in tmux", () => {
					stopWatching(); tui.stop();
					try { services.attach(run); notice = color.muted("Returned from tmux."); }
					catch (error) { notice = color.error(errorText(error)); }
					finally { if (!finished) tui.start(); }
					if (!finished) runs();
				}, "Open live Pi TUI · Enter steers · /detach or Ctrl-b d leaves it running"),
				...(result ? [item("Full summary", () => fullSummary(run, result), "Scroll through the complete message")] : []),
				...(run.kind === "running" && !stopping.has(stopKey) ? [item("Steer", () => steer(run), "Send the agent a message")] : []),
				...(run.kind === "running" && !stopping.has(stopKey) ? [item(color.warning("Stop gracefully"), () => {
					const onOk = () => { if (!finished) { stopping.add(stopKey); notice = color.warning("Stop requested. Arka may need time to write its handoff."); runs(); } };
					const onErr = (error: unknown) => { if (!finished) { notice = color.error(errorText(error)); runs(); } };
					const pending = services.stop(run);
					if (pending instanceof Promise) void pending.then(onOk, onErr);
					else onOk();
				}, "Write a handoff, then stop")] : []), item("Back", runs),
			], runs, 4);
			const detail = result ? { verified: "Checker passed", reviewed: "Reviewer accepted · no checker", claimed: "No independent checker" }[result.kind]
				: run.kind === "exited" ? "Summary unavailable · recorded output" : "Read-only run output · refreshes every 2 seconds";
			const facts = runFacts(run);
			const status = new Text(`${runStatus(run)} ${color.muted(`· ${detail}`)}${facts ? `\n${color.muted(facts)}` : ""}`, 1, 0);
			let availableRows = (_width: number) => terminal.rows;
			const body: Component = {
				render(width) {
					const header = status.render(width), actions = list.render(width);
					const room = Math.max(0, availableRows(width) - header.length - actions.length);
					const lines = output.render(width);
					const visible = room === 0 ? [] : result
						? lines.length > room ? [...lines.slice(0, room - 1), color.muted(truncateToWidth(" … Open Full summary to read more", width))] : lines
						: lines.slice(-room);
					return [...header, ...visible, ...actions];
				},
				invalidate() { status.invalidate(); output.invalidate(); list.invalidate(); },
			};
			availableRows = screen(run.name, body);
			tui.setFocus(list);
			const refresh = () => {
				if (finished) return;
				try {
					const current = services.list().find((candidate) => candidate.name === run.name && candidate.pane === run.pane);
					if (!current) { notice = color.warning("This run is no longer available."); runs(); return; }
					if (current.kind !== run.kind) { runActions(current); return; }
					output.setText(stripTerminalSequences(services.capture(current)) || "(No output yet)");
				} catch (error) { output.setText(color.error(errorText(error))); }
				tui.requestRender();
			};
			if (run.kind === "running") { watching = setInterval(refresh, 2000); refresh(); }
		}

		/** Send a steer message via the run's control socket without attaching to tmux. */
		function steer(run: ArkaRun) {
			const input = new Input({ prompt: color.selected("› "), placeholder: "Message to the agent", placeholderStyle: color.muted });
			const show = () => {
				screen(`Steer ${run.name}`, frameInput(input, "Message"), "Read after the agent's current step · Enter send · Esc cancel");
				tui.setFocus(input);
			};
			input.onSubmit = (message) => {
				const onOk = () => { if (!finished) runActions(run); };
				const onErr = (error: unknown) => { if (!finished) { notice = color.error(errorText(error)); show(); } };
				try {
					const pending = services.steer(run, message);
					if (pending instanceof Promise) void pending.then(onOk, onErr);
					else onOk();
				} catch (error) { onErr(error); }
			};
			input.onEscape = () => runActions(run);
			show();
		}

		function fullSummary(run: ArkaRun, result: RunResult) {
			const text = new Text(result.summary, 1, 0);
			const status = new Text(`${runStatus(run)} ${color.muted("· Agent summary")}`, 1, 0);
			let offset = 0, pageSize = 1, total = 1;
			let availableRows = (_width: number) => terminal.rows;
			const page: Component = {
				render(width) {
					const lines = text.render(width);
					const heading = status.render(width);
					total = lines.length;
					pageSize = Math.max(1, availableRows(width) - heading.length - 1);
					offset = Math.max(0, Math.min(offset, total - pageSize));
					return [...heading, ...lines.slice(offset, offset + pageSize), color.muted(truncateToWidth(` ${offset + 1}–${Math.min(total, offset + pageSize)} of ${total} lines`, width))];
				},
				handleInput(data) {
					if (matchesKey(data, "escape")) { runActions(run); return; }
					if (matchesKey(data, "up")) offset--;
					else if (matchesKey(data, "down")) offset++;
					else if (matchesKey(data, "pageUp")) offset -= pageSize;
					else if (matchesKey(data, "pageDown")) offset += pageSize;
					else if (matchesKey(data, "home")) offset = 0;
					else if (matchesKey(data, "end")) offset = total - pageSize;
					tui.requestRender();
				},
				invalidate() { text.invalidate(); status.invalidate(); },
			};
			availableRows = screen(`${run.name} / Summary`, page, "↑/↓ scroll · PgUp/PgDn page · Home/End · Esc back");
		}

		const removeInput = tui.addInputListener((data) => {
			if (finished) return { consume: true };
			if (matchesKey(data, "ctrl+c")) { finish(); return { consume: true }; }
			return undefined;
		});
		process.once("SIGTERM", finish);
		function cleanup() { stopWatching(); removeInput(); process.removeListener("SIGTERM", finish); tui.stop(); }
		try {
			selectDefaultPreset();
			if (options.initialScreen === "setup") setup(home);
			else home();
			tui.start();
		} catch (error) { cleanup(); reject(error); }
	});
}
