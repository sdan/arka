/** Runs only inside bubblewrap. Reuse Pi's tool implementations, including image reads and edit semantics. */
import { createCodingTools, createReadOnlyTools } from "@earendil-works/pi-coding-agent";

const tools = new Map([...createCodingTools(process.cwd()), ...createReadOnlyTools(process.cwd())].map((tool) => [tool.name, tool]));
const allowed = new Set(["read", "write", "edit", "bash", "grep", "find", "ls"]);
let input = "";
for await (const chunk of process.stdin) {
	input += chunk;
	if (input.length > 32 * 1024 * 1024) throw new Error("Tool request exceeds 32 MiB");
}
const request = JSON.parse(input) as { name: string; id: string; params: never };
if (!allowed.has(request.name)) throw new Error(`Unsupported sandbox tool: ${request.name}`);
const tool = tools.get(request.name);
if (!tool) throw new Error(`Unavailable sandbox tool: ${request.name}`);
try {
	const result = await tool.execute(request.id, request.params, undefined, (update) => {
		process.stdout.write(`${JSON.stringify({ type: "update", value: update })}\n`);
	});
	process.stdout.write(`${JSON.stringify({ type: "result", value: result })}\n`);
} catch (error) {
	process.stdout.write(`${JSON.stringify({ type: "error", message: error instanceof Error ? error.message : String(error) })}\n`);
	process.exitCode = 1;
}
