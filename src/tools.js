import { z } from "zod";
import { PlanUpgradeRequiredError, PermissionError, NotFoundError, AuthenticationError, ValidationError } from "@goalapi/sdk";
import { withRetry } from "./client.js";
import { Resolver, countryOf } from "./resolver.js";
import * as fmt from "./format.js";

/**
 * The tool surface.
 *
 * FOURTEEN TOOLS, NOT FIFTY-FIVE. The API has ~55 endpoints and mapping them one-to-one
 * would be the obvious thing and the wrong one: a large tool surface spends the model's
 * context before it has read the question, and it pushes the work of composing three
 * calls into one answer onto the model, which is where it goes wrong. These are shaped
 * like questions people ask, not like routes.
 *
 * Every tool that takes a competition or a club takes a NAME. Resolution happens here.
 */

const ok = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 1) }] });
const say = (text) => ({ content: [{ type: "text", text }], isError: false });
const fail = (text) => ({ content: [{ type: "text", text }], isError: true });

/**
 * Turn an SDK error into something a model can act on.
 *
 * A raw 403 in a transcript reads as "this API is broken" and the assistant tells the
 * user so. A plan boundary is not a malfunction -- it is a sentence, delivered to a human
 * at the exact moment they wanted the thing. That is the single most valuable message
 * this server sends, so it is written out rather than left to a status code.
 */
function explain(error) {
    if (error instanceof PlanUpgradeRequiredError || error instanceof PermissionError) {
        return fail(
            `That data is not included on this API key's plan. Odds and predictions are paid `
            + `features on the GOAL API. The account holder can see what their plan covers, and `
            + `upgrade, at https://goal-api.com/pricing — no code change is needed afterwards, `
            + `the same key starts working.`
        );
    }
    if (error instanceof AuthenticationError) {
        return fail(
            `The GOAL API rejected the API key. Check GOAL_API_KEY in the MCP client config; `
            + `keys are managed at https://goal-api.com/dashboard.`
        );
    }
    if (error instanceof NotFoundError) {
        return fail(`No such record: ${error.message}`);
    }
    if (error instanceof ValidationError) {
        return fail(`The request was rejected as invalid: ${error.message}`);
    }
    return fail(`GOAL API request failed: ${error?.message ?? String(error)}`);
}

/**
 * Render an unresolved name as a question rather than a failure.
 *
 * When four clubs are called "Arsenal FC", the useful move is to hand the model the list
 * and let it either ask the user or choose from context it has and this server does not.
 */
function ambiguity(kind, query, candidates, total = 0) {
    const options = candidates.slice(0, 8).map((c) => {
        const item = c.item ?? c;
        return `  - ${item.name} (${countryOf(item) ?? "unknown country"})`;
    });
    const unseen = total > candidates.length
        ? ` (${total} match in total; these are the first ${candidates.length} alphabetically, `
          + `so the one you want may not be listed)`
        : "";
    return say(
        `"${query}" matches ${candidates.length} ${kind}s${unseen} and it is not clear which is meant:\n`
        + `${options.join("\n")}\n\n`
        + `Ask the user which one, or call this tool again with the "country" argument set.`
    );
}

/**
 * Say what is actually true, which is rarely "there is no such thing".
 *
 * The GOAL API's search is a plain substring match over alphabetically ordered results.
 * So a query can come back empty for two completely different reasons, and telling them
 * apart is the difference between a useful answer and a wrong one:
 *
 *   - the thing genuinely is not carried; or
 *   - the phrasing does not literally occur in the stored name -- "Man United" is not a
 *     substring of "Manchester United" -- or hundreds matched and we saw the first fifty.
 *
 * The old message asserted the first in every case, so a model asked about Man United
 * would report that this API does not have Manchester United. It does.
 */
function notFound(kind, query, { total = 0, truncated = false } = {}) {
    if (truncated || total > 0) {
        return say(
            `"${query}" is too broad — ${total} ${kind}s match and only the first few are `
            + `visible, so the one you want may not be among them. Try the full name as it `
            + `would be written officially (e.g. "Manchester United" rather than "Man United"), `
            + `or add the "country" argument.`
        );
    }
    return say(
        `Nothing matches "${query}" as written. Names are matched literally, so a `
        + `colloquial or shortened form may not hit — try the full official name, or add `
        + `the "country" argument. Use get_coverage to see the scale of what is carried.`
    );
}

