/**
 * A room's table and member isolation (INV-ISO-01, INV-ISO-12).
 *
 * An item on a room's table is read in the notes of whoever put it there and
 * reaches every participant's turns. These tests state what must hold for what
 * was not the putter's own to give:
 *
 *  - an entry another member shared with the putter (`@<owner>/…`) may go on the
 *    table (owner's decision, 1 Dec 2026: sharing with a member trusts that
 *    member with it), but it stops being read there once its owner withdraws
 *    the share;
 *  - a conversation the putter takes part in with someone else does not reach,
 *    unseen by that someone, a participant who is not in it;
 *  - nobody outside the room reaches its table's routes, nor does someone who
 *    has left it.
 *
 * The provider is a plugin that records the system prompt it is handed.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const GARDENS = fs.mkdtempSync(path.join(os.tmpdir(), "maurice-room-table-iso-gardens-"));
process.env.MAURICE_GARDENS_DIR = GARDENS;

const db = (await import("../src/db")).default;
const { createConversation, addMessage, addParticipant, removeParticipant } = await import("../src/services/conversations");
const { streamResponse } = await import("../src/services/claude");
const { loadProviderPlugins } = await import("../src/services/providerPluginLoader");
const { _resetProviderPlugins } = await import("../src/services/providerPlugins");
const { setAccess, setEverydayModel } = await import("../src/services/modelAccess");
const { setConsent } = await import("../src/services/aiConsent");
const { shareEntry, unshareEntry } = await import("../data-api/services/entryShares");
const table = await import("../src/services/composer/roomTable");
const composerRoutes = (await import("../src/routes/composer")).default;

const ANNA = "rti-anna";
const BEN = "rti-ben";
const CLAIRE = "rti-claire";
const DAN = "rti-dan";
const MODEL = "room-table-iso-spy";
const CLAIRE_FILM = "ZQCLAIREFILM what Claire wrote about the film";
const CLAIRE_SAID = "ZQCLAIRESAID what Claire told Anna alone";
const ANNA_NOTE = "ZQANNANOTE the allotment plan";

type Seen = { memberId: string; system: string };
const seen = ((globalThis as any).__tableIsoSpy = [] as Seen[]);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maurice-tableisospy-"));
const realFetch = globalThis.fetch;

beforeAll(async () => {
  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
  for (const [id, name] of [[ANNA, "Anna"], [BEN, "Ben"], [CLAIRE, "Claire"], [DAN, "Dan"]] as const) {
    db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, name]);
    fs.mkdirSync(path.join(GARDENS, id, "notes", "en"), { recursive: true });
  }
  fs.writeFileSync(path.join(GARDENS, ANNA, "notes", "en", "allotment.md"), `---\ntitle: Allotment\n---\n\n${ANNA_NOTE}\n`);
  // A film of Claire's, shared with Anna only.
  const film = path.join(GARDENS, CLAIRE, "movies", "en");
  fs.mkdirSync(film, { recursive: true });
  fs.writeFileSync(path.join(film, "stalker-fiche.md"),
    `---\ntitle: Stalker\nresource_collection: movies\nresource_id: stalker\nlocale: en\n---\n\n${CLAIRE_FILM}\n`);
  shareEntry({ owner_id: CLAIRE, collection: "movies", locale: "en", slug: "stalker" }, ANNA, "Stalker");

  globalThis.fetch = (async (input: any) => { throw new Error(`unexpected fetch in test: ${String(input?.url ?? input)}`); }) as typeof fetch;
  const file = path.join(dir, "spy.ts");
  fs.writeFileSync(
    file,
    `export default (host) => {
       host.addModel({ id: "${MODEL}", name: "Spy", tier: "cloud", vendor: "Spy", provider: "tableisospy", ctx: 100 });
       return {
         provider: "tableisospy", metered: false, configured: () => true, acceptsTools: () => true,
         async *turn(t) { globalThis.__tableIsoSpy.push({ memberId: t.memberId, system: t.system }); yield { type: "text", text: "ok" }; },
       };
     };`,
  );
  expect(await loadProviderPlugins(file)).toEqual(["tableisospy"]);
  for (const id of [ANNA, BEN, CLAIRE, DAN]) {
    setAccess(id, MODEL, true);
    expect(setEverydayModel(id, MODEL)).toBe(true);
    setConsent(id, "accepted", ["tableisospy"]);
  }
});

afterAll(() => {
  globalThis.fetch = realFetch;
  _resetProviderPlugins();
  delete (globalThis as any).__tableIsoSpy;
  // The test database is shared by every file: leave no extra member behind.
  for (const id of [ANNA, BEN, CLAIRE, DAN]) db.run(`DELETE FROM users WHERE id = ?`, [id]);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(GARDENS, { recursive: true, force: true });
});

async function turn(conversationId: string, speaker: string): Promise<Seen> {
  addMessage(conversationId, "user", "@maurice qu'en penses-tu ?", { authorId: speaker });
  seen.length = 0;
  for await (const _ of streamResponse(conversationId, "X", null, speaker)) { /* drain */ }
  expect(seen).toHaveLength(1);
  return seen[0]!;
}

