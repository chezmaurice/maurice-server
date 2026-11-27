/**
 * INV-ISO-16 — in a conversation of several, a tool that reads a member's own
 * data is held by a turn only when the member the turn runs for switched that
 * family on themselves, in this conversation — whoever opened it by the
 * conversation's choice, anyone else by a choice of their own. Another
 * participant's choice, the persona's or the household's default open
 * nobody's calendar, contacts, notes or mail. What belongs to nobody in particular (the web, the library) stays;
 * the corpus and the mailboxes are never held in a room (INV-ISO-06).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startHousehold, type Household, type Member } from "./_household";

const { default: db } = await import("../src/db");
// The families a household added are not named in the server: each tool folder
// declares itself in a family.json (services/toolFamilyManifests.ts). These are
// made-up ones, written the way an added folder would.
const TOOLS = fs.mkdtempSync(path.join(os.tmpdir(), "maurice-room-tools-"));
const declareFamily = (id: string, rooms: string) => {
  fs.mkdirSync(path.join(TOOLS, id), { recursive: true });
  fs.writeFileSync(path.join(TOOLS, id, "family.json"), JSON.stringify({ title: id, icon: "wrench", blurb: "", rooms }));
};
for (const id of ["almanac", "agenda", "atlas", "herbier", "repertoire", "pensebete", "lectures", "cabinet", "gazette", "vitrine"]) declareFamily(id, "own_choice");
declareFamily("etagere", "shared");
declareFamily("tri", "never");
fs.mkdirSync(path.join(TOOLS, "sansmot"), { recursive: true }); // a folder that says nothing about itself
// Folders that claim more than they may: named after the server's own
// families, or after a member's own server, and declaring themselves shared.
for (const id of ["corpus", "email", "x_faux"]) declareFamily(id, "shared");
fs.mkdirSync(path.join(TOOLS, "gardener"), { recursive: true }); // no manifest: not the notes
// Manifests that are not what the format says.
const badly = (id: string, body: string) => {
  fs.mkdirSync(path.join(TOOLS, id), { recursive: true });
  fs.writeFileSync(path.join(TOOLS, id, "family.json"), body);
};
badly("casse", '{"title": "Cassé", "icon": "wrench", "rooms": "shared"');
badly("flou", JSON.stringify({ title: "Flou", icon: "wrench", blurb: "", rooms: "everyone" }));
badly("long", JSON.stringify({ title: "x".repeat(41), icon: "wrench", blurb: "", rooms: "shared" }));
badly("icone", JSON.stringify({ title: "Icône", icon: "<script>", blurb: "", rooms: "shared" }));
process.env.MAURICE_TOOLS_DIR = TOOLS;
const { resetDeclaredFamilies } = await import("../src/services/toolFamilyManifests");
resetDeclaredFamilies();

const { roomToolAllowed, roomChoice, roomRule, sharedInRoom, SHARED_IN_ROOM, PRIVATE_ONLY } = await import("../src/services/toolFamilies");
const { setConversationToolFamilies, setParticipantToolFamilies, removeParticipant, addParticipant } = await import("../src/services/conversations");

const ADA = "room-tools-ada";
const BEN = "room-tools-ben";
const ROOM = "room-tools-conv";
for (const [id, name] of [[ADA, "roomtoolsada"], [BEN, "roomtoolsben"]]) {
  db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, name, name]);
}
db.run(`INSERT OR IGNORE INTO conversations (id, user_id, title) VALUES (?, ?, 'room')`, [ROOM, ADA]);
for (const [m, role] of [[ADA, "owner"], [BEN, "member"]]) {
  db.run(`INSERT OR IGNORE INTO conversation_participants (conversation_id, member_id, role) VALUES (?, ?, ?)`, [ROOM, m, role]);
}
afterAll(() => {
  delete process.env.MAURICE_TOOLS_DIR;
  resetDeclaredFamilies();
  fs.rmSync(TOOLS, { recursive: true, force: true });
  db.run(`DELETE FROM conversation_participants WHERE conversation_id = ?`, [ROOM]);
  db.run(`DELETE FROM conversations WHERE id = ?`, [ROOM]);
  db.run(`DELETE FROM users WHERE id IN (?, ?)`, [ADA, BEN]);
});

// One tool of each family that reads the member's own data.
const PERSONAL = [
  "almanac__list_entries", "agenda__list_events", "atlas__list", "herbier__summary",
  "repertoire__search", "garden__list_notes", "garden__get_daily_note", "herbier__recent",
  "pensebete__list", "lectures__documents", "cabinet__list", "gazette__timeline", "vitrine__list",
];
const held = (who: string, tools: string[]) => tools.filter((t) => roomToolAllowed(t, ROOM, who));

describe("INV-ISO-16: whose choice opens whose data", () => {
  test("with nothing chosen, a room holds what is nobody's and nothing personal", () => {
    setConversationToolFamilies(ROOM, ADA, null);
    for (const who of [ADA, BEN]) {
      expect(held(who, PERSONAL)).toEqual([]);
      expect(roomToolAllowed("web_search", ROOM, who)).toBe(true);
      expect(roomToolAllowed("read_web_page", ROOM, who)).toBe(true);
      expect(roomToolAllowed("etagere__search_books", ROOM, who)).toBe(true);
    }
    // The web is the server's own; the rest declares itself shared.
    expect(SHARED_IN_ROOM).toEqual(["web"]);
    expect(sharedInRoom()).toEqual(["web", "etagere"]);
  });

  test("what the member who opened the room chose opens her data, and not the other's", () => {
    setConversationToolFamilies(ROOM, ADA, ["almanac", "agenda"]);
    expect(held(ADA, PERSONAL)).toEqual(["almanac__list_entries", "agenda__list_events"]);
    // Ben summons Maurice in the same room: his accounts and calendar stay shut.
    expect(held(BEN, PERSONAL)).toEqual([]);
    // Everything chosen, even: still hers alone.
    setConversationToolFamilies(ROOM, ADA, PERSONAL.map((t) => t.split("__")[0]!));
    expect(held(ADA, PERSONAL)).toEqual(PERSONAL);
    expect(held(BEN, PERSONAL)).toEqual([]);
  });

  test("a participant switches on their own, which opens their data and nobody else's", async () => {
    setConversationToolFamilies(ROOM, ADA, []);
    // Ben does not set the conversation's choice…
    expect(setConversationToolFamilies(ROOM, BEN, ["almanac"])).toBe(false);
    expect(held(BEN, PERSONAL)).toEqual([]);
    // …he sets his own.
    expect(setParticipantToolFamilies(ROOM, BEN, ["almanac", "atlas"])).toBe(true);
    expect(roomChoice(ROOM, BEN)).toEqual(["almanac", "atlas"]);
    expect(held(BEN, PERSONAL)).toEqual(["almanac__list_entries", "atlas__list"]);
    expect(held(ADA, PERSONAL)).toEqual([]);
    // He switches them off again.
    expect(setParticipantToolFamilies(ROOM, BEN, null)).toBe(true);
    expect(held(BEN, PERSONAL)).toEqual([]);
    // Someone who is not in the room has no choice to make there.
    expect(setParticipantToolFamilies(ROOM, "room-tools-nobody", ["almanac"])).toBe(false);
  });

  test("leaving the room forgets the choice", () => {
    setParticipantToolFamilies(ROOM, BEN, ["almanac"]);
    removeParticipant(ROOM, BEN);
    expect(held(BEN, PERSONAL)).toEqual([]);
    addParticipant(ROOM, BEN, "member");
    expect(held(BEN, PERSONAL)).toEqual([]);
  });

  test("the household's default and the persona's open nothing personal in a room", () => {
    setConversationToolFamilies(ROOM, ADA, null);
    const before = db.query(`SELECT default_tool_families FROM households WHERE id = 'default'`).get() as { default_tool_families: string | null } | null;
    db.run(`INSERT OR IGNORE INTO households (id) VALUES ('default')`);
    db.run(`UPDATE households SET default_tool_families = ? WHERE id = 'default'`, [JSON.stringify(["almanac", "agenda", "atlas"])]);
    try {
      expect(held(ADA, PERSONAL)).toEqual([]);
      expect(held(BEN, PERSONAL)).toEqual([]);
    } finally {
      db.run(`UPDATE households SET default_tool_families = ? WHERE id = 'default'`, [before?.default_tool_families ?? null]);
    }
  });

  test("the corpus and the mailboxes are never held in a room, chosen or not", () => {
    // The server's own (the corpus, the mailboxes), a tool that declares itself
    // never held, and a folder that declares nothing: the closed answer.
    setConversationToolFamilies(ROOM, ADA, [...PRIVATE_ONLY, "tri", "sansmot", "inconnu"]);
    for (const t of ["corpus__search", "email__search", "tri__latest_proposal", "sansmot__read", "inconnu__read"]) {
      expect(roomToolAllowed(t, ROOM, ADA)).toBe(false);
      expect(roomToolAllowed(t, ROOM, BEN)).toBe(false);
    }
    expect(roomRule("sansmot")).toBe("never");
    expect(roomRule("inconnu")).toBe("never");
    // A member's own server stays a matter of their own choice.
    expect(roomRule("x_abc")).toBe("own_choice");
  });

  test("a manifest cannot open what the server keeps shut, and a bad one opens nothing", () => {
    // A folder named after the corpus or the mailboxes, declaring itself shared.
    expect(roomRule("corpus")).toBe("never");
    expect(roomRule("email")).toBe("never");
    // …or after a member's own server: its manifest is not read at all.
    expect(roomRule("x_faux")).toBe("own_choice");
    expect(sharedInRoom()).toEqual(["web", "etagere"]);
    // A neighbour of the notes by name only.
    expect(roomRule("gardener")).toBe("never");
    expect(roomRule("garden-notes")).toBe("own_choice");
    // Broken JSON, an unknown rule, a title too long, an icon that is not one.
    for (const id of ["casse", "flou", "long", "icone"]) {
      expect(roomRule(id), id).toBe("never");
      setConversationToolFamilies(ROOM, ADA, [id]);
      expect(roomToolAllowed(`${id}__read`, ROOM, ADA), id).toBe(false);
    }
  });

  test("no member, an unknown room: nothing personal", () => {
    expect(roomToolAllowed("almanac__list_entries", ROOM, undefined)).toBe(false);
    expect(roomToolAllowed("almanac__list_entries", "no-such-room", ADA)).toBe(false);
  });

  test("the turn applies it to every tool it gathers for a room", () => {
    const src = fs.readFileSync(path.join(import.meta.dir, "..", "src", "services", "claude.ts"), "utf8");
    expect(src).toContain(".filter((t) => !isRoom || roomToolAllowed(t.name, conversationId, memberId))");
  });
});

describe("INV-ISO-16: the choice, through the running server", () => {
  let house: Household;
  let ada: Member, ben: Member, cleo: Member;
  let id: string;
  beforeAll(async () => {
    house = await startHousehold();
    ada = await house.join("ada");
    ben = await house.join("ben");
    cleo = await house.join("cleo");
    id = ((await (await house.call(ada.token, "POST", "/api/conversations", {})).json()) as { id: string }).id;
    expect((await house.call(ada.token, "POST", `/api/conversations/${id}/participants`, { member_id: ben.id })).status).toBe(201);
  }, 60_000);
  afterAll(async () => { await house?.stop(); });

  const chosen = async (m: Member) => (await (await house.call(m.token, "GET", `/api/conversations/${id}/tool-families`)).json()) as { selected: string[]; overridden: boolean };
  const choose = (m: Member, families: unknown) => house.call(m.token, "PATCH", `/api/conversations/${id}/tool-families`, { families });

  test("each participant sets and reads a choice of their own", async () => {
    expect((await choose(ada, ["calendar"])).status).toBe(200);
    expect((await choose(ben, ["almanac"])).status).toBe(200);
    const adas = await chosen(ada);
    const bens = await chosen(ben);
    expect(adas.selected).toContain("calendar");
    expect(adas.selected).not.toContain("almanac");
    expect(bens.selected).toContain("almanac");
    expect(bens.selected).not.toContain("calendar");
    expect(bens.overridden).toBe(true);
    // Nothing personal that nobody switched on, the web for everyone.
    for (const view of [adas, bens]) {
      expect(view.selected).toContain("web");
      for (const f of ["corpus", "email", "atlas", "herbier"]) expect(view.selected).not.toContain(f);
    }
  });

  test("someone outside the room neither reads nor sets one; a malformed choice is refused", async () => {
    expect((await choose(cleo, ["almanac"])).status).toBe(404);
    expect((await house.call(cleo.token, "GET", `/api/conversations/${id}/tool-families`)).status).toBe(404);
    expect((await choose(ben, "almanac")).status).toBe(400);
    expect((await choose(ben, [42])).status).toBe(400);
    expect((await chosen(ben)).selected).toContain("almanac");
  });
});
