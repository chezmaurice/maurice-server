/**
 * INV-ISO-03 — the three places where the server relays a request to a
 * service beside it (the tool gateway, Calibre-Web, the garden engine), tried
 * on the whole server with stand-ins that record what they receive.
 *
 * A member sends each of them a request dressed as someone else: the identity
 * headers the server writes itself, under their own names and under the
 * spellings a service might read as the same (underscores, another case). What
 * is held: what reaches the service names the member the session belongs to,
 * once, and nothing the client wrote under one of those names survives.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { startHousehold, type Household, type Member } from "./_household";

type Seen = { path: string; headers: [string, string][] };
const seen: Seen[] = [];
let upstream: ReturnType<typeof Bun.serve>;
let house: Household;
let ada: Member, ben: Member;

/** A header name as a service that folds case and `_` into `-` would read it. */
const folded = (name: string) => name.toLowerCase().replace(/_/g, "-");
const named = (s: Seen, name: string) => s.headers.filter(([k]) => folded(k) === name).map(([, v]) => v);

beforeAll(async () => {
  upstream = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      seen.push({ path: new URL(req.url).pathname, headers: [...req.headers.entries()] });
      // Read the body before answering, as a real service does. Left unread,
      // what is left of a relayed POST stays on the kept-alive connection and
      // spoils the next request on it: the stand-in answered 400 on its own,
      // nothing was recorded, and the test failed at random under load.
      await req.arrayBuffer().catch(() => {});
      return new Response("stand-in", { headers: { "content-type": "text/plain" } });
    },
  });
  const port = String(upstream.port);
  house = await startHousehold(
    { MAURICE_PORT_MCP_GATEWAY: port, MAURICE_PORT_CALIBRE_WEB: port, MAURICE_PORT_WEB: port, MAURICE_MCP_TOKEN: "relay-test-static-key" },
    // Both members have a garden the engine serves: the manifest is read once, when the server starts.
    (dir) => fs.writeFileSync(path.join(dir, "gardens", "gardens.json"), JSON.stringify({ ada: { base: "/g/ada" }, ben: { base: "/g/ben" } })),
  );
  ada = await house.join("ada");
  ben = await house.join("ben");
}, 60_000);
afterAll(async () => { await house?.stop(); upstream?.stop(true); });

const DRESSED_AS = (other: Member) => ({
  "X-Maurice-Member": other.username, "X_Maurice_Member": other.username, "x-maurice-MEMBER": other.username,
  "X-Maurice-Member-Id": other.id, "X_Maurice_Member_Id": other.id, "X-MAURICE-MEMBER-ID": other.id,
  "X-Maurice-Owner": "1", "X_Maurice_Owner": "1", "X-Maurice-Shared": "1", "X-Maurice-Garden": other.username,
  "X-Maurice-Base": "/g/evil", "X-Script-Name": "/evil", "X_Script_Name": "/evil", "X-Scheme": "javascript",
});

async function relayed(who: Member, method: string, url: string, other: Member): Promise<Seen[]> {
  seen.length = 0;
  const res = await house.call(who.token, method, url, method === "GET" ? undefined : {}, { "cf-ray": "test-CDG", ...DRESSED_AS(other) });
  await res.arrayBuffer().catch(() => {});
  return [...seen];
}

test("Calibre-Web is told who the session's member is, and nothing the client claimed", async () => {
  const got = await relayed(ben, "GET", "/calibre/shelf", ada);
  expect(got.length).toBeGreaterThan(0); // the control: the request was relayed
  for (const s of got) {
    expect(named(s, "x-maurice-member")).toEqual([ben.username]);
    expect(named(s, "x-script-name")).toEqual(["/calibre"]);
    expect(named(s, "x-scheme").every((v) => v === "https" || v === "http")).toBe(true);
  }
});

test("the tool gateway receives the caller's own key and no member the client named", async () => {
  // The gateway identifies an outside caller itself, from the key it is shown
  // (tools/mcp_gateway, tested there): the server's part is to pass that key
  // on and to let through no member a client wrote, under any spelling.
  const made = await house.call(ben.token, "POST", "/api/users/me/mcp-token", {}, { "cf-ray": "test-CDG" });
  expect(made.status).toBeLessThan(300);
  const key = ((await made.json()) as { rawToken: string }).rawToken;
  expect(key).toMatch(/^maur_/);
  for (const who of [ben, { ...ben, token: key }]) {
    const got = await relayed(who, "POST", "/mcp/", ada);
    expect(got.length).toBeGreaterThan(0); // the control: the request was relayed
    for (const s of got) {
      expect(named(s, "x-maurice-member-id")).toEqual([]);
      expect(named(s, "authorization")).toEqual([`Bearer ${who.token}`]);
    }
  }
  // The gateway's own static key, shown from outside, is not relayed at all.
  seen.length = 0;
  const forged = await house.call(null, "POST", "/mcp/", {}, { "cf-ray": "test-CDG", Authorization: "Bearer relay-test-static-key" });
  expect(forged.status).toBe(403);
  expect(seen).toEqual([]);
});

test("the garden engine is told it serves its owner only when it does", async () => {
  // His own garden: he is its owner, and the garden named is his.
  const own = await relayed(ben, "GET", "/g/ben/", ada);
  expect(own.length).toBeGreaterThan(0);
  for (const s of own) {
    expect(named(s, "x-maurice-owner")).toEqual(["1"]);
    expect(named(s, "x-maurice-garden")).toEqual(["ben"]);
    expect(named(s, "x-maurice-base")).toEqual(["/g/ben"]);
    expect(named(s, "x-maurice-shared")).toEqual([]);
  }
  // Someone else's: whatever reaches the engine, if anything does, says neither owner nor shared.
  for (const url of ["/g/ada/", "/g/ada/fr/notes/a-note", "/g/ada/search-index.json"]) {
    for (const s of await relayed(ben, "GET", url, ada)) {
      expect(named(s, "x-maurice-owner")).toEqual([]);
      expect(named(s, "x-maurice-shared")).toEqual([]);
    }
  }
});
