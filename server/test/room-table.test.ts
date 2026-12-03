/**
 * A room's table (30 November 2026): in a conversation with several people,
 * an item of context is either put on the table — in front of everyone, read
 * by Maurice whoever speaks, in the notes of whoever put it there — or kept by
 * whoever added it, for their own questions. Every put and take-off is a line
 * in the thread; whoever put an item there, or opened the room, takes it off;
 * what someone put there leaves with them.
 *
 * The provider is a plugin that records the system prompt it is handed: the
 * whole turn runs, and what is checked is what would have left the server.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serveGardens } from "./_gardens";

const GARDENS = fs.mkdtempSync(path.join(os.tmpdir(), "maurice-room-table-gardens-"));
process.env.MAURICE_GARDENS_DIR = GARDENS;

const db = (await import("../src/db")).default;
const { createConversation, addMessage, addParticipant, removeParticipant } = await import("../src/services/conversations");
const { streamResponse } = await import("../src/services/claude");
const { loadProviderPlugins } = await import("../src/services/providerPluginLoader");
const { _resetProviderPlugins } = await import("../src/services/providerPlugins");
const { setAccess, setEverydayModel } = await import("../src/services/modelAccess");
const { setConsent } = await import("../src/services/aiConsent");
const { saveSpec, getSpec } = await import("../src/services/composer/specs");
const table = await import("../src/services/composer/roomTable");
const { listEvents } = await import("../src/services/conversationEvents");
const composerRoutes = (await import("../src/routes/composer")).default;

const ANNA = "rt-anna";
const BEN = "rt-ben";
const CLEO = "rt-cleo";
const MODEL = "room-table-spy";
const SHARED = "ZQSHARED the allotment plan for spring";
const KEPT = "ZQKEPT what Anna keeps to herself";

type Seen = { memberId: string; system: string };
const seen = ((globalThis as any).__tableSpy = [] as Seen[]);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maurice-tablespy-"));
const realFetch = globalThis.fetch;

function note(username: string, slug: string, title: string, body: string) {
  const d = path.join(GARDENS, username, "notes", "en");
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, `${slug}.md`), `---\ntitle: ${title}\n---\n\n${body}\n`);
}

beforeAll(async () => {
  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
  for (const [id, name] of [[ANNA, "Anna"], [BEN, "Ben"], [CLEO, "Cléo"]] as const) {
    db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, name]);
  }
  serveGardens(GARDENS, ANNA, BEN, CLEO);
  note(ANNA, "allotment", "Allotment", SHARED);
  note(ANNA, "secret", "Secret", KEPT);
  // A film of Anna's, with its cover.
  const film = path.join(GARDENS, ANNA, "movies", "en");
  fs.mkdirSync(film, { recursive: true });
  fs.writeFileSync(path.join(film, "perfect-days-fiche.md"),
    `---\ntitle: Perfect Days\nresource_collection: movies\nresource_id: perfect-days\nimage: /images/${ANNA}/resources/movies/perfect-days.jpg\nlocale: en\n---\n\nA man cleans toilets in Tokyo.\n`);
  fs.mkdirSync(path.join(GARDENS, ANNA, "images", "resources", "movies"), { recursive: true });
  fs.writeFileSync(path.join(GARDENS, ANNA, "images", "resources", "movies", "perfect-days.jpg"), "jpg");
  // Written before anything reads Ben's notes: the note scan is cached.
  note(BEN, "ben-note", "Ben's note", "ZQBEN");
  note(BEN, "ben-plan", "Ben's plan", "ZQBENPLAN");
  globalThis.fetch = (async (input: any) => { throw new Error(`unexpected fetch in test: ${String(input?.url ?? input)}`); }) as typeof fetch;

  const file = path.join(dir, "spy.ts");
  fs.writeFileSync(
    file,
    `export default (host) => {
       host.addModel({ id: "${MODEL}", name: "Spy", tier: "cloud", vendor: "Spy", provider: "tablespy", ctx: 100 });
       return {
         provider: "tablespy", metered: false, configured: () => true, acceptsTools: () => true,
         async *turn(t) { globalThis.__tableSpy.push({ memberId: t.memberId, system: t.system }); yield { type: "text", text: "ok" }; },
       };
     };`,
  );
  expect(await loadProviderPlugins(file)).toEqual(["tablespy"]);
  for (const id of [ANNA, BEN, CLEO]) {
    setAccess(id, MODEL, true);
    expect(setEverydayModel(id, MODEL)).toBe(true);
    setConsent(id, "accepted", ["tablespy"]);
  }
});

afterAll(() => {
  globalThis.fetch = realFetch;
  _resetProviderPlugins();
  delete (globalThis as any).__tableSpy;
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

/** A room Anna opened, with Ben in it: her allotment note on the table, her secret kept. */
function room(): string {
  const id = createConversation(ANNA).id;
  addParticipant(id, BEN);
  expect(saveSpec(ANNA, id, [{ type: "note", id: "secret", recurse: false }])).not.toHaveProperty("errors");
  const put = table.putOnTable(id, ANNA, { type: "note", id: "allotment", recurse: false });
  expect(put.ok).toBe(true);
  return id;
}

