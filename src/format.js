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

/**
 * The clock, only when there is one.
 *
 * Present on every fixture the API has updated since 2026-09-11; null on older rows. Kept
 * out of the object entirely when absent, so an assistant reading a scheduled match sees
 * no clock rather than a clock full of nulls it might describe as "0th minute".
 */
function clock(f) {
    if (!f || (f.matchPeriod === null || f.matchPeriod === undefined)) return {};
    return {
        clock: {
            minute: f.matchMinute ?? null,
            elapsed: f.matchElapsed ?? null,
            extra: f.matchExtra ?? null,
            period: f.matchPeriod,
            updatedAt: f.clockUpdatedAt ?? null
        }
    };
}

export function fixture(f) {
    if (!f) return null;
    return {
        id: f.id,
        kickoff: f.kickoffUtc ?? `${f.matchDate}T${f.matchTime ?? "00:00"}Z`,
        status: f.matchStatus,
        live: isLive(f),
        ...clock(f),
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

/**
 * A head-to-head match, which is NOT the same shape as a fixture.
 *
 * `/h2h` returns the upstream provider's own JSON rather than our normalised rows:
 * snake_case keys (`match_hometeam_score`), scores as strings, and badge URLs pointing
 * at `apiv3.apifootball.com` rather than our media host. Running `fixture()` over it
 * yields an object of undefineds -- silently, since every field simply misses.
 *
 * `match_live` is present here too, and is ignored here too, for the same reason: the
 * provider sets it on finished matches.
 */
export function h2hMatch(m) {
    if (!m) return null;
    const h = m.match_hometeam_score;
    const a = m.match_awayteam_score;
    const played = h !== "" && h !== null && h !== undefined && a !== "" && a !== null && a !== undefined;
    return {
        date: m.match_date,
        competition: m.league_name || null,
        home: m.match_hometeam_name,
        away: m.match_awayteam_name,
        score: played ? `${h}-${a}` : null,
        status: m.match_status || null
    };
}

/**
 * Summarise a head-to-head record into the answer people actually want.
 *
 * "They have met 10 times, Arsenal have won 4" is the question; ten raw rows are the
 * evidence for it. Both are returned, the summary first.
 */
export function h2hSummary(data) {
    const matches = (data?.directMatches ?? []).map(h2hMatch).filter(Boolean);
    const t1 = data?.team1Name;
    const t2 = data?.team2Name;
    let t1Wins = 0, t2Wins = 0, draws = 0;
    for (const m of matches) {
        if (!m.score) continue;
        const [h, a] = m.score.split("-").map(Number);
        if (!Number.isFinite(h) || !Number.isFinite(a)) continue;
        const homeIsT1 = m.home === t1;
        if (h === a) draws += 1;
        else if ((h > a) === homeIsT1) t1Wins += 1;
        else t2Wins += 1;
    }
    return {
        teams: [t1, t2],
        played: matches.filter((m) => m.score).length,
        [`${t1} wins`]: t1Wins,
        [`${t2} wins`]: t2Wins,
        draws,
        matches
    };
}

export function player(p) {
    if (!p) return null;
    return {
        id: p.id,
        name: p.name ?? p.playerName,
        team: p.teamName ?? p.team?.name ?? null,
        ...(p.position ? { position: p.position } : {}),
        ...(p.age ? { age: p.age } : {}),
        ...(p.number ? { number: p.number } : {})
    };
}

/**
 * A top-scorer row.
 *
 * Fourteen fields arrive, of which four matter. The rest are internal keys
 * (`playerKey`, `teamKey`, `leagueId`) and row timestamps -- pure token cost, and
 * `playerKey` is a provider identifier that means nothing through our API.
 *
 * `goals` and `assists` are STRINGS, as in the standings rows: a model sorting or summing
 * them as text gets 9 above 10. Coerced here.
 *
 * The rows are NOT returned in rank order -- the first row of La Liga's list is place 4 --
 * so the caller sorts. A "top scorers" list that does not start at the top is worse than
 * no list, because it reads as authoritative.
 */
export function topScorer(r) {
    if (!r) return null;
    const n = (v) => (v === null || v === undefined || v === "" ? null : (Number.isFinite(Number(v)) ? Number(v) : v));
    return {
        rank: n(r.playerPlace),
        player: r.playerName,
        team: r.teamName,
        goals: n(r.goals),
        assists: n(r.assists),
        ...(n(r.penaltyGoals) ? { penalties: n(r.penaltyGoals) } : {})
    };
}

/**
 * One article, trimmed for a model's context.
 *
 * The body is the problem: articles run to 5,000 characters, and twenty of them is a
 * context window spent on text the user did not ask to have read aloud. The summary is
 * the first paragraph, which is where this source puts the substance, and `content` is
 * dropped in the list view. get_news returns ids, so a follow-up can fetch the full
 * article when it actually matters.
 */
export function newsArticle(n) {
    if (!n) return null;
    const body = typeof n.content === "string" ? n.content.trim() : "";
    const firstPara = body.split(/\n\s*\n/)[0] ?? "";
    return {
        id: n.id,
        title: n.title,
        summary: firstPara.length > 400 ? `${firstPara.slice(0, 400)}\u2026` : firstPara,
        published_at: n.publishedAt,
        ...(n.teamName ? { team: n.teamName } : {}),
        ...(n.leagueName ? { competition: n.leagueName } : {}),
        ...(n.matchId ? { match_id: n.matchId } : {}),
        ...(Array.isArray(n.sources) && n.sources.length ? { sources: n.sources } : {})
    };
}

export function sortByRank(rows) {
    return [...rows].sort((a, b) => {
        const ar = a?.rank, br = b?.rank;
        if (typeof ar === "number" && typeof br === "number") return ar - br;
        // Fall back to goals when a rank is missing, so the list still leads with the top.
        return (b?.goals ?? 0) - (a?.goals ?? 0);
    });
}