function call(who: string, method: string, url: string, body?: unknown) {
  const app = new (require("hono").Hono)();
  app.use("*", async (c: any, next: any) => { c.set("userId", who); await next(); });
  app.route("/", composerRoutes);
  return app.request(url, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
}

/** A room Anna opened with Ben, Claire not in it. */
function annaAndBen(): string {
  const id = createConversation(ANNA).id;
  addParticipant(id, BEN);
  return id;
}

test("INV-ISO-01: an entry Claire shared with Anna, put on Anna's table, stops being read there once Claire withdraws the share", async () => {
  // Accepted (owner's decision, 1 Dec 2026): sharing an entry with a member trusts
  // that member with it, table included. What must hold is that the owner can take
  // it back: the table reads the entry with the putter's current rights.
  const STALKER = { owner_id: CLAIRE, collection: "movies", locale: "en", slug: "stalker" };
  const id = annaAndBen();
  try {
    expect(table.putOnTable(id, ANNA, { type: "fiche", id: "@rti-claire/movies/en/stalker-fiche" }).ok).toBe(true);
    const list = await (await call(BEN, "GET", `/context/${id}/table`)).text();
    expect(list).not.toContain(CLAIRE_FILM);

    unshareEntry(STALKER, ANNA);
    expect((await turn(id, BEN)).system).not.toContain(CLAIRE_FILM);
    expect((await turn(id, ANNA)).system).not.toContain(CLAIRE_FILM);
  } finally {
    shareEntry(STALKER, ANNA, "Stalker");
  }
});

test("INV-ISO-01: what Claire said to Anna alone does not reach Ben through Anna's table, unseen by Claire", async () => {
  const theirs = createConversation(CLAIRE).id;
  addParticipant(theirs, ANNA);
  addMessage(theirs, "user", CLAIRE_SAID, { authorId: CLAIRE });

  const id = annaAndBen();
  const put = table.putOnTable(id, ANNA, { type: "conversation", id: theirs, representation: "full" });
  if (put.ok) {
    const ben = await turn(id, BEN);
    expect(ben.system).not.toContain(CLAIRE_SAID);
    const list = await (await call(BEN, "GET", `/context/${id}/table`)).text();
    expect(list).not.toContain(CLAIRE_SAID);
  } else {
    expect(put.status).toBe(403);
  }
});

test("INV-ISO-01: nobody outside the room reaches any of its table's routes", async () => {
  const id = annaAndBen();
  expect((await call(ANNA, "POST", `/context/${id}/table`, { item: { type: "note", id: "allotment", recurse: false } })).status).toBe(201);
  const key = encodeURIComponent("note:allotment");
  for (const [method, url] of [
    ["GET", `/context/${id}/table`],
    ["POST", `/context/${id}/table`],
    ["DELETE", `/context/${id}/table/${key}`],
    ["GET", `/context/${id}/table/${key}/carnet`],
    ["POST", `/context/${id}/table/${key}/carnet`],
  ] as const) {
    const res = await call(DAN, method, url, method === "POST" && url.endsWith("/table") ? { item: { type: "note", id: "x" } } : undefined);
    expect([method, url, res.status]).toEqual([method, url, 403]);
    expect(await res.text()).not.toContain(ANNA_NOTE);
  }
  expect(table.listTable(id).map((e) => e.key)).toEqual(["note:allotment"]);
});

test("INV-ISO-01: someone who has left the room no longer reaches its table, nor what is on it", async () => {
  const id = annaAndBen();
  expect(table.putOnTable(id, ANNA, { type: "note", id: "allotment", recurse: false }).ok).toBe(true);
  removeParticipant(id, BEN);
  expect((await call(BEN, "GET", `/context/${id}/table`)).status).toBe(403);
  expect(table.putOnTable(id, BEN, { type: "note", id: "x", recurse: false })).toMatchObject({ ok: false });
  expect(table.takeOffTable(id, BEN, "note:allotment")).toBe("not_found");
  expect(table.carnetState(id, BEN, "note:allotment")).toBe("not_found");
});

test("INV-ISO-01: a conversation everyone in it put before the room is read there only while they all stay", async () => {
  const theirs = createConversation(CLAIRE).id;
  addParticipant(theirs, ANNA);
  addMessage(theirs, "user", CLAIRE_SAID, { authorId: CLAIRE });

  // Claire is in the room too: the conversation may go on the table.
  const id = annaAndBen();
  addParticipant(id, CLAIRE);
  const put = table.putOnTable(id, ANNA, { type: "conversation", id: theirs, representation: "full" });
  expect(put.ok).toBe(true);
  expect((await turn(id, BEN)).system).toContain(CLAIRE_SAID);

  // Claire leaves: it is no longer read to Ben, nor listed.
  removeParticipant(id, CLAIRE);
  expect((await turn(id, BEN)).system).not.toContain(CLAIRE_SAID);
  expect(table.listTable(id).map((e) => e.key)).not.toContain(`conversation:${theirs}`);
});

test("INV-ISO-01: what Claire said in Anna's conversation does not reach Ben through Anna's table after Claire has left it", async () => {
  const LEFT_SAID = "ZQCLAIRELEFT what Claire said before leaving";
  const annas = createConversation(ANNA).id;
  addParticipant(annas, CLAIRE);
  addMessage(annas, "user", LEFT_SAID, { authorId: CLAIRE });
  removeParticipant(annas, CLAIRE);

  const id = annaAndBen();
  const put = table.putOnTable(id, ANNA, { type: "conversation", id: annas, representation: "full" });
  if (put.ok) {
    expect((await turn(id, BEN)).system).not.toContain(LEFT_SAID);
  } else {
    expect(put.status).toBe(403);
  }
});
