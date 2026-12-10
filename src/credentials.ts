import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Arka's private configuration folder. It is never mounted into the sandbox. */
export function configDir(env: NodeJS.ProcessEnv = process.env): string {
	return join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "arka");
}

const isMissing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";

/** Resolve the host-side search credential without loading files from a workspace. */
export function getExaApiKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const override = env.EXA_API_KEY?.trim();
	if (override) return override;
	try {
		return readFileSync(join(configDir(env), "exa-api-key"), "utf8").trim() || undefined;
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw error;
	}
}

/**
 * API keys you choose to give the agent: `agent-env/shared.env` holds `NAME=value` lines loaded for every run.
 * The values become environment variables for the agent's commands, so the agent can read and use them, and could
 * leak them over a network: put a key here only if you accept that. Keys Arka uses itself (exa-api-key) stay
 * outside the sandbox.
 */
export function loadAgentEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const values: Record<string, string> = {};
	const file = join(configDir(env), "agent-env", "shared.env");
	let text: string;
	try { text = readFileSync(file, "utf8"); }
	catch (error) { if (isMissing(error)) return values; throw error; }
	for (const [index, raw] of text.split("\n").entries()) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
		// Report the location only: the line itself may contain a secret.
		if (!match) throw new Error(`${file}:${index + 1}: expected NAME=value`);
		values[match[1]] = match[2].trim().replace(/^(["'])(.*)\1$/, "$2");
	}
	return values;
}
