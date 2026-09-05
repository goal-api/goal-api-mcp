import { test, skip, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHttpServer } from "../src/http.js";

/**
 * The hosted server driven by real MCP clients over real HTTP, against production.
 *
 * The isolation test is the one that earns its keep: the stdio server serves one person
 * and cannot mix tenants, this one serves everybody from a single process, and a client
 * built once at boot would answer every customer from whichever key started it.
 */
const LIVE = process.env.GOAL_MCP_LIVE === "1" && process.env.GOAL_API_KEY;
const maybe = LIVE ? test : skip;

let server;
let base;

before(async () => {
    if (!LIVE) return;
    server = createHttpServer({ logger: { error() {} } });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}/mcp`;
});

after(async () => {
    if (!server) return;
    // server.close() only stops NEW connections; it then waits for existing ones to end,
    // and fetch/undici keeps them alive. Without this the file passes its tests and then
    // sits until the runner's timeout, reporting a failure that is purely the harness.
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
});

async function connect(apiKey) {
    const transport = new StreamableHTTPClientTransport(new URL(base), {
        requestInit: { headers: { Authorization: `Bearer ${apiKey}` } }
    });
    const client = new Client({ name: "http-test", version: "0.0.1" });
    await client.connect(transport);
    return { client, transport };
}

const textOf = (r) => r.content.map((c) => c.text).join("\n");

maybe("a client connects over HTTP with the key in the header", async () => {
    const { client, transport } = await connect(process.env.GOAL_API_KEY);
    const { tools } = await client.listTools();
    assert.equal(tools.length, 14, `expected the full surface, got ${tools.length}`);
    await client.close(); await transport.close();
});

maybe("a real question resolves end to end over HTTP", async () => {
    const { client, transport } = await connect(process.env.GOAL_API_KEY);
    const res = await client.callTool({
        name: "get_standings",
        arguments: { competition: "Premier League", country: "England" }
    });
    const body = JSON.parse(textOf(res));
    assert.ok(body.table.length >= 10, "expected a real table over HTTP");
    assert.equal(typeof body.table[0].points, "number");
    await client.close(); await transport.close();
});

maybe("get_coverage works WITHOUT a valid key, because /public/* is unauthenticated", async () => {
    // Deliberate upstream behaviour, not a hole: status and coverage sit outside the
    // gateway's auth middleware so a status page stays readable during the outage it
    // exists to report. Asserted so nobody 'fixes' it into requiring a key.
    const { client, transport } = await connect("gapi_definitely_not_a_real_key");
    const res = await client.callTool({ name: "get_coverage", arguments: {} });
    assert.ok(Number(JSON.parse(textOf(res)).leagues) > 100);
    await client.close(); await transport.close();
});

maybe("a bad key IS rejected on an authenticated tool", async () => {
    const { client, transport } = await connect("gapi_definitely_not_a_real_key");
    const res = await client.callTool({ name: "find_team", arguments: { name: "Arsenal", country: "England" } });
    assert.match(textOf(res), /GOAL_API_KEY|rejected the API key/);
    await client.close(); await transport.close();
});

maybe("two tenants on one process do not share a cache partition", async () => {
    // The multi-tenancy property, asserted rather than assumed. Both clients ask the
    // same question through the same process; each must resolve through its own
    // partition, so neither can be served the other's entitlements.
    const a = await connect(process.env.GOAL_API_KEY);
    const b = await connect("gapi_a_different_tenant_entirely");

    const good = await a.client.callTool({ name: "find_team", arguments: { name: "Arsenal", country: "England" } });
    assert.equal(JSON.parse(textOf(good)).name, "Arsenal FC");

    // The second tenant's key is invalid, so it must fail on its OWN key rather than be
    // served the first tenant's cached result.
    const bad = await b.client.callTool({ name: "find_team", arguments: { name: "Arsenal", country: "England" } });
    assert.match(textOf(bad), /GOAL_API_KEY|rejected the API key/,
        "second tenant was served from the first tenant's cache");

    await a.client.close(); await a.transport.close();
    await b.client.close(); await b.transport.close();
});

maybe("concurrent requests from different tenants stay separate", async () => {
    const a = await connect(process.env.GOAL_API_KEY);
    const b = await connect("gapi_another_bad_key");
    // An AUTHENTICATED tool on both sides -- get_coverage is public and would pass for
    // the invalid tenant too, proving nothing about isolation.
    const args = { name: "Arsenal", country: "England" };
    const [good, bad] = await Promise.all([
        a.client.callTool({ name: "find_team", arguments: args }),
        b.client.callTool({ name: "find_team", arguments: args })
    ]);
    assert.equal(JSON.parse(textOf(good)).name, "Arsenal FC", "valid tenant should resolve");
    assert.match(textOf(bad), /GOAL_API_KEY|rejected the API key/, "invalid tenant should still fail");
    await a.client.close(); await a.transport.close();
    await b.client.close(); await b.transport.close();
});
