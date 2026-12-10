/**
 * Upfront environment, workspace, binary, sandbox, and model checks.
 *
 * Shared by `arka doctor`, CLI launch (before creating a tmux session), and the dashboard so
 * missing prerequisites or invalid workspaces fail immediately with one actionable message instead
 * of dying silently inside a detached tmux pane or mid-run on the first search.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { getExaApiKey } from "./credentials.ts";
import { isInside, STATE_ROOT, workspaceStateDir } from "./state.ts";

export interface PreflightCheck {
	name: string;
	ok: boolean;
	detail: string;
	fix?: string;
	/** Optional capability (never blocks launching a run, shown as info in `/setup` and `doctor`). */
	optional?: boolean;
}

export interface WorkspaceValidationOptions {
	stateDir?: string;
	graderDir?: string;
	skillsDir?: string;
	arkaRoot?: string;
	home?: string;
}

export interface ValidatedWorkspace {
	workspace: string;
	stateDir: string;
	graderDir?: string;
	skillsDir?: string;
}

const DEFAULT_ARKA_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function isExecutableFile(filePath: string): boolean {
	try {
		if (!statSync(filePath).isFile()) return false;
		accessSync(filePath, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** Locate the first executable matching any of `names` across PATH and standard system directories. */
export function findBinary(names: readonly string[], env: NodeJS.ProcessEnv = process.env): string | undefined {
	const pathDirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
	const searchDirs = [...new Set([...pathDirs, "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin", "/bin"])];
	for (const name of names) {
		for (const dir of searchDirs) {
			const candidate = join(dir, name);
			if (isExecutableFile(candidate)) return candidate;
		}
	}
	return undefined;
}

export function findFdBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
	return findBinary(["fdfind", "fd"], env);
}

export function findRgBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
	return findBinary(["rg"], env);
}

function safeRealpath(p: string): string {
	try { return realpathSync(p); } catch { return resolve(p); }
}

/**
 * Validate that `workspace` (and optional `stateDir`, `graderDir`, `skillsDir`) is safe to use.
 * Catches `$HOME`, `/`, Arka's own installation directory, and state overlaps before tmux launch.
 */
export function validateWorkspace(workspaceInput: string, options: WorkspaceValidationOptions = {}): ValidatedWorkspace {
	const resolvedInput = resolve(workspaceInput);
	if (!statSync(resolvedInput, { throwIfNoEntry: false })?.isDirectory()) {
		throw new Error(`Workspace does not exist: ${resolvedInput}`);
	}
	const workspace = realpathSync(resolvedInput);
	const home = safeRealpath(options.home ?? homedir());
	const arkaRoot = safeRealpath(options.arkaRoot ?? DEFAULT_ARKA_ROOT);
	const stateDir = resolve(options.stateDir ?? workspaceStateDir(workspace));
	const canonicalStateDir = safeRealpath(stateDir);
	const canonicalStateRoot = safeRealpath(STATE_ROOT);

	if (workspace === "/") {
		throw new Error("Cannot use the filesystem root (/) as a workspace. Choose a project folder or pass --scratch.");
	}
	if (workspace === home) {
		throw new Error(
			`Cannot use your home directory (${workspace}) as a workspace — Arka's state and credentials live under it. ` +
				"Run from a project subfolder (e.g. ~/arka-work) or pass --scratch.",
		);
	}
	if (isInside(workspace, arkaRoot) || isInside(arkaRoot, workspace)) {
		throw new Error(`Workspace overlaps Arka's installation directory (${arkaRoot}). Choose another folder or pass --scratch.`);
	}
	if (isInside(workspace, canonicalStateDir) || isInside(canonicalStateDir, workspace)) {
		throw new Error(`Workspace overlaps harness state (${stateDir}). Choose another workspace or set --state-dir outside it.`);
	}
	if (!options.stateDir && (isInside(workspace, canonicalStateRoot) || isInside(canonicalStateRoot, workspace))) {
		throw new Error(`Workspace overlaps Arka's state root (${STATE_ROOT}). Choose a project folder or pass --scratch.`);
	}
	for (const protectedPath of ["/usr", "/etc", "/opt/arka"]) {
		if (existsSync(protectedPath)) {
			const canonicalProtected = safeRealpath(protectedPath);
			if (isInside(workspace, canonicalProtected) || isInside(canonicalProtected, workspace)) {
				throw new Error(`Workspace overlaps system path (${protectedPath}). Choose a project folder or pass --scratch.`);
			}
		}
	}

	let graderDir: string | undefined;
	if (options.graderDir) {
		const resolved = resolve(options.graderDir);
		if (!statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) {
			throw new Error(`--grader-dir is not a directory: ${resolved}`);
		}
		graderDir = realpathSync(resolved);
		if (isInside(workspace, graderDir) || isInside(graderDir, workspace) || isInside(graderDir, canonicalStateDir)) {
			throw new Error("graderDir must be separate from the workspace and harness state.");
		}
	}

	let skillsDir: string | undefined;
	if (options.skillsDir) {
		const resolved = resolve(options.skillsDir);
		if (!statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) {
			throw new Error(`--skills: not a directory: ${resolved}`);
		}
		skillsDir = realpathSync(resolved);
		if (isInside(workspace, skillsDir) || isInside(skillsDir, workspace) || isInside(skillsDir, canonicalStateDir)) {
			throw new Error("skillsDir must be separate from the workspace and harness state.");
		}
	}

	return { workspace, stateDir, graderDir, skillsDir };
}

/** Create a fresh scratch workspace directory under `~/arka-work/` (or `parentDir`). */
export function createScratchWorkspace(parentDir = join(homedir(), "arka-work"), now = new Date()): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
	const dir = join(resolve(parentDir), `run-${stamp}-${randomUUID().slice(0, 6)}`);
	mkdirSync(dir, { recursive: true });
	return realpathSync(dir);
}

