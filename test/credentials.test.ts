import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { getExaApiKey, loadAgentEnv } from "../src/credentials.ts";

function fixture(t: TestContext) {
	const home = mkdtempSync(join(tmpdir(), "arka-credentials-"));
	const config = join(home, ".config", "arka");
	mkdirSync(config, { recursive: true, mode: 0o700 });
	t.after(() => rmSync(home, { recursive: true, force: true }));
	return { home, config, keyFile: join(config, "exa-api-key") };
}

test("saved search key works without exporting it; a nonblank environment key takes precedence", (t) => {
	const { home, keyFile } = fixture(t);
	writeFileSync(keyFile, "fixture-saved-key\n", { mode: 0o600 });
	assert.equal(getExaApiKey({ HOME: home }), "fixture-saved-key");
	assert.equal(getExaApiKey({ HOME: home, EXA_API_KEY: "  fixture-exported-key  " }), "fixture-exported-key");
	assert.equal(getExaApiKey({ HOME: home, EXA_API_KEY: "   " }), "fixture-saved-key");
});

test("XDG_CONFIG_HOME selects the caller's configuration directory", (t) => {
	const { home, keyFile } = fixture(t);
	writeFileSync(keyFile, "fixture-home-key", { mode: 0o600 });
	const xdg = join(home, "custom-config");
	mkdirSync(join(xdg, "arka"), { recursive: true });
	writeFileSync(join(xdg, "arka", "exa-api-key"), "fixture-xdg-key\n", { mode: 0o600 });
	assert.equal(getExaApiKey({ HOME: home, XDG_CONFIG_HOME: xdg }), "fixture-xdg-key");
});

test("missing or blank private keys do not load a workspace .env; other read errors remain visible", (t) => {
	const { home, keyFile } = fixture(t);
	writeFileSync(join(home, ".env"), "EXA_API_KEY=fixture-workspace-key\n");
	const previous = process.cwd();
	try {
		process.chdir(home);
		assert.equal(getExaApiKey({ HOME: home }), undefined);
		writeFileSync(keyFile, " \n\t", { mode: 0o600 });
		assert.equal(getExaApiKey({ HOME: home }), undefined);
		rmSync(keyFile);
		mkdirSync(keyFile);
		assert.throws(() => getExaApiKey({ HOME: home }), (error) => error instanceof Error && "code" in error && error.code === "EISDIR");
	} finally { process.chdir(previous); }
});

test("agent keys: shared.env is loaded for every run; malformed lines name only the location", (t) => {
	const { home, config } = fixture(t);
	assert.deepEqual(loadAgentEnv({ HOME: home }), {}, "no file means no keys");
	mkdirSync(join(config, "agent-env"), { mode: 0o700 });
	writeFileSync(join(config, "agent-env", "shared.env"), "# shared keys\nHF_TOKEN=hf-shared\nexport SERVICE_TOKEN=\"svc-shared\"\nQUOTED='with spaces'\n\n", { mode: 0o600 });
	assert.deepEqual(loadAgentEnv({ HOME: home }), { HF_TOKEN: "hf-shared", SERVICE_TOKEN: "svc-shared", QUOTED: "with spaces" });
	writeFileSync(join(config, "agent-env", "shared.env"), "not a key line with secret-value\n", { mode: 0o600 });
	assert.throws(() => loadAgentEnv({ HOME: home }), (error) => error instanceof Error && /shared\.env:1: expected NAME=value/.test(error.message) && !error.message.includes("secret-value"));
});
