/**
 * `web_search`: Exa search as a harness tool (opt-in with --web-search).
 *
 * A tool rather than "curl the API from bash" so every query is a structured, logged tool call, and the
 * key stays in the harness process (cli.ts removes it from the environment the agent's bash inherits).
 * Results come back as title, URL, date, and query-relevant highlights: enough to decide what to read
 * next with bash (curl) without pasting whole pages into context.
 */
import { Type } from "typebox";
import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";

const EXA_SEARCH_URL = "https://api.exa.ai/search";
/** Per-result highlight budget. Five results at this size stay around 2K tokens. */
const HIGHLIGHT_CHARS = 1500;

interface ExaResult {
	title?: string | null;
	url: string;
	publishedDate?: string | null;
	highlights?: string[];
}

interface ExaResponse {
	requestId?: string;
	results?: ExaResult[];
	costDollars?: { total?: number };
}

export function webSearchExtension(apiKey: string): ExtensionFactory {
	const webSearch = defineTool({
		name: "web_search",
		label: "Advanced web search",
		description:
			"Search the web. Returns titles, URLs, publish dates, and the passages most relevant to the query. " +
			"Use a natural-language description of the page you want. To read a result in full, fetch its URL with bash.",
		parameters: Type.Object({
			query: Type.String({ description: "What to find, as a natural-language description." }),
			num_results: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: "Results to return (default 5)." })),
		}),
		async execute(_toolCallId, params, signal) {
			const response = await fetch(EXA_SEARCH_URL, {
				method: "POST",
				headers: { "x-api-key": apiKey, "content-type": "application/json" },
				body: JSON.stringify({
					query: params.query,
					type: "auto",
					numResults: params.num_results ?? 5,
					contents: { highlights: { maxCharacters: HIGHLIGHT_CHARS } },
				}),
				signal, // the generation timer's abort cancels an in-flight search
			});
			if (!response.ok) {
				// Actionable for the model: status plus Exa's own message (bad query, rate limit, quota).
				throw new Error(`Advanced web search failed with HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
			}
			const body = (await response.json()) as ExaResponse;
			const results = body.results ?? [];
			return {
				content: [{ type: "text", text: results.length ? results.map(formatResult).join("\n\n") : "No results." }],
				// Kept in the session transcript for auditing spend per generation.
				details: { requestId: body.requestId, costDollars: body.costDollars?.total },
			};
		},
	});

	return (pi) => {
		pi.registerTool(webSearch);
	};
}

function formatResult(result: ExaResult, index: number): string {
	const date = result.publishedDate ? ` (${result.publishedDate.slice(0, 10)})` : "";
	const highlights = (result.highlights ?? []).map((h) => `   > ${h.replace(/\s+/g, " ").trim()}`).join("\n");
	return `${index + 1}. ${result.title || "(untitled)"}\n   ${result.url}${date}${highlights ? `\n${highlights}` : ""}`;
}
