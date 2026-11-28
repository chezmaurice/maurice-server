/**
 * INV-ISO-09 (ISO-12) — the cover of an entry is its owner's, and beyond them
 * only someone it was put in front of (services/gardenCovers.ts).
 *
 * Two households (test/_household.ts): one that requires it
 * (MAURICE_GARDEN_COVERS=members), one as shipped. Ada keeps an entry on a
 * book; its cover's address can be guessed from the title. Ben and Cleo are
 * members of the same household.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { startHousehold, type Household, type Member } from "./_household";

const BYTES = "ZQCOVER-bytes";
const COVER = "books/fr-un-livre-secret.jpg";
const net = { "cf-ray": "test-CDG" };

type Scene = { house: Household; ada: Member; ben: Member; cleo: Member; db: () => Database };

async function scene(settings: Record<string, string>): Promise<Scene> {
  const house = await startHousehold(settings);
  const [ada, ben, cleo] = [await house.join("ada"), await house.join("ben"), await house.join("cleo")];
  const garden = path.join(house.dir, "gardens", "ada");
  fs.mkdirSync(path.join(garden, "images", "resources", "books"), { recursive: true });
  fs.mkdirSync(path.join(garden, "books", "fr"), { recursive: true });
  fs.writeFileSync(path.join(garden, "images", "resources", COVER), BYTES);
  fs.writeFileSync(path.join(garden, "books", "fr", "un-livre-secret.md"),
    `---\ntitle: Un livre secret\ndate_read: 2026-11-01\nflags: []\nimage: /images/ada/resources/${COVER}\nlocale: fr\n---\n`);
  return { house, ada, ben, cleo, db: () => new Database(path.join(house.dir, "data", "maurice.db")) };
}

const open = (s: Scene, who: Member | null) => s.house.call(who?.token ?? null, "GET", `/api/garden-images/ada/${COVER}`, undefined, net);
const page = (s: Scene, who: Member) => s.house.call(who.token, "GET", `/images/ada/resources/${COVER}`, undefined, net);
const both = async (s: Scene, who: Member) => [(await open(s, who)).status, (await page(s, who)).status];

describe("a household that keeps covers to those they were shown to", () => {
  let s: Scene;
  beforeAll(async () => { s = await scene({ MAURICE_GARDEN_COVERS: "members" }); }, 60_000);
  afterAll(async () => { await s?.house.stop(); });

  test("the owner reads her cover; nobody else does, with or without a session", async () => {
    const hers = await open(s, s.ada);
    expect(hers.status).toBe(200);
    expect(await hers.text()).toBe(BYTES);
    expect((await page(s, s.ada)).status).toBe(200);
    expect((await open(s, null)).status).toBe(401);
    for (const who of [s.ben, s.cleo, s.house.admin]) {
      expect(await both(s, who)).toEqual([404, 404]);
    }
    // A title guessed wrong and a title guessed right answer the same to someone it is not for.
    const wrong = await s.house.call(s.ben.token, "GET", "/api/garden-images/ada/books/fr-no-such-book.jpg", undefined, net);
    expect(wrong.status).toBe(404);
  });

  test("a member the entry is shared with reads it, and no longer once it is not", async () => {
    const db = s.db();
    db.run(`INSERT INTO entry_shares (owner_id, collection, locale, slug, member_id) VALUES (?, 'books', 'fr', 'un-livre-secret', ?)`, [s.ada.id, s.ben.id]);
    expect(await both(s, s.ben)).toEqual([200, 200]);
    expect(await both(s, s.cleo)).toEqual([404, 404]);
    // A share of another entry of hers opens nothing of this one.
    db.run(`DELETE FROM entry_shares WHERE owner_id = ?`, [s.ada.id]);
    db.run(`INSERT INTO entry_shares (owner_id, collection, locale, slug, member_id) VALUES (?, 'books', 'fr', 'un-autre-livre', ?)`, [s.ada.id, s.ben.id]);
    expect(await both(s, s.ben)).toEqual([404, 404]);
    db.run(`DELETE FROM entry_shares WHERE owner_id = ?`, [s.ada.id]);
    db.close();
  });

  test("a participant of a conversation where a card of it was shown reads it, and nobody outside", async () => {
    const convo = ((await (await s.house.call(s.ada.token, "POST", "/api/conversations", {})).json()) as { id: string }).id;
    expect((await s.house.call(s.ada.token, "POST", `/api/conversations/${convo}/participants`, { member_id: s.ben.id })).status).toBe(201);
    const db = s.db();
    db.run(`INSERT INTO messages (id, conversation_id, role, content, data) VALUES (?, ?, 'assistant', 'Voici la fiche.', ?)`,
      [crypto.randomUUID(), convo, JSON.stringify([{ tool: "garden", data: { card: "entry", image: `/api/garden-images/ada/${COVER}` } }])]);
    db.close();
    expect(await both(s, s.ben)).toEqual([200, 200]);
    expect(await both(s, s.cleo)).toEqual([404, 404]);
    // Once he leaves the conversation, the card is no longer in front of him.
    expect((await s.house.call(s.ben.token, "DELETE", `/api/conversations/${convo}/participants/${s.ben.id}`, undefined, net)).status).toBeLessThan(300);
    expect(await both(s, s.ben)).toEqual([404, 404]);
  });
});

describe("a card put on a room's table", () => {
  let s: Scene;
  beforeAll(async () => { s = await scene({ MAURICE_GARDEN_COVERS: "members" }); }, 60_000);
  afterAll(async () => { await s?.house.stop(); });

  test("the room's participants read its cover, nobody outside, and not after leaving", async () => {
    const convo = ((await (await s.house.call(s.ada.token, "POST", "/api/conversations", {})).json()) as { id: string }).id;
    expect((await s.house.call(s.ada.token, "POST", `/api/conversations/${convo}/participants`, { member_id: s.ben.id })).status).toBe(201);
    const db = s.db();
    db.run(`INSERT INTO conversation_events (id, conversation_id, actor_id, kind, data) VALUES (?, ?, ?, 'table_added', ?)`,
      [crypto.randomUUID(), convo, s.ada.id, JSON.stringify({ item: { type: "entry", id: "books/fr/un-livre-secret", title: "Un livre secret", collection: "books", image: `/api/garden-images/ada/${COVER}` } })]);
    db.close();
    expect(await both(s, s.ben)).toEqual([200, 200]);
    expect(await both(s, s.cleo)).toEqual([404, 404]);
    expect((await s.house.call(s.ben.token, "DELETE", `/api/conversations/${convo}/participants/${s.ben.id}`, undefined, net)).status).toBeLessThan(300);
    expect(await both(s, s.ben)).toEqual([404, 404]);
  });
});

describe("a household as shipped", () => {
  let s: Scene;
  beforeAll(async () => { s = await scene({}); }, 60_000);
  afterAll(async () => { await s?.house.stop(); });

  test("covers answer as before: by address without a session, and to any member on their own pages", async () => {
    const anonymous = await open(s, null);
    expect(anonymous.status).toBe(200);
    expect(await anonymous.text()).toBe(BYTES);
    expect(await both(s, s.ben)).toEqual([200, 200]);
    expect(await both(s, s.ada)).toEqual([200, 200]);
  });
});
