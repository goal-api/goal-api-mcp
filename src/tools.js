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
function ambiguity(kind, query, candidates) {
    const options = candidates.slice(0, 8).map((c) => {
        const item = c.item ?? c;
        return `  - ${item.name} (${countryOf(item) ?? "unknown country"})`;
    });
    return say(
        `"${query}" matches ${candidates.length} ${kind}s and it is not clear which is meant:\n`
        + `${options.join("\n")}\n\n`
        + `Ask the user which one, or call this tool again with the "country" argument set.`
    );
}

function notFound(kind, query) {
    return say(
        `No ${kind} matches "${query}". Check the spelling, or use get_coverage to see `
        + `which competitions this API carries.`
    );
}

export function registerTools(server, api) {
    const resolver = new Resolver(api);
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
            if (r.reason === "no_match") return notFound("competition", name);
            if (!r.match) return ambiguity("competition", name, r.candidates);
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
            if (r.reason === "no_match") return notFound("team", name);
            if (!r.match) return ambiguity("team", name, r.candidates);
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
            + "YYYY-MM-DD.",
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
            const params = { limit, ...(from ? { from } : {}), ...(to ? { to } : {}), ...(status ? { status } : {}) };

            if (team) {
                const r = await resolver.team(team, { country });
                if (r.reason === "no_match") return notFound("team", team);
                if (!r.match) return ambiguity("team", team, r.candidates);
                const res = await call(() => api.teams.fixtures(r.match.id, params));
                return ok({ team: r.match.name, matches: (res.data ?? []).map(fmt.fixture) });
            }

            if (competition) {
                const r = await resolver.league(competition, { country });
                if (r.reason === "no_match") return notFound("competition", competition);
                if (!r.match) return ambiguity("competition", competition, r.candidates);
                const res = await call(() => api.leagues.fixtures(r.match.id, params));
                return ok({ competition: r.match.name, matches: (res.data ?? []).map(fmt.fixture) });
            }

            const res = await call(() => api.fixtures.list(params));
            return ok({ matches: (res.data ?? []).map(fmt.fixture) });
        } catch (error) { return explain(error); }
    });

    server.registerTool("get_live_matches", {
        title: "Get matches in play",
        description:
            "Matches currently being played, optionally limited to one competition. Liveness "
            + "comes from match status, which is the only trustworthy signal for it.",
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
                if (r.reason === "no_match") return notFound("competition", competition);
                if (!r.match) return ambiguity("competition", competition, r.candidates);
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
            if (r.reason === "no_match") return notFound("competition", competition);
            if (!r.match) return ambiguity("competition", competition, r.candidates);
            const res = await call(() => api.standings.get(r.match.id, {}));
            const rows = (res.data ?? []).map(fmt.standingRow);
            if (rows.length === 0) {
                return say(`No table is available for ${r.match.name} — it may be a cup competition, or the season may not have started.`);
            }
            return ok({ competition: r.match.name, country: countryOf(r.match), table: rows });
        } catch (error) { return explain(error); }
    });

    // ---- Meta -------------------------------------------------------------------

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
