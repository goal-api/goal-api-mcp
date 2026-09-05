import { createServer } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { buildServer } from "./server.js";

/**
 * The hosted transport: one URL, the customer's key in the Authorization header.
 *
 *   { "mcpServers": { "goal-api": {
 *       "url": "https://mcp.goal-api.com/mcp",
 *       "headers": { "Authorization": "Bearer gapi_..." } } } }
 *
 * MULTI-TENANCY IS THE WHOLE DIFFERENCE FROM STDIO. The local server reads one key from
 * its environment at startup and serves one person. This one serves everybody, and every
 * request may carry a different customer's key -- so nothing derived from a key may
 * outlive the request that carried it. A client built once at boot would serve every
 * customer's data from whichever key happened to start the process.
 *
 * Hence stateless mode and a server built per request. Registering fourteen tools is
 * object construction and costs microseconds; the expensive part -- name resolution --
 * is cached across requests and partitioned by tenant in resolver.js.
 */

const MAX_BODY_BYTES = 1024 * 1024;

/**
 * Identify the tenant without ever holding the key.
 *
 * The cache needs a stable per-customer partition and nothing else, so it gets a hash.
 * The key itself is never logged, never stored, and never used as a map key -- an
 * in-memory structure keyed by raw credentials is one heap dump away from being a
 * credential dump.
 */
function tenantOf(apiKey) {
    return createHash("sha256").update(apiKey).digest("hex").slice(0, 32);
}

function bearer(req) {
    const header = req.headers.authorization ?? req.headers.Authorization;
    if (!header) return null;
    const match = /^Bearer\s+(.+)$/i.exec(String(header).trim());
    return match ? match[1].trim() : null;
}

function json(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body)
    });
    res.end(body);
}

/** A JSON-RPC error, because an MCP client parses this -- a bare HTTP body confuses it. */
function rpcError(res, status, code, message) {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on("data", (chunk) => {
            size += chunk.length;
            // Bounded before buffering, not after: an unbounded read is a memory
            // exhaustion primitive on a shared host.
            //
            // PAUSE, do not destroy. Destroying here kills the socket before the 413 can
            // be written, so the client sees ECONNRESET -- a transport failure it cannot
            // distinguish from the server crashing, rather than the one-line error it
            // needs. The socket is closed after the response is flushed instead.
            if (size > MAX_BODY_BYTES) {
                req.pause();
                reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => {
            if (chunks.length === 0) return resolve(undefined);
            try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
            catch { reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 })); }
        });
        req.on("error", reject);
    });
}

const CORS = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    "access-control-allow-headers": "content-type, authorization, mcp-session-id, mcp-protocol-version",
    // Without this a browser-based client cannot read the session header at all.
    "access-control-expose-headers": "mcp-session-id"
};

export function createHttpServer({ baseUrl, logger = console } = {}) {
    return createServer(async (req, res) => {
        const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);

        if (req.method === "OPTIONS") {
            res.writeHead(204, CORS);
            res.end();
            return;
        }

        // Unauthenticated on purpose: a load balancer must be able to ask whether this
        // process is alive without holding a customer credential to do it.
        if (url.pathname === "/health") {
            return json(res, 200, { status: "ok", service: "goal-api-mcp", uptime: Math.floor(process.uptime()) });
        }

        if (url.pathname !== "/mcp") {
            return json(res, 404, { error: "Not found. The MCP endpoint is POST /mcp." });
        }

        const apiKey = bearer(req);
        if (!apiKey) {
            // 401 with WWW-Authenticate, so a client can tell "you forgot the header"
            // from "your key is wrong" -- they need different fixes from the user.
            res.writeHead(401, { ...CORS, "content-type": "application/json", "www-authenticate": 'Bearer realm="goal-api"' });
            res.end(JSON.stringify({
                jsonrpc: "2.0",
                error: {
                    code: -32001,
                    message: "Missing Authorization header. Add \"headers\": { \"Authorization\": \"Bearer <your GOAL API key>\" } "
                        + "to this server's entry in your MCP client config. Keys: https://goal-api.com/dashboard"
                },
                id: null
            }));
            return;
        }

        for (const [k, v] of Object.entries(CORS)) res.setHeader(k, v);

        const requestId = randomUUID();
        let server;
        let transport;
        try {
            const body = req.method === "POST" ? await readBody(req) : undefined;

            server = buildServer({ apiKey, baseUrl, tenant: tenantOf(apiKey) });
            transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

            // Torn down when the response closes, whether it completed or the client
            // hung up. Without this every dropped connection leaks a server and a
            // transport, and the process dies slowly under normal use.
            res.on("close", () => {
                transport?.close().catch(() => {});
                server?.close().catch(() => {});
            });

            await server.connect(transport);
            await transport.handleRequest(req, res, body);
        } catch (error) {
            // The key must never reach a log line, so only the request id and the
            // message are recorded. The id is what correlates a customer report with
            // a log entry without either side handling a credential.
            logger.error?.(`[goal-api-mcp] request ${requestId} failed: ${error?.message}`);
            if (!res.headersSent) {
                rpcError(res, error?.statusCode ?? 500, -32603, error?.message ?? "Internal error");
            }
            // Now that the client has its answer, stop reading whatever it is still
            // sending. Left alone, a rejected oversized upload keeps streaming into a
            // socket nobody is draining.
            if (!req.readableEnded) req.destroy();
            transport?.close().catch(() => {});
            server?.close().catch(() => {});
        }
    });
}
