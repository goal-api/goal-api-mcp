import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
const t = new StreamableHTTPClientTransport(new URL("https://mcp.goal-api.com/mcp"), {
  requestInit: { headers: { Authorization: `Bearer ${process.env.K}` } }
});
const c = new Client({ name: "eval", version: "0" }); await c.connect(t);
const T = (r) => r.content.map(x => x.text).join("");
globalThis.call = async (name, args) => T(await c.callTool({ name, arguments: args }));

// What a model sees BEFORE choosing: the instructions and the tool list.
const { tools } = await c.listTools();
console.log("=== WHAT THE MODEL SEES ===");
console.log("tools:", tools.length);
let schemaChars = 0;
for (const tool of tools) schemaChars += JSON.stringify(tool).length;
console.log("tool definitions total:", schemaChars, "chars (~", Math.round(schemaChars/4), "tokens )");
console.log();

const trace = async (q, steps) => {
  console.log("Q:", q);
  await steps();
  console.log();
};

await trace("Who is top of the Premier League?", async () => {
  const r = await call("get_standings", { competition: "Premier League", country: "England" });
  const b = JSON.parse(r);
  console.log("  -> get_standings ->", b.table[0].team, b.table[0].points, "pts,", b.table[0].played, "played");
  console.log("  response size:", r.length, "chars");
});

await trace("How did Arsenal do in their last match?", async () => {
  const r = await call("get_fixtures", { team: "Arsenal", country: "England", status: "FINISHED", limit: 3 });
  const b = JSON.parse(r);
  const m = b.matches[0];
  console.log("  -> get_fixtures ->", m ? `${m.home} ${m.score} ${m.away} (${m.kickoff?.slice(0,10)})` : "NONE");
  console.log("  response size:", r.length, "chars for", b.matches.length, "matches");
});

await trace("How's United doing?  [deliberately ambiguous]", async () => {
  const r = await call("find_team", { name: "United" });
  console.log("  ->", r.split("\n").slice(0,5).join("\n     "));
});

await trace("Is anything live right now?", async () => {
  console.log("  ->", (await call("get_live_matches", {})).slice(0, 150).replace(/\s+/g," "));
});

await trace("Who are the top scorers in La Liga?", async () => {
  const r = await call("get_top_scorers", { competition: "La Liga", limit: 3 });
  console.log("  ->", r.slice(0, 220).replace(/\s+/g, " "));
});

await c.close(); await t.close(); process.exit(0);
