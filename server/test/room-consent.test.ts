/**
 * INV-IA-01 in a room: what a member wrote goes to a provider only with that
 * member's yes, whoever asks Maurice.
 *
 * In a conversation of several, the turn is asked for by one member, and the
 * provider is handed the room's history — what everyone in it wrote. The
 * asker's yes covers the asker's words, not those of a member who never
 * answered, or said no — neither what they wrote nor what they put on the
 * room's table.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const GARDENS = fs.mkdtempSync(path.join(os.tmpdir(), "maurice-roomconsent-gardens-"));
process.env.MAURICE_GARDENS_DIR = GARDENS;

const db = (await import("../src/db")).default;
const table = await import("../src/services/composer/roomTable");
const { createConversation, addMessage, addParticipant } = await import("../src/services/conversations");
const { streamResponse } = await import("../src/services/claude");
const { loadProviderPlugins } = await import("../src/services/providerPluginLoader");
const { _resetProviderPlugins } = await import("../src/services/providerPlugins");
const { setAccess, setEverydayModel } = await import("../src/services/modelAccess");
const { setConsent } = await import("../src/services/aiConsent");

const ANNA = "rc-anna";
const BEN = "rc-ben";
const MODEL = "room-consent-spy";
const BENS = "ZQBENWORDS";
const BENS_NOTE = "ZQBENNOTE";

const handed = ((globalThis as any).__roomConsentSpy = [] as string[]);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maurice-roomconsent-"));
const realFetch = globalThis.fetch;

beforeAll(async () => {
  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
  for (const [id, name] of [[ANNA, "Anna"], [BEN, "Ben"]] as const) {
    db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, name]);
  }
  fs.mkdirSync(path.join(GARDENS, BEN, "notes", "en"), { recursive: true });
  fs.writeFileSync(path.join(GARDENS, BEN, "notes", "en", "potager.md"), `---\ntitle: Potager\n---\n\n${BENS_NOTE} le potager de Ben.\n`);
  globalThis.fetch = (async (input: any) => { throw new Error(`unexpected fetch in test: ${String(input?.url ?? input)}`); }) as unknown as typeof fetch;
  const file = path.join(dir, "spy.ts");
  fs.writeFileSync(
    file,
    `export default (host) => {
       host.addModel({ id: "${MODEL}", name: "Spy", tier: "cloud", vendor: "Spy", provider: "roomspy", ctx: 100 });
       return {
         provider: "roomspy",
         metered: false,
         configured: () => true,
         acceptsTools: () => true,
         async *turn(t) {
           const { callTool, signal, ...rest } = t;
           globalThis.__roomConsentSpy.push(JSON.stringify(rest));
           yield { type: "text", text: "ok" };
         },
       };
     };`,
  );
  expect(await loadProviderPlugins(file)).toEqual(["roomspy"]);
  setAccess(ANNA, MODEL, true);
  expect(setEverydayModel(ANNA, MODEL)).toBe(true);
  setConsent(ANNA, "accepted", ["roomspy"]);
});

afterAll(() => {
  globalThis.fetch = realFetch;
  _resetProviderPlugins();
  delete (globalThis as any).__roomConsentSpy;
  db.run(`DELETE FROM ai_consent WHERE user_id IN (?, ?)`, [ANNA, BEN]);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(GARDENS, { recursive: true, force: true });
});

async function roomTurn(): Promise<string> {
  const room = createConversation(ANNA);
  addParticipant(room.id, BEN);
  expect(table.putOnTable(room.id, BEN, { type: "note", id: "potager", recurse: false }).ok).toBe(true);
  addMessage(room.id, "user", `${BENS} ce que Ben a dit dans la salle.`, { authorId: BEN });
  addMessage(room.id, "user", "Maurice, qu'en penses-tu ?", { authorId: ANNA });
  handed.length = 0;
  for await (const _ of streamResponse(room.id, "X", null, ANNA)) { /* drain */ }
  return handed.join("\n");
}

test("a room's turn asked by a member who said yes hands the provider nothing a member who never answered wrote or put on the table", async () => {
  db.run(`DELETE FROM ai_consent WHERE user_id = ?`, [BEN]);
  const handed = await roomTurn();
  expect(handed).not.toContain(BENS);
  expect(handed).not.toContain(BENS_NOTE);
  expect(handed).toContain("Ben wrote here");
});

