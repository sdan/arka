import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { foregroundArgs, launchInTmux, type LaunchPayload } from "../src/tmux.ts";

const task = "--literal 'quotes' \"double\" ; $(do-not-execute) `literal`\nsecond line";
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

test("selected workspace and task-file content become one noninteractive foreground task", () => {
	const args = foregroundArgs({ workspace: "/tmp/ws-alpha", "task-file": "original-task.md", "web-search": true, codemode: false, "gen-minutes": "3", check: "--literal-check-value" }, task);
	const parsed = parseArgs({ args, allowPositionals: true, options: {
		foreground: { type: "boolean" }, workspace: { type: "string" }, task: { type: "string" }, check: { type: "string" }, "web-search": { type: "boolean" }, "gen-minutes": { type: "string" },
	} });
	assert.deepEqual(parsed.positionals, [], "task text must not be reinterpreted as a command");
	assert.deepEqual({ ...parsed.values }, { foreground: true, workspace: "/tmp/ws-alpha", "web-search": true, "gen-minutes": "3", check: "--literal-check-value", task });
	assert.ok(!args.includes("--task-file"), "the child receives the already read content and must not prompt or reread the file");
	for (const literal of ["ui", "--help", "--task=literal", task]) {
		const child = parseArgs({ args: foregroundArgs({ "task-file": "task.md" }, literal), allowPositionals: true,
			options: { foreground: { type: "boolean" }, task: { type: "string" } } });
		assert.deepEqual(child.positionals, []);
		assert.equal(child.values.task, literal);
	}
});

test("tmux launch retains the pane and bootstrap consumes a private payload with the caller environment", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "arka-tmux-bootstrap-")));
	const entry = join(root, "fixture.mjs");
	const report = join(root, "observed.json");
	writeFileSync(entry, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(report)}, JSON.stringify({ argv: process.argv, cwd: process.cwd(), exa: process.env.EXA_API_KEY, caller: process.env.ARKA_CALLER_FIXTURE, stale: process.env.ARKA_STALE_FIXTURE, terminal: [process.env.TERM, process.env.TMUX, process.env.TMUX_PANE] }));\n`);
	const previous = { exa: process.env.EXA_API_KEY, caller: process.env.ARKA_CALLER_FIXTURE };
	process.env.EXA_API_KEY = "fixture-caller-key";
	process.env.ARKA_CALLER_FIXTURE = "fresh caller value";
	const calls: string[][] = [];
	let payloadFile = "";
	let observed: Record<string, any> | undefined;
	try {
		const argv = [entry, ...foregroundArgs({ workspace: root }, task)];
		const name = launchInTmux({ label: "project beta", cwd: root, argv }, (args) => {
			calls.push(args);
			if (args[0] === "new-session") return "%42";
			if (args[0] === "set-option") return "";
			assert.equal(args[0], "respawn-pane");
			payloadFile = args.at(-1)!;
			assert.equal(statSync(payloadFile).mode & 0o777, 0o600);
			assert.equal(statSync(dirname(payloadFile)).mode & 0o777, 0o700);
			const payload = JSON.parse(readFileSync(payloadFile, "utf8")) as LaunchPayload;
			assert.deepEqual(payload.argv, argv);
			assert.equal(payload.env.EXA_API_KEY, "fixture-caller-key");
			const child = spawnSync(args[6], args.slice(7), { encoding: "utf8", timeout: 15_000,
				env: { PATH: process.env.PATH, TERM: "tmux-256color", TMUX: "/fixture/socket,123,0", TMUX_PANE: "%42", EXA_API_KEY: "stale key", ARKA_STALE_FIXTURE: "must disappear" } });
			assert.equal(child.status, 0, child.stderr || child.error?.message || "bootstrap failed");
			observed = JSON.parse(readFileSync(report, "utf8"));
			return "";
		});
		assert.match(name, /^arka-project-beta-[a-f0-9]{8}$/);
		assert.deepEqual(calls.map((args) => args[0]), ["new-session", "set-option", "respawn-pane"]);
		assert.deepEqual(calls[1], ["set-option", "-p", "-t", "%42", "remain-on-exit", "on"]);
		assert.deepEqual(calls[2].slice(0, 6), ["respawn-pane", "-k", "-t", "%42", "-c", root]);
		assert.ok(calls.every((args) => !args.some((arg) => arg.includes(task) || arg.includes("fixture-caller-key"))), "task and credentials must not appear in tmux argv");
		assert.deepEqual(observed, { argv: [process.execPath, ...argv], cwd: root, exa: "fixture-caller-key", caller: "fresh caller value", terminal: ["tmux-256color", "/fixture/socket,123,0", "%42"] });
		assert.equal(existsSync(payloadFile), false);
		assert.equal(existsSync(dirname(payloadFile)), false);
	} finally {
		if (previous.exa === undefined) delete process.env.EXA_API_KEY; else process.env.EXA_API_KEY = previous.exa;
		if (previous.caller === undefined) delete process.env.ARKA_CALLER_FIXTURE; else process.env.ARKA_CALLER_FIXTURE = previous.caller;
		if (payloadFile) rmSync(dirname(payloadFile), { recursive: true, force: true });
		rmSync(root, { recursive: true, force: true });
	}
});

test("failed tmux launch removes its payload and only its own session", () => {
	const calls: string[][] = [];
	let payloadFile = "";
	assert.throws(() => launchInTmux({ label: "gamma", cwd: tmpdir(), argv: [cli, "--foreground", "fixture"] }, (args) => {
		calls.push(args);
		if (args[0] === "new-session") return "%7";
		if (args[0] === "respawn-pane") {
			payloadFile = args.at(-1)!;
			assert.ok(existsSync(payloadFile));
			throw new Error("fixture launch failure");
		}
		return "";
	}), /fixture launch failure/);
	const name = calls[0][calls[0].indexOf("-s") + 1];
	assert.deepEqual(calls.at(-1), ["kill-session", "-t", `=${name}`]);
	assert.equal(existsSync(dirname(payloadFile)), false);
});

test("CLI starts detached by default and hands off a task file without resolving a model (stubbed tmux)", { timeout: 30_000 }, () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "arka-tmux-cli-")));
	const workspace = join(root, "ws-alpha"), fakeBin = join(root, "bin");
	const report = join(root, "report.json"), printed = join(root, "printed.txt"), taskFile = join(root, "task instructions.md"), wrapper = join(root, "wrapper.mjs");
	mkdirSync(workspace);
	mkdirSync(fakeBin);
	for (const bin of ["fd", "rg", "tmux"]) {
		writeFileSync(join(fakeBin, bin), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	}
	writeFileSync(taskFile, task);
	writeFileSync(wrapper, `import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { syncBuiltinESMExports } from 'node:module';