/** Probe whether bubblewrap can actually create its namespaces on this host (catches Ubuntu 24.04 AppArmor blocks). */
export function probeBubblewrap(
	bwrapPath: string,
	network: "none" | "host" = "none",
	runner: typeof spawnSync = spawnSync,
): PreflightCheck {
	const args = ["--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL"];
	if (network === "host") args.push("--share-net");
	args.push("--ro-bind", "/usr", "/usr");
	for (const p of ["/bin", "/sbin", "/lib", "/lib64"]) {
		if (existsSync(p)) args.push("--ro-bind", p, p);
	}
	args.push("--proc", "/proc", "--dev", "/dev", "--", "/bin/sh", "-c", "true");
	const res = runner(bwrapPath, args, { encoding: "utf8", timeout: 5_000 });
	if (!res.error && res.status === 0) {
		return { name: "bubblewrap", ok: true, detail: `${bwrapPath} (namespace probe ok)` };
	}
	const rawErr = (res.error?.message || String(res.stderr ?? "")).trim().replace(/\s+/g, " ");
	const isAppArmorOrUserns = /RTM_NEWADDR|loopback|Operation not permitted|Creating new namespace failed|uid_map|Permission denied/i.test(rawErr);
	return {
		name: "bubblewrap",
		ok: false,
		detail: rawErr || `bwrap exited ${res.status}`,
		fix: isAppArmorOrUserns
			? "Ubuntu 24.04 AppArmor or container policy is blocking unprivileged user namespaces. Allow bwrap in AppArmor (or run: sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0), or pass --no-sandbox."
			: "Check that bubblewrap works on this host (bwrap --unshare-all --ro-bind / / true), or pass --no-sandbox.",
	};
}

export interface PrerequisiteOptions {
	sandbox: boolean;
	needsTmux: boolean;
	network?: "none" | "host";
	probeBwrap?: boolean;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	findBin?: (names: readonly string[]) => string | undefined;
	probeFn?: (bwrapPath: string, network: "none" | "host") => PreflightCheck;
}