test("nor what a member who said no wrote or put on the table", async () => {
  setConsent(BEN, "declined", []);
  const handed = await roomTurn();
  expect(handed).not.toContain(BENS);
  expect(handed).not.toContain(BENS_NOTE);
});

test("the control: once that member says yes to the provider, their words and their note are part of the turn", async () => {
  setConsent(BEN, "accepted", ["roomspy"]);
  const handed = await roomTurn();
  expect(handed).toContain(BENS);
  expect(handed).toContain(BENS_NOTE);
});

test("a past room loaded into a member's own conversation carries only the words of those who said yes", async () => {
  const { saveSpec } = await import("../src/services/composer/specs");
  db.run(`DELETE FROM ai_consent WHERE user_id = ?`, [BEN]);
  const past = createConversation(ANNA);
  addParticipant(past.id, BEN);
  addMessage(past.id, "user", `${BENS} dans une salle d'hier.`, { authorId: BEN });
  addMessage(past.id, "user", "Et toi Anna ?", { authorId: ANNA });
  const mine = createConversation(ANNA);
  expect("errors" in saveSpec(ANNA, mine.id, [{ type: "conversation", id: past.id, representation: "full" }])).toBe(false);
  addMessage(mine.id, "user", "Reprends la salle d'hier.", { authorId: ANNA });
  handed.length = 0;
  for await (const _ of streamResponse(mine.id, "X", null, ANNA)) { /* drain */ }
  const sent = handed.join("\n");
  expect(sent).toContain("Et toi Anna ?");
  expect(sent).not.toContain(BENS);
});

test("a room's summary is written without the words of a member who has not said yes to the summary's provider", async () => {
  const summaries = await import("../src/services/composer/conversationSummary");
  const { ancillaryModel } = await import("../src/services/ancillary");
  const { getModel } = await import("../src/services/models");
  const { isLocalProvider } = await import("../src/services/aiConsent");
  expect(isLocalProvider(getModel(ancillaryModel("conversation_summary"))?.provider)).toBe(false);
  db.run(`DELETE FROM ai_consent WHERE user_id = ?`, [BEN]);
  const room = createConversation(ANNA);
  addParticipant(room.id, BEN);
  addMessage(room.id, "user", `${BENS} pour le résumé.`, { authorId: BEN });
  addMessage(room.id, "user", "Résumons.", { authorId: ANNA });
  let given = "";
  summaries.setSummaryGenerator(async ({ transcript }) => { given = transcript; return "résumé"; });
  try {
    await summaries.ensureSummary(room.id);
  } finally {
    summaries.setSummaryGenerator(null);
  }
  expect(given).toContain("Résumons.");
  expect(given).not.toContain(BENS);
});

test("a domain's brief reads, in a conversation of several, only what the member wrote", async () => {
  const { turnsOf } = await import("../src/services/domainBriefs");
  const room = createConversation(ANNA);
  addParticipant(room.id, BEN);
  addMessage(room.id, "user", `${BENS} dans une salle rattachée à un domaine d'Anna.`, { authorId: BEN });
  addMessage(room.id, "user", "Mes notes de jardin.", { authorId: ANNA });
  addMessage(room.id, "assistant", "Bien noté.");
  const turns = turnsOf(room.id, null, ANNA).map((t) => t.content).join("\n");
  expect(turns).toContain("Mes notes de jardin.");
  expect(turns).toContain("Bien noté.");
  expect(turns).not.toContain(BENS);
});

test("web search is offered only to a member whose yes names the household's search provider", async () => {
  const before = process.env.STAAN_API_KEY;
  process.env.STAAN_API_KEY = "test-key";
  try {
    const ask = async () => {
      const mine = createConversation(ANNA);
      addMessage(mine.id, "user", "Cherche sur le web.", { authorId: ANNA });
      handed.length = 0;
      for await (const _ of streamResponse(mine.id, "X", null, ANNA)) { /* drain */ }
      return handed.join("\n");
    };
    setConsent(ANNA, "accepted", ["roomspy"]);
    expect(await ask()).not.toContain("web_search");
    setConsent(ANNA, "accepted", ["roomspy", "staan"]);
    expect(await ask()).toContain("web_search");
  } finally {
    if (before === undefined) delete process.env.STAAN_API_KEY; else process.env.STAAN_API_KEY = before;
    setConsent(ANNA, "accepted", ["roomspy"]);
  }
});

