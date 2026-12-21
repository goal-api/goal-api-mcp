import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { PlanUpgradeRequiredError, AuthenticationError } from "@goalapi/sdk";
import { buildServer } from "../src/server.js";

/**
 * The server driven through a real MCP client over an in-memory transport.
 *
 * A stub API keeps these tests free of a key and of the network, so they can assert the
 * shape of what a model would actually receive -- which is the thing that matters and the
 * thing unit-testing the resolver alone does not cover.
 */
function stubApi(overrides = {}) {
    const leagues = [
        { id: "l1", name: "Premier League", countryName: "England", popularity: 95, country: { name: "England" } },
        { id: "l2", name: "Premier League", countryName: "Russia", popularity: 85, country: { name: "Russia" } },
        { id: "l3", name: "Bundesliga", countryName: "Germany", popularity: 90, country: { name: "Germany" } }
    ];
    const teams = [
        { id: "t1", name: "Arsenal FC", country: "England" },
        { id: "t2", name: "Arsenal FC", country: "Argentina" }
    ];
    return {
        leagues: {
            list: async ({ search }) => ({ data: leagues.filter((l) => l.name.toLowerCase().includes(search.toLowerCase())) }),
            fixtures: async () => ({ data: [] })
        },
        teams: {
            list: async ({ search }) => ({ data: teams.filter((t) => t.name.toLowerCase().includes(search.toLowerCase())) }),
            fixtures: async () => ({ data: [{
                id: "f1", kickoffUtc: "2026-09-06T14:00:00.000Z", matchStatus: "FINISHED",
                matchLive: "1", leagueName: "Premier League", countryName: "England",
                homeTeamName: "Arsenal FC", awayTeamName: "Chelsea",
                homeTeamScore: 2, awayTeamScore: 1, matchRound: "4",
                teamHomeBadge: "https://x/a.png", leagueLogo: "https://x/l.png", apiId: "999"
            }] })
        },
        news: {
            list: async () => ({ data: [{
                id: "n1", title: "Arsenal edge past Chelsea",
                content: "First paragraph with the substance.\n\nA second paragraph nobody needs in context.",
                publishedAt: "2026-09-10T20:33:03.000Z", teamName: "Arsenal FC",
                leagueName: "Premier League", matchId: "999", sources: ["bbc-sport-football"]
            }] }),
            get: async () => ({ data: {
                id: "n1", title: "Arsenal edge past Chelsea",
                content: "First paragraph with the substance.\n\nA second paragraph nobody needs in context.",
                publishedAt: "2026-09-10T20:33:03.000Z"
            } })
        },
        standings: { get: async () => ({ data: [] }) },
        h2h: { get: async () => ({ data: {
            team1Name: "Arsenal FC", team2Name: "Manchester City",
            directMatches: [
                { match_date: "2026-04-19", league_name: "Premier League", match_status: "Finished",
                  match_hometeam_name: "Arsenal FC", match_awayteam_name: "Manchester City",
                  match_hometeam_score: "2", match_awayteam_score: "1",
                  match_live: "1", team_home_badge: "https://apiv3.apifootball.com/x.png" },
                { match_date: "2026-02-02", league_name: "Premier League", match_status: "Finished",
                  match_hometeam_name: "Manchester City", match_awayteam_name: "Arsenal FC",
                  match_hometeam_score: "3", match_awayteam_score: "1", match_live: "0" },
                { match_date: "2025-09-22", league_name: "Premier League", match_status: "Finished",
                  match_hometeam_name: "Arsenal FC", match_awayteam_name: "Manchester City",
                  match_hometeam_score: "1", match_awayteam_score: "1", match_live: "0" }
            ]
        } }) },
        players: { search: async () => ({ data: [{ id: "p1", name: "Bukayo Saka", teamName: "Arsenal FC", position: "Forward" }] }) },
        fixtures: { live: async () => ({ data: [] }) },
        status: { coverage: async () => ({ data: { leagues: 1019, teams: 16114 } }) },
        ...overrides
    };
}

async function connect(api) {
    const server = buildServer({ api });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.1" });
    await Promise.all([server.connect(b), client.connect(a)]);
    return client;
}

const textOf = (res) => res.content.map((c) => c.text).join("\n");

test("advertises the tool surface with schemas", async () => {
    const client = await connect(stubApi());
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
        "find_competition", "find_player", "find_team", "get_coverage", "get_fixtures",
        "get_head_to_head", "get_live_matches", "get_match", "get_news", "get_news_article",
        "get_odds", "get_predictions", "get_quota", "get_squad", "get_standings",
        "get_top_scorers"
    ]);
    // Every tool must describe itself; a bare name gives the model nothing to choose on.
    for (const t of tools) assert.ok(t.description?.length > 40, `${t.name} needs a real description`);
    await client.close();
});

