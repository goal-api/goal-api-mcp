import { GoalApi, RateLimitError } from "@goalapi/sdk";

/**
 * The GOAL API client, with the one behaviour an MCP server needs that a plain SDK
 * call does not: surviving a 429.
 *
 * WHY THIS MATTERS MORE HERE THAN IN AN SDK. A human calling the API makes one request
 * and reads the error. A model calling it makes three to five per question and often
 * issues them in parallel, which is exactly the shape that trips a burst ceiling. The
 * production numbers say this is not hypothetical: 43 accounts took 100,719 rate-limited
 * responses on /fixtures/live in thirty days, 87,810 of them from the three largest
 * customers on the book -- and those were ordinary integrations, not agents.
 *
 * A 429 that reaches the model is worse than a slow answer. It reads as "the football
 * API is broken", the model says so to the user, and the support ticket is about the
 * wrong thing entirely.
 */

/** Two ceilings sit above this client. Both are short, so the waits are short. */
const MAX_ATTEMPTS = 4;
const BASE_DELAY_MS = 400;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Retry only on 429, and prefer the server's own `retryAfter` over a guess.
 *
 * Nothing else is retried. A 404 is an answer, a 403 is a plan boundary, and a 400 is a
 * bad argument the model should see and correct -- retrying any of them just spends the
 * customer's quota to arrive at the same response, three times slower.
 */
export async function withRetry(fn, { maxAttempts = MAX_ATTEMPTS } = {}) {
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
            return await fn();
        } catch (error) {
            if (!(error instanceof RateLimitError) || attempt === maxAttempts) throw error;
            lastError = error;
            // `retryAfter` is seconds when the server sends it. Full jitter on the
            // fallback, because a model firing parallel tool calls produces a burst of
            // retries that would otherwise re-collide in lockstep.
            const serverHint = Number(error.retryAfter);
            const delay = Number.isFinite(serverHint) && serverHint > 0
                ? serverHint * 1000
                : Math.random() * BASE_DELAY_MS * 2 ** (attempt - 1);
            await sleep(delay);
        }
    }
    throw lastError;
}

export function createClient({ apiKey, baseUrl } = {}) {
    const key = apiKey || process.env.GOAL_API_KEY;
    if (!key) {
        throw new Error(
            "GOAL_API_KEY is not set. Create a key at https://goal-api.com/dashboard and put it in "
            + 'your MCP client config, e.g. "env": { "GOAL_API_KEY": "gapi_..." }.'
        );
    }
    return new GoalApi({ apiKey: key, ...(baseUrl ? { baseUrl } : {}) });
}