/** Check all host prerequisites in one pass so missing pieces are reported together. */
export function checkPrerequisites(options: PrerequisiteOptions): PreflightCheck[] {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const lookup = options.findBin ?? ((names) => findBinary(names, env));
	const checks: PreflightCheck[] = [];

	if (options.sandbox) {
		if (platform !== "linux") {
			checks.push({
				name: "platform",
				ok: false,
				detail: `Sandboxed mode requires Linux with bubblewrap (found ${platform})`,
				fix: "Run on Linux, or pass --no-sandbox to run agent tools directly on this host.",
			});
		} else {
			checks.push({ name: "platform", ok: true, detail: "linux" });
			const bwrap = lookup(["bwrap"]);
			if (!bwrap) {
				checks.push({
					name: "bubblewrap",
					ok: false,
					detail: "bwrap not found",
					fix: "Install bubblewrap (sudo apt-get install -y bubblewrap), or pass --no-sandbox.",
				});
			} else if (options.probeBwrap !== false) {
				const probe = options.probeFn ?? probeBubblewrap;
				checks.push(probe(bwrap, options.network ?? "none"));
			} else {
				checks.push({ name: "bubblewrap", ok: true, detail: bwrap });
			}

			const flock = lookup(["flock"]);
			checks.push(flock
				? { name: "flock", ok: true, detail: flock }
				: { name: "flock", ok: false, detail: "flock not found", fix: "Install util-linux (provides /usr/bin/flock)." });
		}
	} else {
		checks.push({ name: "sandbox", ok: true, detail: `disabled (--no-sandbox on ${platform})` });
	}

	const fd = lookup(["fdfind", "fd"]);
	checks.push(fd
		? { name: "fd", ok: true, detail: fd }
		: {
			name: "fd",
			ok: false,
			detail: "neither fdfind nor fd found",
			fix: platform === "darwin" ? "Install fd (brew install fd)." : "Install fd-find (sudo apt-get install -y fd-find).",
		});

	const rg = lookup(["rg"]);
	checks.push(rg
		? { name: "ripgrep", ok: true, detail: rg }
		: {
			name: "ripgrep",
			ok: false,
			detail: "rg (ripgrep) not found",
			fix: platform === "darwin" ? "Install ripgrep (brew install ripgrep)." : "Install ripgrep (sudo apt-get install -y ripgrep).",
		});

	if (options.needsTmux) {
		const tmux = lookup(["tmux"]);
		checks.push(tmux
			? { name: "tmux", ok: true, detail: tmux }
			: {
				name: "tmux",
				ok: false,
				detail: "tmux not found",
				fix: platform === "darwin" ? "Install tmux (brew install tmux) or pass --foreground." : "Install tmux (sudo apt-get install -y tmux) or pass --foreground.",
			});
	}

	return checks;
}

/** Verify that either an explicit model/baseUrl was supplied or Pi has a configured default model. */
export function checkDefaultModelConfigured(options: {
	model?: string;
	baseUrl?: string;
	settings?: Pick<SettingsManager, "getDefaultProvider" | "getDefaultModel">;
}): PreflightCheck {
	if (options.model?.trim()) {
		return { name: "model", ok: true, detail: options.model.trim() };
	}
	if (options.baseUrl?.trim()) {
		return {
			name: "model",
			ok: false,
			detail: "--base-url requires --model <served model name>",
			fix: "Pass --model <served-model-name> alongside --base-url.",
		};
	}
	const settings = options.settings ?? SettingsManager.create(homedir(), getAgentDir(), { projectTrusted: false });
	const provider = settings.getDefaultProvider();
	const modelId = settings.getDefaultModel();
	if (provider && modelId) {
		return { name: "model", ok: true, detail: `${provider}/${modelId} (Pi default)` };
	}
	return {
		name: "model",
		ok: false,
		detail: "No model specified and no Pi default model is configured",
		fix: "Pass --model provider/id, pick one in /settings → Advanced settings → Model, or run `npx pi` to set a default.",
	};
}

/** Format failed preflight checks into one concise, actionable error message. */
export function formatPreflightFailures(checks: readonly PreflightCheck[]): string {
	const failed = checks.filter((c) => !c.ok);
	const lines = ["Arka cannot start because of missing prerequisites:"];
	for (const check of failed) {
		lines.push(`  ✗ ${check.name}: ${check.detail}`);
		if (check.fix) lines.push(`    → ${check.fix}`);
	}
	return lines.join("\n");
}