test("declares itself read-only, which this API genuinely is", async () => {
    const client = await connect(stubApi());
    const { tools } = await client.listTools();
    for (const t of tools) {
        assert.equal(t.annotations?.readOnlyHint, true, `${t.name} should be readOnly`);
    }
    await client.close();
});

test("find_team returns the club when the country disambiguates", async () => {
    const client = await connect(stubApi());
    const res = await client.callTool({ name: "find_team", arguments: { name: "Arsenal", country: "England" } });
    const body = JSON.parse(textOf(res));
    assert.equal(body.id, "t1");
    assert.equal(body.country, "England");
    await client.close();
});

test("find_team ASKS rather than guessing between two Arsenals", async () => {
    const client = await connect(stubApi());
    const res = await client.callTool({ name: "find_team", arguments: { name: "Arsenal" } });
    const text = textOf(res);
    assert.match(text, /not clear which is meant/);
    assert.match(text, /England/);
    assert.match(text, /Argentina/);
    // Not an error -- an error would make the assistant report a broken API.
    assert.notEqual(res.isError, true);
    await client.close();
});

test("get_fixtures projects away the 43-field payload", async () => {
    const client = await connect(stubApi());
    const res = await client.callTool({ name: "get_fixtures", arguments: { team: "Arsenal", country: "England" } });
    const body = JSON.parse(textOf(res));
    const match = body.matches[0];
    assert.equal(match.home, "Arsenal FC");
    assert.equal(match.score, "2-1");
    // The noise must be gone: badges, logos and provider ids are pure token cost.
    for (const junk of ["teamHomeBadge", "leagueLogo", "apiId", "matchLive"]) {
        assert.ok(!(junk in match), `${junk} should not reach the model`);
    }
    await client.close();
});

test("get_fixtures with no dates asks for the weeks around today, not the season's end", async () => {
    let seen = null;
    const api = stubApi();
    const original = api.teams.fixtures;
    api.teams.fixtures = async (id, params) => { seen = params; return original(id, params); };
    const client = await connect(api);
    const res = await client.callTool({ name: "get_fixtures", arguments: { team: "Arsenal", country: "England" } });
    const body = JSON.parse(textOf(res));
    const day = 24 * 60 * 60 * 1000;
    const ymd = (t) => new Date(t).toISOString().slice(0, 10);
    assert.equal(seen.from, ymd(Date.now() - 14 * day));
    assert.equal(seen.to, ymd(Date.now() + 14 * day));
    assert.equal(body.from, seen.from);
    await client.close();
});

test("get_fixtures keeps the caller's dates when given", async () => {
    let seen = null;
    const api = stubApi();
    api.teams.fixtures = async (id, params) => { seen = params; return { data: [] }; };
    const client = await connect(api);
    await client.callTool({ name: "get_fixtures", arguments: { team: "Arsenal", country: "England", from: "2026-01-01" } });
    assert.equal(seen.from, "2026-01-01");
    assert.equal(seen.to, undefined);
    await client.close();
});

test("a FINISHED match is never reported live, even when matchLive says 1", async () => {
    // The provider sets match_live=1 on finished matches. If that field reached the
    // model it would confidently tell a user a Tuesday game is in play.
    const client = await connect(stubApi());
    const res = await client.callTool({ name: "get_fixtures", arguments: { team: "Arsenal", country: "England" } });
    const match = JSON.parse(textOf(res)).matches[0];
    assert.equal(match.status, "FINISHED");
    assert.equal(match.live, false);
    await client.close();
});

