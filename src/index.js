#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { buildServer } from "./server.js";

/**
 * stdio entry point.
 *
 * NOTHING MAY BE WRITTEN TO STDOUT except protocol frames — stdout *is* the transport,
 * and a stray console.log corrupts the JSON-RPC stream and takes the connection down
 * with a parse error that names nothing useful. Diagnostics go to stderr, which MCP
 * clients surface as server logs.
 */
async function main() {
    let server;
    try {
        server = buildServer();
    } catch (error) {
        // Configuration failures are the common first-run case, and the message has to
        // survive being read inside a client's log pane.
        process.stderr.write(`[goal-api-mcp] ${error.message}\n`);
        process.exit(1);
    }

    await server.connect(new StdioServerTransport());
    process.stderr.write("[goal-api-mcp] ready\n");
}

main().catch((error) => {
    process.stderr.write(`[goal-api-mcp] fatal: ${error?.stack ?? error}\n`);
    process.exit(1);
});
