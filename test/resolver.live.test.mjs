import { test, skip } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "../src/client.js";
import { Resolver, countryOf } from "../src/resolver.js";

/**
 * Live tests against production.
 *
 * Gated on GOAL_MCP_LIVE so CI and contributors without a key run the unit suite
 * unchanged. These exist because the unit fixtures are copies of the live payloads, and
 * a copy silently stops being true -- the point is to catch the day the API's shape or
 * its data moves out from under the resolver.
 */
const LIVE = process.env.GOAL_MCP_LIVE === "1" && process.env.GOAL_API_KEY;
const maybe = LIVE ? test : skip;

maybe("resolves an unambiguous league against the real API", async () => {
    const r = new Resolver(createClient());
    const result = await r.league("Bundesliga", { country: "Germany" });
    assert.ok(result.match, `expected a match, got ${result.reason}`);
    assert.match(result.match.name, /Bundesliga/);
    assert.ok(result.match.id.startsWith("c"), "expected a cuid");
});

maybe("still refuses 'Premier League' with no country, against real data", async () => {
    // The production case the whole resolver exists for. If this ever resolves silently,
    // the margin has been tuned into uselessness.
    const r = new Resolver(createClient());
    const result = await r.league("Premier League");
    assert.equal(result.match, null);
    assert.equal(result.reason, "ambiguous");
});

maybe("resolves the English Premier League when told the country", async () => {
    const r = new Resolver(createClient());
    const result = await r.league("Premier League", { country: "England" });
    assert.ok(result.match, `expected a match, got ${result.reason}`);
    assert.equal(countryOf(result.match), "England");
});

maybe("refuses bare 'Arsenal' and resolves it with a country", async () => {
    const r = new Resolver(createClient());
    const bare = await r.team("Arsenal");
    assert.equal(bare.match, null, "bare Arsenal must not resolve silently");

    const english = await r.team("Arsenal", { country: "England" });
    assert.ok(english.match, `expected a match, got ${english.reason}`);
    assert.equal(countryOf(english.match), "England");
    assert.equal(english.match.name, "Arsenal FC");
});

maybe("caches so a repeated resolution costs no second request", async () => {
    const api = createClient();
    let calls = 0;
    const wrapped = new Proxy(api, {
        get(target, prop) {
            if (prop !== "leagues") return target[prop];
            return new Proxy(target.leagues, {
                get(t2, p2) {
                    if (p2 !== "list") return t2[p2];
                    return (...args) => { calls += 1; return t2.list(...args); };
                }
            });
        }
    });
    // An ISOLATED cache, and a unique tenant. The resolver's default cache is shared
    // across the process so the hosted server does not start cold on every request --
    // which made this test order-dependent: an earlier test had already resolved
    // Bundesliga, so this one measured zero calls and failed asserting one. Testing a
    // shared cache with a shared instance measures the suite, not the cache.
    const r = new Resolver(wrapped, { ttlMs: 60_000, tenant: `test-${Date.now()}` });
    await r.league("Bundesliga", { country: "Germany" });
    await r.league("Bundesliga", { country: "Germany" });
    assert.equal(calls, 1, "second resolution should be served from cache");
});