test("a plan boundary reads as an upgrade path, not a broken API", async () => {
    const api = stubApi({
        status: { coverage: async () => { throw new PlanUpgradeRequiredError("odds not on plan"); } }
    });
    const client = await connect(api);
    const res = await client.callTool({ name: "get_coverage", arguments: {} });
    const text = textOf(res);
    assert.match(text, /not included on this API key's plan/);
    assert.match(text, /goal-api\.com\/pricing/);
    await client.close();
});

test("a bad key names the env var the user has to fix", async () => {
    const api = stubApi({
        status: { coverage: async () => { throw new AuthenticationError("bad key"); } }
    });
    const client = await connect(api);
    const res = await client.callTool({ name: "get_coverage", arguments: {} });
    assert.match(textOf(res), /GOAL_API_KEY/);
    await client.close();
});

test("an unknown name is a plain answer, not an error", async () => {
    const client = await connect(stubApi());
    const res = await client.callTool({ name: "find_competition", arguments: { name: "Quidditch League" } });
    // The wording changed deliberately: "no such competition" was a claim the server
    // could not support, since search is a literal substring match over alphabetically
    // ordered results. It now says the name did not match AS WRITTEN.
    assert.match(textOf(res), /Nothing matches/);
    assert.match(textOf(res), /full official name/);
    assert.notEqual(res.isError, true);
    await client.close();
});

test("no matches in play returns a sentence, not an empty array", async () => {
    const client = await connect(stubApi());
    const res = await client.callTool({ name: "get_live_matches", arguments: {} });
    assert.match(textOf(res), /No matches are in play/);
    await client.close();
});

test("get_head_to_head summarises the record rather than dumping rows", async () => {
    const client = await connect(stubApi());
    const res = await client.callTool({
        name: "get_head_to_head",
        arguments: { team_a: "Arsenal", team_b: "Arsenal", country: "England" }
    });
    const body = JSON.parse(textOf(res));
    // Arsenal won at home 2-1, lost away 1-3, drew 1-1 -> 1 win each and one draw.
    assert.equal(body.played, 3);
    assert.equal(body["Arsenal FC wins"], 1);
    assert.equal(body["Manchester City wins"], 1);
    assert.equal(body.draws, 1);
});

test("h2h matches are projected out of the provider's raw snake_case", async () => {
    const client = await connect(stubApi());
    const res = await client.callTool({
        name: "get_head_to_head",
        arguments: { team_a: "Arsenal", team_b: "Arsenal", country: "England" }
    });
    const m = JSON.parse(textOf(res)).matches[0];
    assert.equal(m.home, "Arsenal FC");
    assert.equal(m.score, "2-1");
    // The provider's own keys, badge urls and match_live must not reach the model.
    for (const junk of ["match_hometeam_name", "team_home_badge", "match_live", "match_id"]) {
        assert.ok(!(junk in m), `${junk} leaked from the provider payload`);
    }
});

test("get_quota reports the allowance the SDK captured from headers", async () => {
    const api = stubApi();
    api.rateLimit = { limit: 1000, remaining: 940, reset: 1788600000, type: "DAILY" };
    const client = await connect(api);
    const res = await client.callTool({ name: "get_quota", arguments: {} });
    const body = JSON.parse(textOf(res));
    assert.equal(body.limit, 1000);
    assert.equal(body.remaining, 940);
    assert.equal(body.used, 60);
    assert.equal(body.period, "DAILY");
    assert.match(body.resets_at, /^\d{4}-\d{2}-\d{2}T/);
});

test("find_player returns a list, never a silent first pick", async () => {
    const client = await connect(stubApi());
    const res = await client.callTool({ name: "find_player", arguments: { name: "Saka" } });
    const body = JSON.parse(textOf(res));
    assert.ok(Array.isArray(body.players), "players must be a list");
    assert.equal(body.players[0].name, "Bukayo Saka");
});

test("empty predictions read as an answer, not a failure", async () => {
    // Coverage is genuinely uneven upstream -- the provider has predictions for MLS and
    // none for the Premier League. An error here would have the assistant report an
    // outage that is not happening.
    const api = stubApi({ fixtures: { live: async () => ({ data: [] }), predictions: async () => ({ data: [] }) } });
    const client = await connect(api);
    const res = await client.callTool({ name: "get_predictions", arguments: { match_id: "f1" } });
    assert.match(textOf(res), /No predictions are published/);
    assert.notEqual(res.isError, true);
});

test("get_quota primes from an AUTHENTICATED endpoint, never /public/*", async () => {
    // The bug this catches shipped once already, and the earlier test missed it because
    // the stub set api.rateLimit directly -- testing the formatting while skipping the
    // acquisition entirely. /public/* answers with draft-standard RateLimit-* headers
    // that the SDK deliberately does not capture, so priming there leaves the snapshot
    // empty and the tool reports "no quota" for a key that has one.
    const touched = [];
    const api = stubApi({
        status: { coverage: async () => { touched.push("public"); return { data: {} }; } }
    });
    const inner = api.leagues.list;
    api.leagues.list = async (p) => { touched.push("authenticated"); return inner(p ?? { search: "" }); };
    // No snapshot yet, exactly as a fresh client starts.
    api.rateLimit = { limit: null, remaining: null, reset: null, type: null };

    const client = await connect(api);
    await client.callTool({ name: "get_quota", arguments: {} });

    assert.ok(touched.includes("authenticated"), "must prime from an authenticated endpoint");
    assert.ok(!touched.includes("public"), "must NOT prime from /public/*");
});

test("top scorers are projected, numeric and ranked", async () => {
    // The raw payload is 14 fields with goals/assists as STRINGS and rows that are not
    // in rank order -- the live La Liga list starts at place 4. A "top scorers" list
    // that does not start at the top is worse than none, because it reads as authoritative.
    const api = stubApi({
        leagues: {
            list: async () => ({ data: [{ id: "l3", name: "La Liga", countryName: "Spain", country: { name: "Spain" } }] }),
            topScorers: async () => ({ data: [
                { id: "x1", leagueId: "l3", playerPlace: "4", playerName: "R. Lewandowski", playerKey: "482155080",
                  teamName: "Barcelona", teamKey: "97", goals: "9", assists: "0", penaltyGoals: "0", createdAt: "2026-09-05" },
                { id: "x2", leagueId: "l3", playerPlace: "1", playerName: "K. Mbappe", playerKey: "9",
                  teamName: "Real Madrid", teamKey: "12", goals: "12", assists: "3", penaltyGoals: "2", createdAt: "2026-09-05" }
            ] })
        }
    });
    const client = await connect(api);
    const res = await client.callTool({ name: "get_top_scorers", arguments: { competition: "La Liga" } });
    const body = JSON.parse(textOf(res));

    assert.equal(body.scorers[0].player, "K. Mbappe", "the list must start at rank 1");
    assert.equal(body.scorers[0].goals, 12);
    assert.equal(typeof body.scorers[0].goals, "number", "goals must be numeric, not a string");
    assert.equal(body.scorers[0].penalties, 2);
    // A zero penalty count is omitted rather than printed.
    assert.ok(!("penalties" in body.scorers[1]));
    for (const junk of ["playerKey", "teamKey", "leagueId", "createdAt", "id"]) {
        assert.ok(!(junk in body.scorers[0]), `${junk} leaked to the model`);
    }
});

test("top scorers over-fetch so the list actually starts at rank 1", async () => {
    // The live failure: asking for three rows returned places 4, 5 and 5, because the
    // API does not order by rank. Sorting three arbitrary rows cannot recover the top
    // three -- the fetch has to be wider than the answer.
    let askedFor = null;
    const rows = [];
    for (let i = 1; i <= 40; i += 1) {
        rows.push({ playerPlace: String(41 - i), playerName: `P${41 - i}`, teamName: "T", goals: String(41 - i), assists: "0" });
    }
    const api = stubApi({
        leagues: {
            list: async () => ({ data: [{ id: "l3", name: "La Liga", countryName: "Spain", country: { name: "Spain" } }] }),
            topScorers: async (_id, params) => { askedFor = params.limit; return { data: rows }; }
        }
    });
    const client = await connect(api);
    const res = await client.callTool({ name: "get_top_scorers", arguments: { competition: "La Liga", limit: 3 } });
    const body = JSON.parse(textOf(res));

    assert.ok(askedFor >= 50, `should over-fetch, asked for ${askedFor}`);
    assert.equal(body.scorers.length, 3, "but return only what was asked for");
    assert.deepEqual(body.scorers.map((s) => s.rank), [1, 2, 3], "and it must start at rank 1");
});

test("news tools are absent when the installed SDK does not have them", async () => {
    // The MCP server depends on the PUBLISHED @goalapi/sdk, so there is a window
    // between the endpoint shipping and the SDK release where api.news is undefined.
    // A tool advertised in listTools that throws on first use is worse than one that
    // has not appeared yet.
    const api = stubApi();
    delete api.news;

    const client = await connect(api);
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);

    assert.ok(!names.includes("get_news"), "get_news must not be advertised");
    assert.ok(!names.includes("get_news_article"), "get_news_article must not be advertised");
    assert.ok(names.includes("get_fixtures"), "every other tool is unaffected");
    await client.close();
});

test("get_news trims article bodies to a summary", async () => {
    const client = await connect(stubApi());
    const res = await client.callTool({ name: "get_news", arguments: {} });
    const body = JSON.parse(textOf(res));

    assert.equal(body.articles.length, 1);
    const a = body.articles[0];
    assert.equal(a.title, "Arsenal edge past Chelsea");
    // The full body is 5k characters in real data; the list view must not carry it.
    assert.equal(a.content, undefined, "content belongs to get_news_article, not the list");
    assert.equal(a.summary, "First paragraph with the substance.");
    assert.equal(a.team, "Arsenal FC");
    await client.close();
});

test("get_news_article returns the full text", async () => {
    const client = await connect(stubApi());
    const res = await client.callTool({ name: "get_news_article", arguments: { article_id: "n1" } });
    const body = JSON.parse(textOf(res));

    assert.match(body.content, /second paragraph/);
    await client.close();
});
