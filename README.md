# GOAL API — MCP Server

Official [Model Context Protocol](https://modelcontextprotocol.io) server for the
[GOAL API](https://goal-api.com). Gives an AI assistant football fixtures, live scores,
league tables, squads, statistics, odds and predictions.

Ask *"how did Arsenal do last week?"* and the assistant answers, without you ever
handling an id.

## Install

You need a GOAL API key — create one free at
[goal-api.com/dashboard](https://goal-api.com/dashboard).

### Hosted (recommended — nothing to install)

```json
{
  "mcpServers": {
    "goal-api": {
      "url": "https://mcp.goal-api.com/mcp",
      "headers": { "Authorization": "Bearer gapi_your_key_here" }
    }
  }
}
```

### Local (stdio)

If you would rather run it yourself — air-gapped networks, or pinning a version:

```json
{
  "mcpServers": {
    "goal-api": {
      "command": "npx",
      "args": ["-y", "@goalapi/mcp"],
      "env": { "GOAL_API_KEY": "gapi_your_key_here" }
    }
  }
}
```

Both speak the same tools. The hosted server runs the same code over Streamable HTTP,
reading your key from the `Authorization` header on each request rather than from the
environment.

## Tools

| Tool | What it answers |
|---|---|
| `find_competition` | "Do you cover the Eredivisie?" — name → id, country, season |
| `find_team` | "Which Arsenal?" — name → id, country, venue |
| `find_player` | Search players by name → id, club, position |
| `get_fixtures` | Upcoming matches and past results, by team or competition |
| `get_live_matches` | What is being played right now |
| `get_match` | One match in full: score, goals, cards, lineups, statistics |
| `get_standings` | A league table |
| `get_head_to_head` | "Who wins more?" — meetings, record, recent scores |
| `get_top_scorers` | Leading goalscorers in a competition |
| `get_squad` | A team's players, optionally by position |
| `get_odds` | Bookmaker odds for a match *(paid feature)* |
| `get_predictions` | Model predictions for a match *(paid feature)* |
| `get_quota` | How much of your allowance is left, and when it resets |
| `get_coverage` | What the API carries, before you claim something is missing |

Every tool is read-only. The GOAL API's data endpoints are `GET`-only, so there is
nothing here that can change your account or your data.

## You never need an id

GOAL API ids are opaque (`cmr77dvhg0018rx06z11d3k9z`). No model can guess one, so every
tool takes a **name** and resolves it.

Names are not unique, and this server does not pretend otherwise. There are four clubs
called **Arsenal FC** — England, Argentina, Belarus and more — and several countries have
a **Premier League**. Asked for a bare `"Arsenal"`, the server replies:

```
"Arsenal" matches 6 teams and it is not clear which is meant:
  - Arsenal FC (England)
  - Arsenal FC (Argentina)
  - Arsenal FC (Belarus)
  ...

Ask the user which one, or call this tool again with the "country" argument set.
```

It asks instead of guessing, because a confidently wrong answer about the wrong Arsenal
is worse than a question. Pass `country` and it resolves immediately.

Women's and reserve sides are ranked below the senior team, and reachable by naming them
(`"Arsenal Women"`).

## Rate limits

Every tool call is one billed request against your plan. An assistant answering a single
question typically makes two to four.

The server retries `429`s with backoff, preferring the server's own `Retry-After`.
Nothing else is retried — a `404` is an answer and a `403` is a plan boundary, and
retrying either just spends quota to reach the same response.

If your key's plan doesn't include a dataset (odds and predictions are paid features),
the server says so in words, with a link, rather than surfacing a raw `403`.

`get_quota` reports the allowance directly:

```json
{ "limit": 10000, "remaining": 9836, "used": 164,
  "period": "DAILY", "resets_at": "2026-09-06T00:00:00.000Z" }
```

## Running the hosted server yourself

```bash
PORT=8080 npm run start:http
```

`GET /health` is unauthenticated so a load balancer can use it. `POST /mcp` requires
`Authorization: Bearer <key>`.

It is **stateless and multi-tenant**: a server is built per request from the key on that
request, so nothing derived from one customer's key can outlive their request. Name
resolution is cached across requests and **partitioned by tenant** — league and team
listings are identical for every customer today, but that is a config row rather than a
guarantee, so the boundary is structural.

## Development

```bash
npm install
npm test                       # unit tests, no API key needed
GOAL_API_KEY=gapi_... npm run test:live   # also runs against production
```

`npm test` skips the live suite when no key is present, so CI and contributors run the
same command.

## Links

- [Documentation](https://goal-api.com/documentation)
- [JavaScript SDK](https://github.com/goal-api/goal-api-js) — this server wraps it
- [Status](https://status.goal-api.com)

## License

MIT