test("what is on the table reaches Maurice whoever speaks; what Anna kept, only on her turns", async () => {
  const id = room();
  const ben = await turn(id, BEN);
  expect(ben.memberId).toBe(BEN);
  expect(ben.system).toContain(SHARED);
  expect(ben.system).toContain("Put on the table by Anna");
  expect(ben.system).not.toContain(KEPT);

  const anna = await turn(id, ANNA);
  expect(anna.system).toContain(SHARED);
  expect(anna.system).toContain(KEPT);
  expect(anna.system).toContain("## Kept by");
  // The table comes before what she kept: the part common to every speaker leads.
  expect(anna.system.indexOf(SHARED)).toBeLessThan(anna.system.indexOf(KEPT));
});

test("putting an item on the table takes it out of the member's own context", () => {
  const id = createConversation(ANNA).id;
  addParticipant(id, BEN);
  saveSpec(ANNA, id, [{ type: "note", id: "allotment", recurse: false }, { type: "note", id: "secret", recurse: false }]);
  table.putOnTable(id, ANNA, { type: "note", id: "allotment", recurse: false });
  expect(getSpec(ANNA, id).items.map((i) => i.id)).toEqual(["secret"]);
  // Put again, by someone else: it stays Anna's, and no second line is written.
  const before = listEvents(id).length;
  const again = table.putOnTable(id, BEN, { type: "note", id: "allotment", recurse: false });
  expect(again.ok && again.entry.added_by.id).toBe(ANNA);
  expect(listEvents(id).length).toBe(before);
});

test("each put and take-off is a line in the thread, with the item's title", () => {
  const id = room();
  const added = listEvents(id).filter((e) => e.kind === "table_added");
  expect(added).toHaveLength(1);
  expect(added[0]!.actor?.id).toBe(ANNA);
  expect(added[0]!.data).toEqual({ item: { type: "note", id: "allotment", title: "Allotment" } });
  expect(table.takeOffTable(id, ANNA, "note:allotment")).toBe("ok");
  const removed = listEvents(id).filter((e) => e.kind === "table_removed");
  expect(removed).toHaveLength(1);
  expect((removed[0]!.data as any).item.title).toBe("Allotment");
  expect(table.listTable(id)).toEqual([]);
});

test("whoever put an item there takes it off, and whoever opened the room; nobody else", () => {
  const id = room();
  addParticipant(id, CLEO);
  // Ben puts nothing of Anna's off the table…
  expect(table.takeOffTable(id, BEN, "note:allotment")).toBe("forbidden");
  // …Anna, who opened the room, can take off what Ben put there.
  expect(table.putOnTable(id, BEN, { type: "note", id: "ben-note", recurse: false }).ok).toBe(true);
  expect(table.takeOffTable(id, CLEO, "note:ben-note")).toBe("forbidden");
  expect(table.takeOffTable(id, ANNA, "note:ben-note")).toBe("ok");
  // Someone outside the room learns nothing.
  const other = createConversation(CLEO).id;
  expect(table.takeOffTable(other, ANNA, "note:allotment")).toBe("not_found");
});

test("what someone put on the table leaves with them", async () => {
  const id = room();
  addParticipant(id, CLEO);
  table.putOnTable(id, BEN, { type: "note", id: "ben-plan", recurse: false });
  expect((await turn(id, CLEO)).system).toContain("ZQBENPLAN");
  removeParticipant(id, BEN);
  expect(table.listTable(id).map((e) => e.key)).toEqual(["note:allotment"]);
  expect((await turn(id, CLEO)).system).not.toContain("ZQBENPLAN");
});