cp.spawnSync = (command, args) => {
  if (command !== 'tmux') throw new Error('Unexpected fixture process: ' + command);
  if (args[0] === 'respawn-pane') {
    const file = args.at(-1); const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({ argv: payload.argv, cwd: payload.cwd, exa: payload.env.EXA_API_KEY }));
    fs.unlinkSync(file); fs.rmdirSync(path.dirname(file));
  }
  return { status: 0, stdout: args[0] === 'new-session' ? '%51\\n' : '', stderr: '' };
};
syncBuiltinESMExports();
console.log = (...args) => fs.appendFileSync(${JSON.stringify(printed)}, args.join(' ') + '\\n');
process.argv = [process.execPath, ${JSON.stringify(cli)}, '-w', ${JSON.stringify(workspace)}, '--no-sandbox', '--task-file', ${JSON.stringify(taskFile)}, '--model', 'invalid-fixture-model', '--web-search'];
await import(pathToFileURL(${JSON.stringify(cli)}).href);
`);
	try {
		const child = spawnSync(process.execPath, [wrapper], {
			cwd: root, encoding: "utf8", timeout: 25_000,
			env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, HOME: root, PI_CODING_AGENT_DIR: join(root, "agent"), EXA_API_KEY: "fixture-search-key" },
		});
		assert.equal(child.status, 0, child.stderr || child.error?.message || "CLI fixture failed");
		const output = readFileSync(printed, "utf8");
		assert.match(output, /Created tmux session: arka-ws-alpha-/);
		assert.match(output, /Attach \(live Pi TUI\): tmux attach -t arka-ws-alpha-/);
		assert.ok(!output.includes(task) && !output.includes("fixture-search-key"));
		const payload = JSON.parse(readFileSync(report, "utf8"));
		assert.equal(payload.cwd, root);
		assert.equal(payload.exa, "fixture-search-key");
		assert.equal(payload.argv[0], cli);
		assert.ok(payload.argv.includes("--foreground"));
		assert.ok(payload.argv.includes("--no-sandbox"));
		assert.ok(!payload.argv.includes("--task-file"));
		assert.ok(payload.argv.includes(`--workspace=${workspace}`));
		assert.equal(payload.argv.at(-1), `--task=${task}`);
	} finally { rmSync(root, { recursive: true, force: true }); }
});
