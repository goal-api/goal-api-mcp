import { test } from "node:test";
import assert from "node:assert/strict";
import { scoreCandidate, pick, countryOf } from "../src/resolver.js";

/**
 * Fixtures copied from the live API, not invented. The whole point of these tests is
 * that the real data is ambiguous in ways a made-up fixture would not be.
 */
const LEAGUES_PREMIER = [
    { id: "l1", name: "Premier League", countryName: "England", popularity: 95 },
    { id: "l2", name: "Premier League", countryName: "Russia", popularity: 85 },
    { id: "l3", name: "Premier League", countryName: "Ukraine", popularity: 85 },
    { id: "l4", name: "Premiership", countryName: "Scotland", popularity: 85 },
    { id: "l5", name: "Premiership Women", countryName: "Northern Ireland", popularity: 50 },
    { id: "l6", name: "Calcutta Premier Division", countryName: "India", popularity: 20 }
];

const TEAMS_ARSENAL = [
    { id: "t1", name: "Arizona Arsenal Women", country: "USA" },
    { id: "t2", name: "Arsenal FC", country: "England" },
    { id: "t3", name: "Arsenal FC", country: "Argentina" },
    { id: "t4", name: "Arsenal FC", country: "Belarus" },
    { id: "t5", name: "Arsenal FC W", country: "England" },
    { id: "t6", name: "Arsenal II", country: "Belarus" }
];

test("countryOf reads both shapes the API actually returns", () => {
    // Leagues nest country as an object; teams return a bare string. A resolver written
    // against one shape silently reads undefined for the other.
    assert.equal(countryOf({ country: { name: "England" } }), "England");
    assert.equal(countryOf({ country: "England" }), "England");
    assert.equal(countryOf({ countryName: "England" }), "England");
    assert.equal(countryOf(null), null);
});

test("an exact name match outranks a partial one", () => {
    const exact = scoreCandidate({ name: "Arsenal FC" }, "arsenal");
    const partial = scoreCandidate({ name: "Arizona Arsenal Women" }, "arsenal");
    assert.ok(exact > partial, `${exact} should beat ${partial}`);
});

test("club suffixes are ignored so 'Arsenal' matches 'Arsenal FC' exactly", () => {
    assert.equal(scoreCandidate({ name: "Arsenal FC" }, "Arsenal"), 100);
});

test("a non-match scores null rather than zero", () => {
    // Zero would survive a `.filter(Boolean)` in some future refactor and put an
    // unrelated club at the bottom of a candidate list, where it can still be picked.
    assert.equal(scoreCandidate({ name: "Liverpool" }, "arsenal"), null);
});

test("REFUSES to pick between four clubs called Arsenal FC", () => {
    // The failure this file exists to prevent: answering about Arsenal of Argentina
    // while the user meant England, and doing it with no signal that a choice was made.
    const result = pick(TEAMS_ARSENAL, "Arsenal");
    assert.equal(result.match, null);
    assert.equal(result.reason, "ambiguous");
    assert.ok(result.candidates.length >= 3);
});

test("a country hint resolves that same ambiguity", () => {
    const result = pick(TEAMS_ARSENAL, "Arsenal", { country: "England" });
    assert.equal(result.reason, "clear_winner");
    assert.equal(result.match.id, "t2");
    assert.equal(countryOf(result.match), "England");
});

test("the senior side outranks the women's and reserve teams", () => {
    const result = pick(TEAMS_ARSENAL, "Arsenal", { country: "England" });
    assert.equal(result.match.name, "Arsenal FC");
    assert.notEqual(result.match.name, "Arsenal FC W");
});

test("but asking for the women's team still reaches it", () => {
    // The penalty must be liftable, or half the database becomes unreachable.
    const result = pick(TEAMS_ARSENAL, "Arsenal Women", { country: "England" });
    assert.ok(result.match, "expected a match for an explicit women's query");
    assert.match(result.match.name, /W/);
});

test("popularity alone does NOT resolve four equally-named leagues", () => {
    // England 95 vs Russia 85 is a 1-point scoring gap after scaling -- deliberately
    // below the margin. Popularity is a prior, not evidence, and must not silently
    // decide a question the user can clarify in three words.
    const result = pick(LEAGUES_PREMIER, "Premier League");
    assert.equal(result.match, null);
    assert.equal(result.reason, "ambiguous");
});

test("a country hint picks the English Premier League", () => {
    const result = pick(LEAGUES_PREMIER, "Premier League", { country: "England" });
    assert.equal(result.match.id, "l1");
});

test("an unmatchable query says no_match, not ambiguous", () => {
    const result = pick(LEAGUES_PREMIER, "Bundesliga");
    assert.equal(result.match, null);
    assert.equal(result.reason, "no_match");
    assert.equal(result.candidates.length, 0);
});

test("a single candidate resolves without needing a margin", () => {
    const result = pick([{ id: "x", name: "Bundesliga", countryName: "Germany" }], "Bundesliga");
    assert.equal(result.reason, "unique");
    assert.equal(result.match.id, "x");
});

test("accents and punctuation do not block a match", () => {
    assert.ok(scoreCandidate({ name: "Atlético Madrid" }, "Atletico Madrid") >= 100);
    assert.ok(scoreCandidate({ name: "Borussia M'gladbach" }, "Borussia Mgladbach") >= 100);
});

test("the shared cache cannot serve one tenant from another's entries", async () => {
    // The multi-tenancy boundary, asserted at the unit level so it does not depend on a
    // live key. No plan restricts leagues today, but that is a config row rather than a
    // guarantee -- the partition must hold regardless of what that row says.
    const { Resolver } = await import("../src/resolver.js");
    const seen = [];
    const api = {
        leagues: { list: async ({ search }) => { seen.push(search); return { data: [{ id: "l1", name: "Bundesliga", countryName: "Germany" }] }; } }
    };
    const a = new Resolver(api, { tenant: "tenant-a" });
    const b = new Resolver(api, { tenant: "tenant-b" });

    await a.league("Bundesliga");
    await a.league("Bundesliga");
    assert.equal(seen.length, 1, "tenant A should hit its own cache on the second call");

    await b.league("Bundesliga");
    assert.equal(seen.length, 2, "tenant B must NOT be served from tenant A's entry");
});