test("an outsider cannot put anything on a room's table, and a domain's brief is not an item", () => {
  const id = room();
  expect(table.putOnTable(id, CLEO, { type: "note", id: "allotment" })).toMatchObject({ ok: false, status: 403 });
  expect(table.putOnTable(id, ANNA, { type: "domain", id: "rc-domain" })).toMatchObject({ ok: false, error: "not_for_the_table" });
});

test("a film on the table is a card with its cover; Ben adds it to his Carnet, Anna has it already", () => {
  const id = room();
  const put = table.putOnTable(id, ANNA, { type: "fiche", id: "movies/en/perfect-days-fiche" });
  expect(put.ok).toBe(true);
  const entry = table.listTable(id).find((e) => e.key === "fiche:movies/en/perfect-days-fiche")!;
  expect(entry.title).toBe("Perfect Days");
  expect(entry.entry).toEqual({ collection: "movies", locale: "en", slug: "perfect-days", image: `/api/garden-images/${ANNA}/movies/perfect-days.jpg` });
  // The line in the thread carries the kind and the cover too.
  const line = listEvents(id).filter((e) => e.kind === "table_added").at(-1)!;
  expect(line.data).toMatchObject({ item: { title: "Perfect Days", collection: "movies", image: `/api/garden-images/${ANNA}/movies/perfect-days.jpg` } });

  const key = "fiche:movies/en/perfect-days-fiche";
  expect(table.carnetState(id, ANNA, key)).toEqual({ in_carnet: { ref: "movies/en/perfect-days", web_path: expect.anything() }, can_add: false });
  expect(table.carnetState(id, BEN, key)).toEqual({ in_carnet: null, can_add: true });
  const added = table.addToCarnet(id, BEN, key);
  expect(added).toEqual({ ok: true, carnet: { ref: `@${ANNA}/movies/en/perfect-days`, web_path: null } });
  expect(table.carnetState(id, BEN, key)).toEqual({ in_carnet: { ref: `@${ANNA}/movies/en/perfect-days`, web_path: null }, can_add: false });
  expect(table.addToCarnet(id, BEN, key)).toMatchObject({ ok: false, status: 409 });
  // A note is not a Carnet entry.
  expect(table.carnetState(id, BEN, "note:allotment")).toEqual({ in_carnet: null, can_add: false });
  expect(table.addToCarnet(id, BEN, "note:allotment")).toMatchObject({ ok: false, status: 422 });
  // Someone outside the room learns nothing.
  expect(table.carnetState(id, CLEO, key)).toBe("not_found");
});

test("the routes: list, put, take off, and the answers they give", async () => {
  const id = createConversation(ANNA).id;
  addParticipant(id, BEN);
  const call = (who: string, method: string, url: string, body?: unknown) => {
    const app = new (require("hono").Hono)();
    app.use("*", async (c: any, next: any) => { c.set("userId", who); await next(); });
    app.route("/", composerRoutes);
    return app.request(url, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  };
  const put = await call(ANNA, "POST", `/context/${id}/table`, { item: { type: "note", id: "allotment", recurse: false } });
  expect(put.status).toBe(201);
  const list = await (await call(BEN, "GET", `/context/${id}/table`)).json();
  expect(list.table.map((e: any) => [e.key, e.title, e.added_by.display_name])).toEqual([["note:allotment", "Allotment", "Anna"]]);
  expect((await call(BEN, "DELETE", `/context/${id}/table/${encodeURIComponent("note:allotment")}`)).status).toBe(403);
  expect((await call(BEN, "POST", `/context/${id}/table/${encodeURIComponent("note:allotment")}/carnet`)).status).toBe(422);
  expect((await call(CLEO, "GET", `/context/${id}/table`)).status).toBe(403);
  expect((await call(ANNA, "POST", `/context/${id}/table`, { item: { type: "domain", id: "x" } })).status).toBe(400);
  expect((await call(ANNA, "DELETE", `/context/${id}/table/${encodeURIComponent("note:allotment")}`)).status).toBe(200);
});
