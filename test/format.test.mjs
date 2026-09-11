import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "../src/format.js";

const base = {
    id: "f1", kickoffUtc: "2026-09-11T17:30:00.000Z", matchStatus: "LIVE",
    leagueName: "Challenge League", countryName: "Switzerland",
    homeTeamName: "A", awayTeamName: "B", homeTeamScore: "1", awayTeamScore: "0"
};

test("a live fixture carries its clock", () => {
    const out = fixture({ ...base, matchMinute: "45+2", matchElapsed: 45, matchExtra: 2, matchPeriod: "FIRST_HALF", clockUpdatedAt: "2026-09-11T18:17:40.512Z" });
    assert.deepEqual(out.clock, { minute: "45+2", elapsed: 45, extra: 2, period: "FIRST_HALF", updatedAt: "2026-09-11T18:17:40.512Z" });
});

test("a fixture without a clock has no clock key, not a clock of nulls", () => {
    // Rows last updated before the clock existed, and scheduled matches: an assistant
    // must not be handed { elapsed: null } to describe as "the 0th minute".
    const out = fixture({ ...base, matchStatus: "SCHEDULED", matchPeriod: null, matchElapsed: null });
    assert.equal("clock" in out, false);
});
