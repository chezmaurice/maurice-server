// INV-ISO-14 — what a member's connected client may hold. A client
// that reaches the gateway from outside with a member's token did not pass
// through a conversation; the gateway asks the server, which answers with the
// rule the app applies: never a tool that is the server's own, and the
// experimental families (publishing and deploying the site among them) only
// for a member who was granted them. The route is the gateway's alone.

import { afterAll, beforeAll, expect, test } from "bun:test";

const db = (await import("../src/db")).default;
const local = (await import("../src/routes/toolAccessLocal")).default;
const { connectedClientMayHold } = await import("../src/services/toolFamilies");

const KEY = "gateway-key-tool-access";
const IDS = { admin: "ta-admin", plain: "ta-plain", granted: "ta-granted", guest: "ta-guest", child: "ta-child" };
let keyBefore: string | undefined;

beforeAll(() => {
  keyBefore = process.env.MAURICE_MCP_TOKEN;
  process.env.MAURICE_MCP_TOKEN = KEY;
  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
  const add = (id: string, role: string, experimental = 0, child = 0) =>
    db.run(
      `INSERT OR REPLACE INTO users (id, username, display_name, role, experimental_tools, is_child) VALUES (?, ?, ?, ?, ?, ?)`,
      [id, id, id, role, experimental, child],
    );
  add(IDS.admin, "admin");
  add(IDS.plain, "standard");
  add(IDS.granted, "standard", 1);
  add(IDS.guest, "guest");
  add(IDS.child, "standard", 0, 1);
});

afterAll(() => {
  for (const id of Object.values(IDS)) db.run(`DELETE FROM users WHERE id = ?`, [id]);
  if (keyBefore === undefined) delete process.env.MAURICE_MCP_TOKEN;
  else process.env.MAURICE_MCP_TOKEN = keyBefore;
});

const NAMES = [
  "garden__create_note",        // everyday notes
  "garden__get_daily_note",     // journal
  "corpus__search",             // memory
  "garden__deploy_site",        // publishing: experimental
  "garden__publish_note",       // publishing: experimental
  "social__twitter_publish",    // a private tool: experimental
  "calendar__get_events",       // a private tool: experimental
  "corpus__forget_member",      // the server's own
  "email__approve_reading",     // the server's own
];

async function held(memberId: string, headers: Record<string, string> = { "X-Maurice-Tool-Token": KEY }) {
  const res = await local.request(`/${memberId}`, {
    method: "POST",
    headers: { Host: "localhost", "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ names: NAMES }),
  });
  return { status: res.status, held: ((await res.json()) as any).held as string[] | undefined };
}

const EVERYDAY = ["garden__create_note", "garden__get_daily_note", "corpus__search"];
const EXPERIMENTAL = ["garden__deploy_site", "garden__publish_note", "social__twitter_publish", "calendar__get_events"];

test("INV-ISO-14: a member without the experimental tools holds none of them from a connected client — neither does a guest or a child", async () => {
  for (const id of [IDS.plain, IDS.guest, IDS.child]) {
    const r = await held(id);
    expect(r.status).toBe(200);
    expect(r.held!.sort()).toEqual([...EVERYDAY].sort());
  }
});

test("INV-ISO-14: an admin, or a member granted the experimental tools, holds them", async () => {
  for (const id of [IDS.admin, IDS.granted]) {
    expect((await held(id)).held!.sort()).toEqual([...EVERYDAY, ...EXPERIMENTAL].sort());
  }
});

test("INV-ISO-14: nobody's connected client holds a tool that is the server's own", () => {
  for (const id of Object.values(IDS)) {
    expect(connectedClientMayHold(id, "corpus__forget_member")).toBe(false);
    expect(connectedClientMayHold(id, "email__approve_reading")).toBe(false);
  }
});

test("INV-ISO-14: a member the household does not know holds nothing", async () => {
  expect((await held("ta-nobody")).held).toEqual([]);
});

test("INV-AUTH-07: the route answers the gateway alone — its key, on loopback", async () => {
  expect((await held(IDS.admin, {})).status).toBe(403);
  expect((await held(IDS.admin, { "X-Maurice-Tool-Token": "wrong" })).status).toBe(403);
  expect((await held(IDS.admin, { "X-Maurice-Tool-Token": KEY, Host: "foyer.example" })).status).toBe(403);
  expect((await held(IDS.admin, { "X-Maurice-Tool-Token": KEY, "cf-ray": "1" })).status).toBe(403);
});

test("a body that is not a list of names is refused", async () => {
  const res = await local.request(`/${IDS.admin}`, {
    method: "POST",
    headers: { Host: "localhost", "Content-Type": "application/json", "X-Maurice-Tool-Token": KEY },
    body: JSON.stringify({ names: "garden__create_note" }),
  });
  expect(res.status).toBe(400);
});
