import { withRetry } from "./client.js";

/**
 * Turning a name into an id.
 *
 * THIS FILE IS THE PRODUCT. Every id in the GOAL API is an opaque cuid --
 * `cmr77dvhg0018rx06z11d3k9z` -- and no model can guess one. Without resolution, every
 * question becomes a list-then-filter dance the model gets wrong, and the server is
 * worse than no server.
 *
 * The hard part is not matching, it is REFUSING TO GUESS. Measured against production:
 *
 *   "premier"  -> 68 leagues, four named some variant of "Premier League"
 *                 (England 95, Russia 85, Ukraine 85, Scotland 85)
 *   "arsenal"  -> 16 teams, four named exactly "Arsenal FC"
 *                 (England, Argentina, Belarus, ...) plus "Arsenal FC W" and "Arsenal II"
 *
 * A first-match resolver answers questions about Arsenal of Argentina while the user
 * meant Arsenal of England, and does it confidently. A wrong answer delivered with
 * certainty is the worst thing this server can produce -- worse than an error, because
 * nothing downstream marks it as suspect. So when the field is genuinely close, this
 * returns the candidates and lets the model ask.
 */

/** Strip the noise that differs between how people write a club and how a feed does. */
function normalise(value) {
    return String(value ?? "")
        .toLowerCase()
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "")
        .replace(/[.'’\-_]/g, "")
        .replace(/\b(fc|cf|afc|sc|ac|ss|as|sv|fk|bk|if)\b/g, "")
        .replace(/\s+/g, " ")
        .trim();
}

/**
 * Secondary sides, women's teams and youth squads share their club's name.
 *
 * "Arsenal FC W", "Arsenal II", "Barcelona U19" all match a search for the club, and a
 * user asking about "Arsenal" means the senior men's side unless they said otherwise.
 * Penalised rather than excluded: somebody asking for "Arsenal women" must still be able
 * to reach them, so the penalty lifts as soon as the query says so.
 */
const SECONDARY = /\b(w|women|womens|ii|iii|b|u\d{2}|reserve|reserves|youth|academy|fem)\b/;

function isSecondary(name) {
    return SECONDARY.test(normalise(name).replace(/\s+/g, " "));
}

/**
 * Score one candidate against the query.
 *
 * Returns null for a non-match so the caller can drop it. The weights are ordered by how
 * much evidence each carries: an exact name match outranks everything, an explicit
 * country hint from the caller outranks popularity, and popularity only ever breaks a
 * tie between otherwise equal candidates.
 */
export function scoreCandidate(candidate, query, { country, popularity = 0 } = {}) {
    const name = normalise(candidate.name);
    const q = normalise(query);
    if (!q) return null;

    let score;
    if (name === q) score = 100;
    else if (name.startsWith(q)) score = 60;
    else if (name.includes(q)) score = 30;
    else if (q.includes(name) && name.length > 2) score = 20;
    else return null;

    // The caller said which country. That is the strongest disambiguator available and
    // it beats every popularity signal -- an explicit hint is evidence, popularity is
    // a prior.
    const candidateCountry = normalise(
        typeof candidate.country === "string" ? candidate.country : candidate.country?.name ?? candidate.countryName
    );
    if (country) {
        const wanted = normalise(country);
        if (candidateCountry === wanted) score += 50;
        else if (candidateCountry.includes(wanted) || wanted.includes(candidateCountry)) score += 25;
        else score -= 30;
    }

    // Secondary sides, handled SYMMETRICALLY.
    //
    // Penalising "Arsenal FC W" on a bare "Arsenal" query is only half the job: on
    // "Arsenal Women" the senior side and the women's side then score identically, the
    // margin check refuses, and the women's team becomes unreachable through the very
    // query that names it. So the intent cuts both ways -- a query that asks for a
    // secondary side promotes them and demotes the senior team.
    const wantsSecondary = SECONDARY.test(q);
    const candidateSecondary = isSecondary(candidate.name);
    if (candidateSecondary && !wantsSecondary) score -= 40;
    else if (!candidateSecondary && wantsSecondary) score -= 25;
    else if (candidateSecondary && wantsSecondary) score += 10;

    score += Math.min(10, (Number(popularity) || 0) / 10);
    return score;
}

/**
 * Pick a winner, or decline.
 *
 * `margin` is the whole safety property: a winner must be clearly ahead of the runner-up,
 * not merely first after a sort. Four teams called "Arsenal FC" in four countries all
 * score identically, and that is precisely the case that must NOT resolve silently.
 */
export function pick(candidates, query, { country, margin = 15 } = {}) {
    const scored = candidates
        .map((c) => ({ item: c, score: scoreCandidate(c, query, { country, popularity: c.popularity }) }))
        .filter((c) => c.score !== null)
        .sort((a, b) => b.score - a.score);

    if (scored.length === 0) return { match: null, candidates: [], reason: "no_match" };
    if (scored.length === 1) return { match: scored[0].item, candidates: scored, reason: "unique" };

    const [best, runnerUp] = scored;
    if (best.score - runnerUp.score >= margin) {
        return { match: best.item, candidates: scored, reason: "clear_winner" };
    }
    return { match: null, candidates: scored, reason: "ambiguous" };
}

/** Where the country lives differs by resource, so read it in one place. */
export function countryOf(item) {
    if (!item) return null;
    if (typeof item.country === "string") return item.country;
    return item.country?.name ?? item.countryName ?? null;
}

/**
 * A small TTL cache.
 *
 * Resolution happens on nearly every tool call, and an uncached resolver would double
 * the customer's quota spend to answer the same questions. Keyed on the query so a
 * repeated "Premier League" costs one request per TTL, not one per question.
 */
class TtlCache {
    constructor(ttlMs = 10 * 60 * 1000, max = 2000) {
        this.ttl = ttlMs;
        this.max = max;
        this.entries = new Map();
    }

    get(key) {
        const hit = this.entries.get(key);
        if (!hit) return undefined;
        if (Date.now() > hit.expires) {
            this.entries.delete(key);
            return undefined;
        }
        return hit.value;
    }

    set(key, value) {
        // Oldest-first eviction. Insertion order is Map's iteration order, so the first
        // key is the oldest.
        if (this.entries.size >= this.max) {
            this.entries.delete(this.entries.keys().next().value);
        }
        this.entries.set(key, { value, expires: Date.now() + this.ttl });
    }
}

/**
 * Shared across every request in the hosted server, and PARTITIONED BY TENANT.
 *
 * Sharing matters: in the hosted deployment a server is built per request, so a
 * per-instance cache would be cold every single time and every question would pay for
 * its own resolution.
 *
 * Partitioning matters more. League and team listings are identical for every customer
 * *today* -- no plan sets `allowedLeagues` or `allowedCountries`, both are empty on all
 * four tiers. But that is a row in a config table, not a guarantee, and the day somebody
 * restricts a plan a globally shared cache would serve one tenant's entitlements to
 * another. A leak that arrives via a config change nobody connected to this file is the
 * kind that goes unnoticed, so the boundary is structural: entries are namespaced by
 * tenant and cannot cross.
 */
const sharedCache = new TtlCache();

export class Resolver {
    constructor(api, { ttlMs, cache, tenant = "default" } = {}) {
        this.api = api;
        this.cache = cache ?? (ttlMs ? new TtlCache(ttlMs) : sharedCache);
        this.tenant = tenant;
    }

    /**
     * How complete the candidate list is.
     *
     * The API's `search` is a plain SUBSTRING match returning results in alphabetical
     * order, so two things follow that the caller has to know about:
     *
     *   - "Man United" matches NOTHING, because it is not a substring of "Manchester
     *     United". Colloquial names are how people actually talk.
     *   - "United" matches 415 teams and we can see 50 of them, alphabetically. The club
     *     somebody meant is very often past the cut -- Manchester United is not in the
     *     first 100 of either "United" or "Man".
     *
     * Neither is fixable from this side, and pretending otherwise produces the worst
     * possible answer: "No team matches Man United", which a model relays as "they do not
     * have Manchester United". Recording the truncation lets the tool say what is
     * actually true instead.
     */
    async _searchWithMeta(kind, query, extra = {}) {
        const key = `${this.tenant}:${kind}:${normalise(query)}:${JSON.stringify(extra)}`;
        const cached = this.cache.get(key);
        if (cached) return cached;

        // Server-side search rather than listing everything: 1,019 leagues and 16,114
        // teams is not a payload to pull per question.
        const res = await withRetry(() =>
            this.api[kind].list({ search: query, limit: 50, ...extra })
        );
        const rows = res?.data ?? [];
        const total = Number(res?.pagination?.total ?? rows.length);
        const meta = { rows, total, truncated: total > rows.length };
        this.cache.set(key, meta);
        return meta;
    }

    async _resolve(kind, query, { country } = {}) {
        let meta = await this._searchWithMeta(kind, query, {});

        // Nothing matched the phrase. Try its most distinctive word before giving up --
        // "Nottingham Forest" is reachable from "Nott", and a single-word retry rescues
        // the whole class of queries where somebody typed a name the feed spells
        // differently. It cannot rescue "Man United", and the result carries that.
        if (meta.rows.length === 0) {
            const tokens = normalise(query).split(" ").filter((t) => t.length >= 3);
            const longest = tokens.sort((a, b) => b.length - a.length)[0];
            if (longest && longest !== normalise(query)) {
                meta = await this._searchWithMeta(kind, longest, {});
            }
        }

        const result = pick(meta.rows, query, { country });
        // Carried so the tool can distinguish "there is no such club" from "there are 415
        // and I can only see 50 of them" -- opposite answers for the user.
        return { ...result, total: meta.total, truncated: meta.truncated };
    }

    async league(query, opts = {}) {
        return this._resolve("leagues", query, opts);
    }

    async team(query, opts = {}) {
        return this._resolve("teams", query, opts);
    }
}
