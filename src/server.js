import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createClient } from "./client.js";
import { registerTools } from "./tools.js";
import { readFileSync } from "node:fs";

// Read from package.json so the version a client sees is the version installed.
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

export const SERVER_INFO = { name: "goal-api", version };

/**
 * Build the server.
 *
 * Split from the stdio entry point so tests can drive it over an in-memory transport
 * without spawning a process, and so a future HTTP transport reuses the same tool
 * registration rather than growing a second copy of it.
 */
export function buildServer({ apiKey, baseUrl, api, tenant } = {}) {
    const client = api ?? createClient({ apiKey, baseUrl });
    const server = new McpServer(SERVER_INFO, {
        instructions:
            "Football data from the GOAL API: fixtures, results, live scores, tables, squads, "
            + "odds and predictions.\n\n"
            + "Competitions and teams are referred to BY NAME — never invent an id. Names repeat "
            + "across countries (four clubs are called Arsenal FC, and several countries have a "
            + '"Premier League"), so pass the `country` argument whenever you know it. If a tool '
            + "reports an ambiguity, ask the user which one they meant rather than guessing.\n\n"
            + "Prefer get_match over fetching events, lineups and statistics separately."
    });
    registerTools(server, client, { tenant });
    return server;
}