test("a member who never answered is told to update the app; one who said no, where to change it", async () => {
  setAccess(BEN, MODEL, true);
  expect(setEverydayModel(BEN, MODEL)).toBe(true);
  const refusal = async () => {
    const mine = createConversation(BEN);
    addMessage(mine.id, "user", "Bonjour.", { authorId: BEN });
    let said = "";
    for await (const e of streamResponse(mine.id, "X", null, BEN) as AsyncIterable<any>) if (e.type === "error") said = e.message;
    return said;
  };
  db.run(`DELETE FROM ai_consent WHERE user_id = ?`, [BEN]);
  expect(await refusal()).toContain("Update the Maurice app");
  setConsent(BEN, "declined", []);
  const no = await refusal();
  expect(no).toContain("Settings → My data");
  expect(no).not.toContain("Update the Maurice app");
  db.run(`DELETE FROM ai_consent WHERE user_id = ?`, [BEN]);
});

// ── The table moved since Maurice last replied ──────────────────
//
// The thread a model reads shows no trace of the table: without a word, its
// own earlier "I have nothing on this" stands after a note was put there.

const CHANGED = "The room's table changed since your last reply";

/** A room where Maurice replied an hour ago; `before` runs before that reply, `after` after it. */
async function movedTurn(before: (room: string) => void, after: (room: string) => void): Promise<string> {
  const room = createConversation(ANNA);
  addParticipant(room.id, BEN);
  before(room.id);
  db.run(`UPDATE room_table SET added_at = datetime('now', '-2 hours') WHERE conversation_id = ?`, [room.id]);
  db.run(`UPDATE conversation_events SET created_at = datetime('now', '-2 hours') WHERE conversation_id = ?`, [room.id]);
  addMessage(room.id, "user", "Maurice, où en est-on ?", { authorId: ANNA });
  const reply = addMessage(room.id, "assistant", "Je n'ai aucune note sous les yeux.");
  db.run(`UPDATE messages SET created_at = datetime('now', '-1 hours') WHERE id = ?`, [reply.id]);
  after(room.id);
  addMessage(room.id, "user", "Et maintenant ?", { authorId: ANNA });
  handed.length = 0;
  for await (const _ of streamResponse(room.id, "X", null, ANNA)) { /* drain */ }
  return handed.join("\n");
}

const put = (room: string) => { expect(table.putOnTable(room, BEN, { type: "note", id: "potager", recurse: false }).ok).toBe(true); };

test("a turn that follows a note put on the table says the table changed, by a count and nothing else", async () => {
  setConsent(BEN, "accepted", ["roomspy"]);
  const sent = await movedTurn(() => {}, put);
  expect(sent).toContain(CHANGED);
  expect(sent).toContain("1 item was put on the room's table");
  expect(sent).toContain(BENS_NOTE);
  // The word about the change names neither the note nor who put it there.
  const word = sent.slice(sent.indexOf(CHANGED));
  expect(word.slice(0, 400)).not.toContain("Potager");
  expect(word.slice(0, 400)).not.toContain("Ben");
});

test("nothing is said of a change the turn's provider may not be told of", async () => {
  db.run(`DELETE FROM ai_consent WHERE user_id = ?`, [BEN]);
  const sent = await movedTurn(() => {}, put);
  expect(sent).not.toContain(CHANGED);
  expect(sent).not.toContain(BENS_NOTE);
  setConsent(BEN, "accepted", ["roomspy"]);
});

test("nor when the table has not moved since the last reply", async () => {
  const sent = await movedTurn(put, () => {});
  expect(sent).toContain(BENS_NOTE);
  expect(sent).not.toContain(CHANGED);
});

test("what was taken off the table is said to be gone, and is", async () => {
  const sent = await movedTurn(put, (room) => { expect(table.takeOffTable(room, BEN, "note:potager")).toBe("ok"); });
  expect(sent).toContain(CHANGED);
  expect(sent).toContain("1 was taken off it");
  expect(sent).toContain("Nothing is on it now");
  expect(sent).not.toContain(BENS_NOTE);
});