/** Format a full `arka doctor` / `/setup` checklist. */
export function formatDoctorReport(checks: readonly PreflightCheck[]): string {
	const lines: string[] = [];
	for (const check of checks) {
		const mark = check.ok ? "✓" : check.optional ? "○" : "✗";
		lines.push(`${mark} ${check.name}: ${check.detail}`);
		if (!check.ok && check.fix) lines.push(`  → ${check.fix}`);
	}
	return lines.join("\n");
}

/** Collect the full interactive setup/doctor checklist (prerequisites, model, workspace, optional web search). */
export function collectSetupChecks(options: {
	workspace: string;
	stateDir?: string;
	graderDir?: string;
	skillsDir?: string;
	sandbox: boolean;
	needsTmux: boolean;
	network?: "none" | "host";
	model?: string;
	baseUrl?: string;
	probeBwrap?: boolean;
	env?: NodeJS.ProcessEnv;
	settings?: Pick<SettingsManager, "getDefaultProvider" | "getDefaultModel">;
}): PreflightCheck[] {
	const checks: PreflightCheck[] = [
		...checkPrerequisites({
			sandbox: options.sandbox,
			needsTmux: options.needsTmux,
			network: options.network,
			probeBwrap: options.probeBwrap ?? true,
			env: options.env,
		}),
		checkDefaultModelConfigured({ model: options.model, baseUrl: options.baseUrl, settings: options.settings }),
	];
	try {
		const validated = validateWorkspace(options.workspace, {
			stateDir: options.stateDir,
			graderDir: options.graderDir,
			skillsDir: options.skillsDir,
		});
		checks.push({ name: "workspace", ok: true, detail: validated.workspace });
	} catch (error) {
		checks.push({
			name: "workspace",
			ok: false,
			detail: error instanceof Error ? error.message : String(error),
			fix: "Run from a project subfolder, pass -w DIR, or use --scratch / /scratch.",
		});
	}
	let exaReady = false;
	try { exaReady = Boolean(getExaApiKey(options.env)); } catch {}
	checks.push(exaReady
		? { name: "web search", ok: true, optional: true, detail: "Exa API key configured (optional)" }
		: {
			name: "web search",
			ok: false,
			optional: true,
			detail: "not configured (optional — only needed for --web-search / Deep research)",
			fix: "Save key in ~/.config/arka/exa-api-key (chmod 600) or export EXA_API_KEY.",
		});
	return checks;
}

/** Save a default provider/model into Pi's global settings (`~/.pi/agent/settings.json`). */
export async function saveDefaultPiModel(provider: string, modelId: string): Promise<void> {
	const settings = SettingsManager.create(homedir(), getAgentDir(), { projectTrusted: false });
	settings.setDefaultModelAndProvider(provider, modelId);
	await settings.flush();
}

/** Run workspace, prerequisite, and model checks upfront; throw a single actionable error if anything fails. */
export function assertLaunchReady(options: {
	workspace: string;
	stateDir?: string;
	graderDir?: string;
	skillsDir?: string;
	sandbox: boolean;
	needsTmux: boolean;
	network?: "none" | "host";
	model?: string;
	baseUrl?: string;
	probeBwrap?: boolean;
	settings?: Pick<SettingsManager, "getDefaultProvider" | "getDefaultModel">;
}): ValidatedWorkspace {
	const validated = validateWorkspace(options.workspace, {
		stateDir: options.stateDir,
		graderDir: options.graderDir,
		skillsDir: options.skillsDir,
	});
	const checks = [
		...checkPrerequisites({
			sandbox: options.sandbox,
			needsTmux: options.needsTmux,
			network: options.network,
			probeBwrap: options.probeBwrap,
		}),
		checkDefaultModelConfigured({ model: options.model, baseUrl: options.baseUrl, settings: options.settings }),
	];
	if (checks.some((c) => !c.ok)) {
		throw new Error(formatPreflightFailures(checks));
	}
	return validated;
}
