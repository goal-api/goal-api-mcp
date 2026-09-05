import { test, skip, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

/**
 * The real binary, spawned as a subprocess over real stdio, against production.
 *
 * This is the only test that exercises what a client actually runs: the bin entry, the
 * stdio transport, and the requirement that NOTHING but protocol frames reaches stdout.
 * A stray console.log passes every in-memory test and corrupts the stream here.
 */
const LIVE = process.env.GOAL_MCP_LIVE === "1" && process.env.GOAL_API_KEY;
const maybe = LIVE ? test : skip;

/**
 * ONE server for the whole file, torn down in `after`.
 *
 * Spawning per test left a child process per test alive: `client.close()` returned, the
 * test passed, and the runner then sat for the full timeout waiting on an event loop
 * those children were holding open. The suite reported a failure that was entirely an
 * artefact of the harness -- worse than a red test, because it points at nothing.
 *
 * Holding the transport is what makes the teardown reliable; closing the client alone
 * does not guarantee the child is reaped.
 */
let client;
let transport;

before(async () => {
    if (!LIVE) return;
    transport = new StdioClientTransport({
        command: process.execPath,
        args: ["src/index.js"],
        env: { ...process.env, GOAL_API_KEY: process.env.GOAL_API_KEY }
    });
    client = new Client({ name: "stdio-test", version: "0.0.1" });
    await client.connect(transport);
});

after(async () => {
    if (client) await client.close().catch(() => {});
    if (transport) await transport.close().catch(() => {});
});

const textOf = (r) => r.content.map((c) => c.text).join("\n");

maybe("the spawned binary handshakes and lists its tools", async () => {
    const { tools } = await client.listTools();
    assert.ok(tools.length >= 7, `expected the full surface, got ${tools.length}`);
});

maybe("get_standings returns a real Premier League table", async () => {
    const res = await client.callTool({
        name: "get_standings",
        arguments: { competition: "Premier League", country: "England" }
    });
    const body = JSON.parse(textOf(res));
    assert.equal(body.country, "England");
    assert.ok(Array.isArray(body.table) && body.table.length >= 10, "expected a real table");
    const top = body.table[0];
    assert.ok(typeof top.points === "number", `points should be numeric, got ${JSON.stringify(top)}`);
    assert.ok(top.team, "every row needs a team name");
});

maybe("get_fixtures returns real projected matches for a real club", async () => {
    const res = await client.callTool({
        name: "get_fixtures",
        arguments: { team: "Arsenal", country: "England", limit: 5 }
    });
    const body = JSON.parse(textOf(res));
    assert.ok(body.matches.length > 0, "expected fixtures");
    for (const m of body.matches) {
        assert.ok(m.home && m.away, "every match needs both teams");
        assert.ok(!("teamHomeBadge" in m), "projection leaked a badge url");
        assert.equal(typeof m.live, "boolean", "live must be derived, not passed through");
    }
});

maybe("bare 'Arsenal' asks the user instead of guessing, through the real binary", async () => {
    const res = await client.callTool({ name: "find_team", arguments: { name: "Arsenal" } });
    assert.match(textOf(res), /not clear which is meant/);
});

maybe("get_coverage reports what the API really carries", async () => {
    const res = await client.callTool({ name: "get_coverage", arguments: {} });
    const body = JSON.parse(textOf(res));
    assert.ok(Number(body.leagues) > 100, `expected real coverage, got ${JSON.stringify(body).slice(0,120)}`);
});

maybe("get_head_to_head returns a real record between two real clubs", async () => {
    const res = await client.callTool({
        name: "get_head_to_head",
        arguments: { team_a: "Arsenal", team_b: "Manchester City", country: "England" }
    });
    const body = JSON.parse(textOf(res));
    assert.ok(body.played > 0, `expected meetings, got ${textOf(res).slice(0, 200)}`);
    assert.equal(body.teams.length, 2);
    for (const m of body.matches) {
        assert.ok(!("match_live" in m), "provider match_live leaked");
        assert.ok(!("team_home_badge" in m), "provider badge url leaked");
    }
});

maybe("get_quota reports this key's real allowance", async () => {
    const res = await client.callTool({ name: "get_quota", arguments: {} });
    const body = JSON.parse(textOf(res));
    // Asserts a real number, not merely "some answer" -- the first version of this tool
    // returned "this plan does not report a request quota" against a key with a
    // 10,000/day allowance, and a laxer assertion would have called that a pass.
    assert.ok(Number.isFinite(body.limit), `expected a numeric limit, got ${textOf(res)}`);
    assert.ok(body.limit > 0, `limit should be positive, got ${body.limit}`);
    assert.ok(body.remaining <= body.limit, "remaining cannot exceed the limit");
    assert.ok(["DAILY", "MONTHLY", "HOURLY", "WEEKLY"].includes(body.period), `unexpected period ${body.period}`);
});

maybe("get_top_scorers returns real scorers for a real competition", async () => {
    const res = await client.callTool({
        name: "get_top_scorers",
        arguments: { competition: "Premier League", country: "England", limit: 5 }
    });
    const body = JSON.parse(textOf(res));
    assert.ok(Array.isArray(body.scorers), "expected a scorers array");
});

maybe("find_player finds a real player", async () => {
    const res = await client.callTool({ name: "find_player", arguments: { name: "Saka", limit: 3 } });
    const body = JSON.parse(textOf(res));
    assert.ok(body.players.length > 0, `expected players, got ${textOf(res).slice(0, 160)}`);
    assert.ok(body.players[0].name, "every player needs a name");
});

maybe("a paid feature on a non-paid plan reads as an upgrade path", async () => {
    // Whichever way this key is provisioned, the answer must be a sentence a person can
    // act on -- never a bare status code, and never a crash.
    const fixtures = await client.callTool({
        name: "get_fixtures",
        arguments: { competition: "Premier League", country: "England", limit: 1 }
    });
    const matchId = JSON.parse(textOf(fixtures)).matches?.[0]?.id;
    if (!matchId) return;

    const res = await client.callTool({ name: "get_odds", arguments: { match_id: matchId } });
    const text = textOf(res);
    const acceptable = /not included on this API key's plan/.test(text)
        || /No odds are published/.test(text)
        || /"odds"/.test(text);
    assert.ok(acceptable, `unexpected odds response: ${text.slice(0, 240)}`);
});
