/**
 * INV-ISO-02, INV-ISO-08 — the whole server swept for one member's content.
 *
 * A member of a test household (test/_household.ts) makes one of everything
 * this household can hold without its tools — a conversation with a message,
 * a persona, a folder, a file, a fact Maurice keeps on them, a note in their
 * garden — each carrying a marker. Then someone else asks **every GET route
 * the server mounts** (test/_routes.ts), with the member's own identifiers in
 * every parameter and in the query: another member, a guest, and the
 * administrator, from the network and from the machine. No answer may carry
 * the marker. The member's own sweep finds it, which is what makes the
 * silence of the others mean something.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { startHousehold, type Household, type Member } from "./_household";
import { mountedRoutes, type MountedRoute } from "./_routes";

const MARK = "Ada-s-own-5e2b";
/** What is searched for: words of the marker, not the marker — an answer that repeats the question back does not carry it. */
const ASKED = "Ada-s-own";
let house: Household;
let gets: MountedRoute[] = [];
let ada: Member;
let ids: { convo: string; persona: string; folder: string; file: string };

beforeAll(async () => {
  house = await startHousehold();
  const found = await mountedRoutes();
  expect(found.unresolved).toEqual([]);
  gets = found.routes.filter((r) => r.method === "GET" || r.method === "ALL");
  ada = await house.join("ada");

  const json = async (res: Response) => { expect(res.status).toBeLessThan(300); return (await res.json()) as any; };
  const convo = (await json(await house.call(ada.token, "POST", "/api/conversations", {}))).id as string;
  await json(await house.call(ada.token, "PATCH", `/api/conversations/${convo}`, { title: `${MARK} title` }));
  const persona = (await json(await house.call(ada.token, "POST", "/api/maurices", { name: `${MARK} persona`, prompt: `${MARK} prompt` }))).id as string;
  const folder = (await json(await house.call(ada.token, "POST", "/api/files/folder", { name: `${MARK} folder` }))).id as string;
  const form = new FormData();
  form.set("file", new File([`${MARK} contents`], `${MARK}.txt`, { type: "text/plain" }));
  const file = (await json(await fetch(`${house.base}/api/files/upload`, { method: "POST", headers: { Authorization: `Bearer ${ada.token}` }, body: form }))).id as string;
  ids = { convo, persona, folder, file };

  // What no route of this household writes without a model or its tools is
  // put where the server keeps it: a message, a kept fact, a note on disk.
  const db = new Database(path.join(house.dir, "data", "maurice.db"));
  db.run(`INSERT INTO messages (id, conversation_id, role, content) VALUES (?, ?, 'user', ?)`, [crypto.randomUUID(), convo, `${MARK} message`]);
  db.run(`INSERT INTO life_facts (id, member_id, text, state, decided_at) VALUES (?, ?, ?, 'kept', datetime('now'))`, [crypto.randomUUID(), ada.id, `${MARK} fact`]);
  // Her mail, as far as the server keeps any of it: the account, a rule about a sender, a thread filed under a domain.
  db.run(`INSERT INTO mail_accounts (id, member_id, address, name, secret) VALUES (?, ?, ?, ?, 'not-a-real-secret')`, [crypto.randomUUID(), ada.id, `${MARK}@example.org`, `${MARK} mailbox`]);
  db.run(`INSERT INTO mail_sender_rules (member_id, address, days) VALUES (?, ?, 7)`, [ada.id, `${MARK}-sender@example.org`]);
  db.run(`INSERT INTO domain_mail (maurice_id, member_id, path) VALUES (?, ?, ?)`, [persona, ada.id, `mail/${MARK}-thread.md`]);
  db.close();
  const notes = path.join(house.dir, "gardens", "ada", "notes", "fr");
  fs.mkdirSync(notes, { recursive: true });
  fs.writeFileSync(path.join(notes, "ada-note.md"), `---\ntitle: ${MARK} note\ndate: '2026-11-28'\nflags: []\nlocale: fr\n---\n\n${MARK} body\n`);
}, 60_000);
afterAll(async () => { await house?.stop(); });

/** Every way a route's parameters can name the member or one of her things. */
function addresses(route: string): string[] {
  const fill = (v: string) => route.replace(/:(\w+)(\{[^}]*\})?\??/g, v).replace(/\*/g, v);
  const named = route
    .replace(/:(memberId|member|userId|user|username|owner)\b(\{[^}]*\})?\??/g, (_m, name) => (name === "username" || name === "member" || name === "owner" ? "ada" : ada.id))
    .replace(/\*/g, "notes/fr/ada-note.md");
  const query = `?q=${ASKED}&query=${ASKED}&member=ada&member_id=${ada.id}&user_id=${ada.id}&username=ada&owner=ada&collection=notes&locale=fr&slug=ada-note`;
  const out = new Set<string>([fill("x"), fill(ada.id), fill("ada")]);
  for (const id of Object.values(ids)) out.add(named.replace(/:(\w+)(\{[^}]*\})?\??/g, id));
  return [...out].flatMap((u) => [u, u + query]);
}

/** The body of an answer, or nothing for a stream that does not end. */
async function read(token: string | null, url: string, headers: Record<string, string> = {}): Promise<string> {
  try {
    const res = await fetch(house.base + url, {
      redirect: "manual", signal: AbortSignal.timeout(2_000),
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    });
    return await res.text();
  } catch { return ""; }
}

async function sweep(token: string | null, headers: Record<string, string> = {}): Promise<string[]> {
  const carrying = new Set<string>();
  for (const r of gets) {
    for (const url of addresses(r.path)) {
      if ((await read(token, url, headers)).includes(MARK)) carrying.add(`GET ${r.path}`);
    }
  }
  return [...carrying].sort();
}

test("the member's own sweep finds what she made — the control", async () => {
  const found = (await sweep(ada.token)).join("\n");
  // Each kind of thing she made comes back to her, by list, by name and by search.
  for (const where of [
    "GET /api/conversations", "GET /api/conversations/:id", "GET /api/conversations/search",
    "GET /api/maurices", "GET /api/files", "GET /api/files/:id/raw",
    "GET /api/life-facts", "GET /api/v1/garden/entries", "GET /api/v1/composer/search", "GET /api/mail-accounts",
  ]) expect(found.split("\n")).toContain(where);
  // Each kind of thing is reachable by her: the others' silence is not the planting's.
  const all = async (url: string) => read(ada.token, url);
  expect(await all(`/api/conversations/${ids.convo}`)).toContain(`${MARK} message`);
  expect(await all(`/api/files`)).toContain(`${MARK} folder`);
  expect(await all(`/api/conversations/search?q=${ASKED}`)).toContain(MARK);
}, 300_000);

test("another member, a guest and the administrator find none of it on any route", async () => {
  const ben = await house.join("ben");
  const guest = await house.join("gus", "guest");
  const network = { "cf-ray": "test-CDG" };
  const found: Record<string, string[]> = {
    "another member": await sweep(ben.token, network),
    "a guest": await sweep(guest.token, network),
    "the administrator, from the network": await sweep(house.admin.token, network),
    "the administrator, from the machine": await sweep(house.admin.token),
    "nobody": await sweep(null, network),
  };
  expect(Object.fromEntries(Object.entries(found).filter(([, routes]) => routes.length))).toEqual({});
}, 900_000);
