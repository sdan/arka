/** Consume the private launch payload, then run Arka in this process so Ctrl-C reaches it. */
import { readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { basename, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import type { LaunchPayload } from "./tmux.ts";

const payloadFile = process.argv[2];
if (!payloadFile || basename(payloadFile) !== "launch.json") throw new Error("Missing Arka launch payload");
const payload = JSON.parse(readFileSync(payloadFile, "utf8")) as LaunchPayload;
unlinkSync(payloadFile);
rmdirSync(dirname(payloadFile));
const terminal = { TERM: process.env.TERM, TMUX: process.env.TMUX, TMUX_PANE: process.env.TMUX_PANE };
for (const key of Object.keys(process.env)) delete process.env[key];
for (const [key, value] of Object.entries({ ...payload.env, ...terminal })) {
	if (value !== undefined) process.env[key] = value;
}
process.chdir(payload.cwd);
process.argv = [process.execPath, ...payload.argv];
await import(pathToFileURL(payload.argv[0]).href);