export const DEFAULT_WINDOW_DAYS = 14;

/** Today minus and plus DEFAULT_WINDOW_DAYS, as YYYY-MM-DD in UTC. */
export function defaultWindow(now = new Date()) {
    const day = 24 * 60 * 60 * 1000;
    const ymd = (t) => new Date(t).toISOString().slice(0, 10);
    return { from: ymd(now.getTime() - DEFAULT_WINDOW_DAYS * day), to: ymd(now.getTime() + DEFAULT_WINDOW_DAYS * day) };
}

export function registerTools(server, api, { tenant } = {}) {
    const resolver = new Resolver(api, { tenant });
    const call = (fn) => withRetry(fn);

    // ---- Resolution -------------------------------------------------------------

    server.registerTool("find_competition", {
        title: "Find a competition",
        description:
            "Look up a league or cup by name and return its id, country and season. Use this "
            + "when you need a competition id, or to check whether the API carries a competition "
            + "at all. Many competitions share a name across countries, so pass `country` when "
            + "you know it.",
        inputSchema: {
            name: z.string().describe('Competition name, e.g. "Premier League", "Bundesliga"'),
            country: z.string().optional().describe('Country to disambiguate, e.g. "England"')
        },
        annotations: { readOnlyHint: true, openWorldHint: true }
    }, async ({ name, country }) => {
        try {
            const r = await resolver.league(name, { country });
            if (r.reason === "no_match") return notFound("competition", name, r);
            if (!r.match) return ambiguity("competition", name, r.candidates, r.total);
            return ok(fmt.league(r.match));
        } catch (error) { return explain(error); }
    });

    server.registerTool("find_team", {
        title: "Find a team",
        description:
            "Look up a club or national team by name and return its id, country and venue. "
            + "Club names repeat across countries — there are four clubs called Arsenal FC — so "
            + "pass `country` when you know it. To reach a women's or reserve side, say so in "
            + 'the name (e.g. "Arsenal Women").',
        inputSchema: {
            name: z.string().describe('Team name, e.g. "Arsenal", "Real Madrid"'),
            country: z.string().optional().describe('Country to disambiguate, e.g. "England"')
        },
        annotations: { readOnlyHint: true, openWorldHint: true }
    }, async ({ name, country }) => {
        try {
            const r = await resolver.team(name, { country });
            if (r.reason === "no_match") return notFound("team", name, r);
            if (!r.match) return ambiguity("team", name, r.candidates, r.total);
            return ok(fmt.team(r.match));
        } catch (error) { return explain(error); }
    });

    // ---- Fixtures ---------------------------------------------------------------

    server.registerTool("get_fixtures", {
        title: "Get fixtures and results",
        description:
            "Matches for a team or a competition, over a date range. Covers both upcoming "
            + "fixtures and finished results — a finished match carries its score. Give either "
            + "`team` or `competition` (or neither, for everything on a date range). Dates are "
            + "YYYY-MM-DD. With no dates, the window is the last 14 days and the next 14, so "
            + "\"last week\" and \"next match\" questions work without them; pass `from` / `to` "
            + "for anything further away.",
        inputSchema: {
            team: z.string().optional().describe("Team name"),
            competition: z.string().optional().describe("Competition name"),
            country: z.string().optional().describe("Country, to disambiguate the team or competition"),
            from: z.string().optional().describe("Start date, YYYY-MM-DD"),
            to: z.string().optional().describe("End date, YYYY-MM-DD"),
            status: z.string().optional().describe("Filter by status, e.g. FINISHED or SCHEDULED"),
            limit: z.number().int().min(1).max(100).optional().describe("Max matches, default 20")
        },
        annotations: { readOnlyHint: true, openWorldHint: true }
    }, async ({ team, competition, country, from, to, status, limit = 20 }) => {
        try {
            // Without a window the API returns the season's LAST matches, so "how did
            // Arsenal do last week?" got May fixtures. Default to around today instead.
            const window = (from || to) ? { from, to } : defaultWindow();
            const params = {
                limit,
                ...(window.from ? { from: window.from } : {}),
                ...(window.to ? { to: window.to } : {}),
                ...(status ? { status } : {})
            };

            if (team) {
                const r = await resolver.team(team, { country });
                if (r.reason === "no_match") return notFound("team", team, r);
                if (!r.match) return ambiguity("team", team, r.candidates, r.total);
                const res = await call(() => api.teams.fixtures(r.match.id, params));
                return ok({ team: r.match.name, from: window.from, to: window.to, matches: (res.data ?? []).map(fmt.fixture) });
            }

            if (competition) {
                const r = await resolver.league(competition, { country });
                if (r.reason === "no_match") return notFound("competition", competition, r);
                if (!r.match) return ambiguity("competition", competition, r.candidates, r.total);
                const res = await call(() => api.leagues.fixtures(r.match.id, params));
                return ok({ competition: r.match.name, from: window.from, to: window.to, matches: (res.data ?? []).map(fmt.fixture) });
            }

            const res = await call(() => api.fixtures.list(params));
            return ok({ from: window.from, to: window.to, matches: (res.data ?? []).map(fmt.fixture) });
        } catch (error) { return explain(error); }
    });

    server.registerTool("get_live_matches", {
        title: "Get matches in play",
        description:
            "Matches currently being played, optionally limited to one competition. Liveness "
            + "comes from match status, which is the only trustworthy signal for it. Each match "
            + "carries a `clock` (elapsed minute, stoppage, period such as FIRST_HALF or "
            + "HALF_TIME, and when it was last refreshed) when one is available.",
        inputSchema: {
            competition: z.string().optional().describe("Competition name to filter by"),
            country: z.string().optional().describe("Country, to disambiguate the competition")
        },
        annotations: { readOnlyHint: true, openWorldHint: true }
    }, async ({ competition, country }) => {
        try {
            let leagueId;
            if (competition) {
                const r = await resolver.league(competition, { country });
                if (r.reason === "no_match") return notFound("competition", competition, r);
                if (!r.match) return ambiguity("competition", competition, r.candidates, r.total);
                leagueId = r.match.id;
            }
            const res = await call(() => api.fixtures.live(leagueId ? { leagueId } : {}));
            const matches = (res.data ?? []).map(fmt.fixture);
            if (matches.length === 0) return say("No matches are in play right now.");
            return ok({ count: matches.length, matches });
        } catch (error) { return explain(error); }
    });

    server.registerTool("get_match", {
        title: "Get full match detail",
        description:
            "Everything about one match in a single call: the score, goals and cards, lineups "
            + "and team statistics. Takes a match id from get_fixtures. Prefer this over calling "
            + "the individual pieces — it is one tool call instead of four.",
        inputSchema: {
            match_id: z.string().describe("Match id, from get_fixtures"),
            include: z.array(z.enum(["events", "lineups", "statistics"])).optional()
                .describe("Which sections to include. Defaults to all three.")
        },
        annotations: { readOnlyHint: true, openWorldHint: true }
    }, async ({ match_id, include }) => {
        try {
            const want = new Set(include ?? ["events", "lineups", "statistics"]);
            const base = await call(() => api.fixtures.get(match_id));
            const out = { match: fmt.fixture(base.data ?? base) };

            // Fetched in parallel: they are independent reads and the model is waiting.
            // Each section degrades to a note rather than failing the whole tool — a
            // missing lineup is normal for an unplayed match and must not cost the caller
            // the score it already has.
            const jobs = [];
            if (want.has("events")) jobs.push(["events", () => api.fixtures.events(match_id)]);
            if (want.has("lineups")) jobs.push(["lineups", () => api.fixtures.lineups(match_id)]);
            if (want.has("statistics")) jobs.push(["statistics", () => api.fixtures.statistics(match_id, {})]);

            const results = await Promise.allSettled(jobs.map(([, fn]) => call(fn)));
            results.forEach((res, i) => {
                const [key] = jobs[i];
                if (res.status !== "fulfilled") { out[key] = `unavailable (${res.reason?.message ?? "error"})`; return; }
                const data = res.value?.data ?? res.value;
                out[key] = key === "events" && Array.isArray(data) ? data.map(fmt.event) : data;
            });
            return ok(out);
        } catch (error) { return explain(error); }
    });

    // ---- Tables -----------------------------------------------------------------

    server.registerTool("get_standings", {
        title: "Get a league table",
        description:
            "The current table for a competition, by name. Returns position, played, won, "
            + "drawn, lost, goals for and against, and points.",
        inputSchema: {
            competition: z.string().describe('Competition name, e.g. "Premier League"'),
            country: z.string().optional().describe('Country to disambiguate, e.g. "England"')
        },
        annotations: { readOnlyHint: true, openWorldHint: true }
    }, async ({ competition, country }) => {
        try {
            const r = await resolver.league(competition, { country });
            if (r.reason === "no_match") return notFound("competition", competition, r);
            if (!r.match) return ambiguity("competition", competition, r.candidates, r.total);
            const res = await call(() => api.standings.get(r.match.id, {}));
            const rows = (res.data ?? []).map(fmt.standingRow);
            if (rows.length === 0) {
                return say(`No table is available for ${r.match.name} — it may be a cup competition, or the season may not have started.`);
            }
            return ok({ competition: r.match.name, country: countryOf(r.match), table: rows });
        } catch (error) { return explain(error); }
    });

    // ---- Head to head -----------------------------------------------------------

    server.registerTool("get_head_to_head", {
        title: "Compare two teams' record",
        description:
            "The head-to-head record between two teams: how many times they have met, who "
            + "has won more, and the recent meetings with scores. Both teams are given by name.",
        inputSchema: {
            team_a: z.string().describe("First team name"),
            team_b: z.string().describe("Second team name"),
            country: z.string().optional().describe("Country, if both teams are from the same one")
        },
        annotations: { readOnlyHint: true, openWorldHint: true }
    }, async ({ team_a, team_b, country }) => {
        try {
            // Resolved in parallel: two independent lookups, and the model is waiting on
            // both before anything can happen.
            const [a, b] = await Promise.all([
                resolver.team(team_a, { country }),
                resolver.team(team_b, { country })
            ]);
            for (const [name, r] of [[team_a, a], [team_b, b]]) {
                if (r.reason === "no_match") return notFound("team", name, r);
                if (!r.match) return ambiguity("team", name, r.candidates, r.total);
            }
            const res = await call(() => api.h2h.get(a.match.id, b.match.id));
            return ok(fmt.h2hSummary(res.data ?? res));
        } catch (error) { return explain(error); }
    });

    // ---- Scorers and players ----------------------------------------------------

    server.registerTool("get_top_scorers", {
        title: "Get a competition's top scorers",
        description: "The leading goalscorers in a competition, by name.",
        inputSchema: {
            competition: z.string().describe('Competition name, e.g. "Premier League"'),
            country: z.string().optional().describe("Country to disambiguate"),
            limit: z.number().int().min(1).max(100).optional().describe("How many, default 20")
        },
        annotations: { readOnlyHint: true, openWorldHint: true }
    }, async ({ competition, country, limit = 20 }) => {
        try {
            const r = await resolver.league(competition, { country });
            if (r.reason === "no_match") return notFound("competition", competition, r);
            if (!r.match) return ambiguity("competition", competition, r.candidates, r.total);
            // OVER-FETCH, THEN SORT, THEN SLICE. The API does not return this list in
            // rank order, so asking it for three rows yields an arbitrary three: a live
            // request for La Liga's top three came back as places 4, 5 and 5. Sorting
            // after the fact cannot recover ranks 1-3 that were never fetched, and a
            // "top scorers" list headed by fourth place is worse than none because it
            // reads as authoritative.
            const page = Math.min(100, Math.max(limit * 5, 50));
            const res = await call(() => api.leagues.topScorers(r.match.id, { limit: page }));
            const scorers = fmt.sortByRank((res.data ?? []).map(fmt.topScorer)).slice(0, limit);
            if (scorers.length === 0) {
                return say(`No scorer list is published for ${r.match.name}.`);
            }
            return ok({ competition: r.match.name, scorers });
        } catch (error) { return explain(error); }
    });

    server.registerTool("find_player", {
        title: "Find a player",
        description:
            "Search for a player by name and return their id, club and position. Player names "
            + "repeat, so the results are a list — pick from it rather than assuming the first.",
        inputSchema: {
            name: z.string().describe("Player name"),
            limit: z.number().int().min(1).max(50).optional().describe("How many, default 10")
        },
        annotations: { readOnlyHint: true, openWorldHint: true }
    }, async ({ name, limit = 10 }) => {
        try {
            const res = await call(() => api.players.search(name, { limit }));
            const players = (res.data ?? []).map(fmt.player);
            if (players.length === 0) return notFound("player", name);
            return ok({ query: name, players });
        } catch (error) { return explain(error); }
    });

    server.registerTool("get_squad", {
        title: "Get a team's squad",
        description: "The players registered to a team, optionally filtered by position.",
        inputSchema: {
            team: z.string().describe("Team name"),
            country: z.string().optional().describe("Country to disambiguate"),
            position: z.enum(["Goalkeepers", "Defenders", "Midfielders", "Forwards"]).optional()
                .describe("Filter to one position group"),
            limit: z.number().int().min(1).max(100).optional().describe("How many, default 50")
        },
        annotations: { readOnlyHint: true, openWorldHint: true }
    }, async ({ team, country, position, limit = 50 }) => {
        try {
            const r = await resolver.team(team, { country });
            if (r.reason === "no_match") return notFound("team", team, r);
            if (!r.match) return ambiguity("team", team, r.candidates, r.total);
            const res = await call(() => api.teams.players(r.match.id, { limit, ...(position ? { type: position } : {}) }));
            return ok({ team: r.match.name, squad: (res.data ?? []).map(fmt.player) });
        } catch (error) { return explain(error); }
    });

    // ---- Betting data (paid plans) ----------------------------------------------

    server.registerTool("get_odds", {
        title: "Get match odds",
        description:
            "Bookmaker odds for a match, by match id from get_fixtures. This is a paid feature "
            + "of the GOAL API — on a plan without it, the tool says so and links to pricing.",
        inputSchema: { match_id: z.string().describe("Match id, from get_fixtures") },
        annotations: { readOnlyHint: true, openWorldHint: true }
    }, async ({ match_id }) => {
        try {
            const res = await call(() => api.fixtures.odds(match_id));
            const rows = res.data ?? [];
            if (rows.length === 0) return say("No odds are published for that match.");
            return ok({ match_id, odds: rows });
        } catch (error) { return explain(error); }
    });

    server.registerTool("get_predictions", {
        title: "Get match predictions",
        description:
            "Model predictions for a match, by match id from get_fixtures. A paid feature of "
            + "the GOAL API. Coverage is uneven by design — predictions exist for some "
            + "competitions and none for others, so an empty result is a "
            + "real answer rather than a failure.",
        inputSchema: { match_id: z.string().describe("Match id, from get_fixtures") },
        annotations: { readOnlyHint: true, openWorldHint: true }
    }, async ({ match_id }) => {
        try {
            const res = await call(() => api.fixtures.predictions(match_id));
            const rows = res.data ?? [];
            if (!rows || (Array.isArray(rows) && rows.length === 0)) {
                return say("No predictions are published for that match. Coverage varies by competition.");
            }
            return ok({ match_id, predictions: rows });
        } catch (error) { return explain(error); }
    });

    // ---- News -------------------------------------------------------------------
    //
    // Registered only when the installed @goalapi/sdk knows about news. The MCP server
    // depends on the PUBLISHED SDK, so between this landing and the SDK release there
    // is a window where `api.news` does not exist -- and a tool advertised in
    // listTools that throws on first use is worse than one that is not there yet. It
    // appears on its own once the dependency is bumped.
    if (api.news) {
        server.registerTool("get_news", {
            title: "Get football news",
            description:
                "Recent news articles, newest first. Narrow by team, competition or match using "
                + "an id from find_team, find_competition or get_fixtures — or call it with no "
                + "arguments for the general feed. Coverage starts a few weeks back and articles "
                + "are kept for 30 days, so this answers \"what is being said now\", not history. "
                + "Bodies are trimmed to a summary; use the returned id with get_news_article for "
                + "the full text.",
            inputSchema: {
                team_id: z.string().optional().describe("Team id, from find_team"),
                league_id: z.string().optional().describe("Competition id, from find_competition"),
                match_id: z.string().optional().describe("Match id, from get_fixtures"),
                limit: z.number().int().min(1).max(50).optional().describe("How many articles (default 10)")
            },
            annotations: { readOnlyHint: true, openWorldHint: true }
        }, async ({ team_id, league_id, match_id, limit }) => {
            try {
                const res = await call(() => api.news.list({
                    teamId: team_id, leagueId: league_id, matchId: match_id, limit: limit ?? 10
                }));
                const rows = res.data ?? [];
                if (rows.length === 0) {
                    // An empty feed is a real answer here, not a failure: the filters are
                    // narrow and the archive is short.
                    return say(
                        "No articles match that. News coverage goes back a few weeks only, and a "
                        + "team or competition outside the carried fixtures may have none at all."
                    );
                }
                return ok({ articles: rows.map(fmt.newsArticle) });
            } catch (error) { return explain(error); }
        });

        server.registerTool("get_news_article", {
            title: "Read one news article",
            description:
                "The full text of one article, by the id returned from get_news. Use it when the "
                + "summary is not enough to answer the question.",
            inputSchema: { article_id: z.string().describe("Article id, from get_news") },
            annotations: { readOnlyHint: true, openWorldHint: true }
        }, async ({ article_id }) => {
            try {
                const res = await call(() => api.news.get(article_id));
                const a = res.data;
                if (!a) return say("No article with that id. Ids from get_news expire with the 30-day retention.");
                return ok({
                    ...fmt.newsArticle(a),
                    content: a.content
                });
            } catch (error) { return explain(error); }
        });
    }

    // ---- Meta -------------------------------------------------------------------

    server.registerTool("get_quota", {
        title: "Check remaining API quota",
        description:
            "How much of this API key's allowance is left, and when it resets. Worth checking "
            + "before a long run of lookups, since every tool call here spends one request.",
        inputSchema: {},
        annotations: { readOnlyHint: true, openWorldHint: true }
    }, async () => {
        try {
            // The quota lives in response headers, not in an endpoint, so the SDK's
            // snapshot is empty until something has been called. A cheap call primes it,
            // and costs exactly the one request it then reports on.
            //
            // IT MUST BE AN AUTHENTICATED ENDPOINT. `/public/*` answers with the draft
            // standard `RateLimit-*` headers rather than `X-RateLimit-*`, and the SDK
            // deliberately declines to capture from those -- its own comment says so.
            // Priming with status.coverage() therefore learned nothing and this tool
            // reported "this plan does not report a request quota" against a key that
            // plainly does (10,000/day, DAILY). `leagues.list` is the cheapest
            // authenticated read available.
            if (api.rateLimit?.limit === null || api.rateLimit?.limit === undefined) {
                await call(() => api.leagues.list({ limit: 1 }));
            }
            const { limit, remaining, reset, type } = api.rateLimit ?? {};
            if (limit === null || limit === undefined) {
                return say("This plan does not report a request quota.");
            }
            return ok({
                limit,
                remaining,
                used: Number.isFinite(limit) && Number.isFinite(remaining) ? limit - remaining : null,
                period: type,
                resets_at: reset ? new Date(reset * 1000).toISOString() : null
            });
        } catch (error) { return explain(error); }
    });



    server.registerTool("get_coverage", {
        title: "Check what data exists",
        description:
            "What the GOAL API actually carries — total competitions, countries, teams and "
            + "fixtures. Use this before telling a user something is unavailable, and to check "
            + "whether a competition is covered at all.",
        inputSchema: {},
        annotations: { readOnlyHint: true, openWorldHint: true }
    }, async () => {
        try {
            const res = await call(() => api.status.coverage());
            return ok(res.data ?? res);
        } catch (error) { return explain(error); }
    });

    return server;
}
