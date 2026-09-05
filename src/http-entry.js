#!/usr/bin/env node
import { createHttpServer } from "./http.js";

/**
 * Hosted entry point.
 *
 * Unlike the stdio entry, stdout is free here -- there is no protocol stream on it -- so
 * logs go where a container runtime expects them.
 */
const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? "0.0.0.0";

const server = createHttpServer({ baseUrl: process.env.GOAL_API_BASE_URL });

server.listen(port, host, () => {
    console.log(`[goal-api-mcp] http listening on ${host}:${port}`);
});

// Drain in flight work rather than cutting it off: an MCP call may be mid-stream, and a
// hard exit shows the user a truncated answer rather than a restart.
for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
        console.log(`[goal-api-mcp] ${signal}, draining`);
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 10_000).unref();
    });
}
