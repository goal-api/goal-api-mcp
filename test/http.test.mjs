import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHttpServer } from "../src/http.js";

/**
 * The hosted transport, driven over real HTTP.
 *
 * These run without an API key: everything asserted here is transport and auth
 * behaviour, which happens before any call reaches the GOAL API.
 */
let server;
let base;

before(async () => {
    server = createHttpServer({ logger: { error() {} } });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => { await new Promise((r) => server.close(r)); });

const init = {
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } }
};

test("health is reachable WITHOUT a credential", async () => {
    // A load balancer must be able to ask whether the process is alive without holding
    // a customer key to do it.
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, "ok");
});

test("a request with no Authorization header is refused with usable guidance", async () => {
    const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify(init)
    });
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate") ?? "", /Bearer/);
    const body = await res.json();
    // A JSON-RPC envelope, because an MCP client parses this. A bare HTTP body would
    // surface to the user as a protocol error rather than as the instruction it is.
    assert.equal(body.jsonrpc, "2.0");
    assert.match(body.error.message, /Authorization/);
    assert.match(body.error.message, /goal-api\.com\/dashboard/);
});

test("a non-Bearer Authorization header is also refused", async () => {
    const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Basic dXNlcjpwYXNz" },
        body: JSON.stringify(init)
    });
    assert.equal(res.status, 401);
});

test("an unknown path says where the endpoint is", async () => {
    const res = await fetch(`${base}/`);
    assert.equal(res.status, 404);
    assert.match((await res.json()).error, /POST \/mcp/);
});

test("CORS preflight is answered, including the session header", async () => {
    const res = await fetch(`${base}/mcp`, { method: "OPTIONS" });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    // Without expose-headers a browser client cannot read mcp-session-id at all.
    assert.match(res.headers.get("access-control-expose-headers") ?? "", /mcp-session-id/);
    assert.match(res.headers.get("access-control-allow-headers") ?? "", /authorization/);
});

test("an oversized body is rejected before it is buffered", async () => {
    const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer gapi_fake" },
        body: "x".repeat(2 * 1024 * 1024)
    });
    assert.ok([400, 413].includes(res.status), `expected 413/400, got ${res.status}`);
});

test("malformed JSON is a clean error, not a crash", async () => {
    const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer gapi_fake" },
        body: "{not json"
    });
    assert.ok(res.status >= 400 && res.status < 500, `expected 4xx, got ${res.status}`);
    // The process must still be serving afterwards.
    assert.equal((await (await fetch(`${base}/health`)).json()).status, "ok");
});

test("the API key never appears in a response body", async () => {
    // The one leak that would matter most, asserted directly.
    const key = "gapi_supersecret_value_do_not_echo";
    const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: "{broken"
    });
    const text = await res.text();
    assert.ok(!text.includes(key), "the API key was echoed into a response body");
    assert.ok(!text.includes("supersecret"), "part of the key leaked into a response body");
});
