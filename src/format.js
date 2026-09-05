/**
 * Projections from API payloads to what a model actually needs.
 *
 * TOKENS ARE THE BUDGET HERE. A fixture comes back with 43 fields -- badge URLs, league
 * logos, provider apiIds, created/updated timestamps, half-time and extra-time and
 * penalty scores, plus fully nested `league`, `homeTeam` and `awayTeam` objects. Handing
 * that to a model costs roughly 600 tokens per match, so a 50-match list is 30k tokens
 * of context spent before the question is even considered. Projected, a fixture is about
 * nine fields and a tenth of the cost.
 *
 * This is not only about cost. Every field the model can see is a field it can reason
 * from, and two of them are actively misleading -- see `matchLive` below.
 */

/**
 * NEVER expose `matchLive`.
 *
 * The upstream provider sets `match_live=1` on matches that have already finished. This
 * codebase learned that the hard way and its own comments say so: only `matchStatus` is
 * trustworthy. A model handed both fields will reconcile them by guessing, and a
 * confident "this match is live now" about a game that ended on Tuesday is exactly the
 * kind of wrong answer nothing downstream marks as suspect.
 *
 * So liveness is derived here, once, from the status alone.
 */
const LIVE_STATUSES = new Set(["LIVE", "IN_PLAY", "HALFTIME", "HALF_TIME", "PAUSED"]);

export function isLive(fixture) {
    return LIVE_STATUSES.has(String(fixture?.matchStatus ?? "").toUpperCase());
}

/** A score only exists once there is one; nulls read better as a dash than as "null". */
function score(fixture) {
    const { homeTeamScore: h, awayTeamScore: a } = fixture;
    if (h === null || h === undefined || a === null || a === undefined) return null;
    return `${h}-${a}`;
}

export function fixture(f) {
    if (!f) return null;
    return {
        id: f.id,
        kickoff: f.kickoffUtc ?? `${f.matchDate}T${f.matchTime ?? "00:00"}Z`,
        status: f.matchStatus,
        live: isLive(f),
        competition: f.leagueName,
        country: f.countryName,
        home: f.homeTeamName,
        away: f.awayTeamName,
        score: score(f),
        ...(f.matchRound ? { round: f.matchRound } : {}),
        ...(f.matchStadium ? { venue: f.matchStadium } : {})
    };
}

export function team(t) {
    if (!t) return null;
    return {
        id: t.id,
        name: t.name,
        country: typeof t.country === "string" ? t.country : t.country?.name ?? null,
        ...(t.founded ? { founded: t.founded } : {}),
        ...(t.venueName ? { venue: t.venueName } : {})
    };
}

export function league(l) {
    if (!l) return null;
    return {
        id: l.id,
        name: l.name,
        country: l.country?.name ?? l.countryName ?? null,
        ...(l.season ? { season: l.season } : {})
    };
}

/**
 * Every numeric in a standings row arrives as a STRING -- `"points": "6"`, `"position": "1"`.
 *
 * Left alone, a model comparing "10" and "9" as strings gets the table upside down, and
 * a sum over a column silently concatenates. Coerced once here rather than hoped for.
 */
function num(value) {
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : value;
}

export function standingRow(r) {
    if (!r) return null;
    return {
        position: num(r.overallLeaguePosition),
        team: r.teamName ?? r.team?.name,
        // `overallLeaguePlayed` -- our API corrects the upstream provider's long-standing
        // "Payed" misspelling, so the obvious guess reads undefined and the column
        // vanishes from the table without any error being raised.
        played: num(r.overallLeaguePlayed),
        won: num(r.overallLeagueW),
        drawn: num(r.overallLeagueD),
        lost: num(r.overallLeagueL),
        gf: num(r.overallLeagueGF),
        ga: num(r.overallLeagueGA),
        points: num(r.overallLeaguePTS),
        // Answers "are they going down" and "did they qualify", which is most of what a
        // person asks a league table.
        ...(r.overallPromotion ? { note: r.overallPromotion } : {})
    };
}

export function event(e) {
    if (!e) return null;
    return {
        minute: e.timeElapsed ?? e.minute,
        type: e.type ?? e.eventType,
        team: e.teamName,
        player: e.playerName ?? e.player,
        ...(e.assistName ? { assist: e.assistName } : {}),
        ...(e.detail ? { detail: e.detail } : {})
    };
}
