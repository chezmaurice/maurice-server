/**
 * INV-IA-01 in a room: what a member wrote goes to a provider only with that
 * member's yes, whoever asks Maurice.
 *
 * In a conversation of several, the turn is asked for by one member, and the
 * provider is handed the room's history — what everyone in it wrote. The
 * asker's yes covers the asker's words, not those of a member who never
 * answered, or said no.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const db = (await import("../src/db")).default;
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

const handed = ((globalThis as any).__roomConsentSpy = [] as string[]);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maurice-roomconsent-"));
const realFetch = globalThis.fetch;

beforeAll(async () => {
  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
  for (const [id, name] of [[ANNA, "Anna"], [BEN, "Ben"]] as const) {
    db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, name]);
  }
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
});

async function roomTurn(): Promise<string> {
  const room = createConversation(ANNA);
  addParticipant(room.id, BEN);
  addMessage(room.id, "user", `${BENS} ce que Ben a dit dans la salle.`, { authorId: BEN });
  addMessage(room.id, "user", "Maurice, qu'en penses-tu ?", { authorId: ANNA });
  handed.length = 0;
  for await (const _ of streamResponse(room.id, "X", null, ANNA)) { /* drain */ }
  return handed.join("\n");
}

test("a room's turn asked by a member who said yes hands the provider nothing a member who never answered wrote", async () => {
  db.run(`DELETE FROM ai_consent WHERE user_id = ?`, [BEN]);
  expect(await roomTurn()).not.toContain(BENS);
});

test("nor what a member who said no wrote", async () => {
  setConsent(BEN, "declined", []);
  expect(await roomTurn()).not.toContain(BENS);
});

test("the control: once that member says yes to the provider, their words are part of the turn", async () => {
  setConsent(BEN, "accepted", ["roomspy"]);
  expect(await roomTurn()).toContain(BENS);
});
