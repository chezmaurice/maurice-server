/**
 * INV-ISO-06 — what a turn carries to the provider when several people are in
 * the conversation. Alone with Maurice, a member's turn carries what Maurice
 * knows of them: the facts they kept and the index of their domains, and the
 * two tools that read and write them. In a room it carries none of it, for
 * whoever speaks — the member whose memory it is included — since everyone in
 * the room reads the answer.
 *
 * The provider is a plugin that records the system prompt and the tools it is
 * handed, and tries to call the two tools by name: the whole turn runs, and
 * what is checked is what would have left the server.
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
const facts = await import("../src/services/lifeFacts");
const briefs = await import("../src/services/domainBriefs");
const { domainBriefTool } = await import("../src/services/domainTools");
const { setConsent } = await import("../src/services/aiConsent");

const ANNA = "rc-anna";
const BEN = "rc-ben";
const MODEL = "room-spy-model";
const FACT = "ZQFACT Anna garde un secret.";
const BRIEF = "ZQBRIEF the allotment's private plan";
const DOMAIN = "ZQDOMAIN Kitchen garden";
const BRIEF_TOOL = domainBriefTool().name;
const FACT_TOOL = facts.rememberFactTool().name;

type Seen = { memberId: string; system: string; tools: string[]; called: Record<string, unknown> };
const seen = ((globalThis as any).__roomSpy = [] as Seen[]);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maurice-roomspy-"));
const realFetch = globalThis.fetch;

beforeAll(async () => {
  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
  for (const [id, name] of [[ANNA, "Anna"], [BEN, "Ben"]] as const) {
    db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, name]);
  }
  globalThis.fetch = (async (input: any) => { throw new Error(`unexpected fetch in test: ${String(input?.url ?? input)}`); }) as typeof fetch;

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
           const called = {};
           for (const name of ${JSON.stringify([BRIEF_TOOL, FACT_TOOL])}) {
             try { called[name] = await t.callTool(name, { domain: "${DOMAIN}", name: "${DOMAIN}", text: "x", fact: "x" }, 1); }
             catch (e) { called[name] = { threw: String(e) }; }
           }
           globalThis.__roomSpy.push({ memberId: t.memberId, system: t.system, tools: t.tools.map((x) => x.name), called });
           yield { type: "text", text: "ok" };
         },
       };
     };`,
  );
  expect(await loadProviderPlugins(file)).toEqual(["roomspy"]);
  for (const id of [ANNA, BEN]) {
    setAccess(id, MODEL, true);
    expect(setEverydayModel(id, MODEL)).toBe(true);
    setConsent(id, "accepted", ["roomspy"]);
  }

  // What Maurice knows of Anna: a fact she kept, and a domain with its brief.
  facts.setFactJudge(async (req) => ({ text: `KEEP ${req.prompt}`, model: "t", provider: "test", stop: "end", usage: null }));
  const { fact } = facts.proposeFact(ANNA, FACT, "rc-source");
  facts.decideFact(ANNA, fact!.id, true);
  db.run(`INSERT OR IGNORE INTO maurices (id, name, tagline, created_by) VALUES ('rc-domain', ?, 'beds', ?)`, [DOMAIN, ANNA]);
  briefs.setBriefText("rc-domain", ANNA, BRIEF);
  briefs.storeSummary("rc-domain", ANNA, BRIEF);
});

afterAll(() => {
  globalThis.fetch = realFetch;
  _resetProviderPlugins();
  facts.setFactJudge(null);
  delete (globalThis as any).__roomSpy;
  fs.rmSync(dir, { recursive: true, force: true });
});

async function turn(conversationId: string, speaker: string): Promise<Seen> {
  addMessage(conversationId, "user", "Que sais-tu de moi ?", { authorId: speaker });
  seen.length = 0;
  for await (const _ of streamResponse(conversationId, "X", null, speaker)) { /* drain */ }
  expect(seen).toHaveLength(1);
  return seen[0]!;
}

const carriesAnna = (s: Seen) => [FACT, BRIEF, DOMAIN].filter((m) => s.system.includes(m) || JSON.stringify(s.called).includes(m));

test("alone with Maurice, the turn carries what Maurice knows of the member — the control", async () => {
  expect(facts.factsForPrompt(ANNA)).toContain(FACT);
  expect(briefs.briefsForPrompt(ANNA, "Anna")).toContain(DOMAIN);
  const s = await turn(createConversation(ANNA).id, ANNA);
  expect(s.memberId).toBe(ANNA);
  expect(s.system).toContain(FACT);
  expect(s.system).toContain(DOMAIN);
  expect(s.tools).toContain(BRIEF_TOOL);
  expect(s.tools).toContain(FACT_TOOL);
  // Called by name, the brief tool answers with the whole brief.
  expect(JSON.stringify(s.called[BRIEF_TOOL])).toContain(BRIEF);
});

test("in a room, her own turn carries none of it, and the two tools are not handed over", async () => {
  const room = createConversation(ANNA).id;
  addParticipant(room, BEN);
  const s = await turn(room, ANNA);
  // Called by name all the same, both are refused rather than run.
  for (const name of [BRIEF_TOOL, FACT_TOOL]) expect((s.called[name] as any)?.isError).toBe(true);
  expect(facts.proposedFacts(ANNA).filter((f) => f.conversation_id === room)).toEqual([]);
  expect(carriesAnna(s)).toEqual([]);
  expect(s.tools).not.toContain(BRIEF_TOOL);
  expect(s.tools).not.toContain(FACT_TOOL);
});

test("in a room, the other participant's turn carries nothing of hers either, in her room or his", async () => {
  const hers = createConversation(ANNA).id;
  addParticipant(hers, BEN);
  const inHers = await turn(hers, BEN);
  expect(inHers.memberId).toBe(BEN);
  expect(carriesAnna(inHers)).toEqual([]);
  expect(inHers.tools).not.toContain(BRIEF_TOOL);
  expect(inHers.tools).not.toContain(FACT_TOOL);

  const his = createConversation(BEN).id;
  addParticipant(his, ANNA);
  expect(carriesAnna(await turn(his, BEN))).toEqual([]);
  expect(carriesAnna(await turn(his, ANNA))).toEqual([]);
});

test("alone, another member's turn carries nothing of hers", async () => {
  const s = await turn(createConversation(BEN).id, BEN);
  expect(carriesAnna(s)).toEqual([]);
});
