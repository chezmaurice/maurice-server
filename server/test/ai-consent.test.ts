/**
 * Consent to send a member's data to AI providers (services/aiConsent.ts):
 * what the apps are told to ask, what a yes covers, and that a no is held by
 * the server — not only by the app that asked.
 */
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { MEMBER } from "./_member";

const db = (await import("../src/db")).default;
const me = (await import("../src/routes/me")).default;
const dictation = (await import("../src/routes/dictation")).default;
const { createSession } = await import("../src/services/auth");
const { aiAllowed, embeddingProvider, setConsent, uncovered } = await import("../src/services/aiConsent");
const { ancillaryComplete, AncillaryError } = await import("../src/services/ancillary");

const auth = { Authorization: `Bearer ${createSession(MEMBER.id).token}`, "Content-Type": "application/json" };

beforeAll(() => {
  db.run(`INSERT OR IGNORE INTO models (id, name, tier, provider) VALUES ('consent-test-model', 'Consent test', 'cloud', 'scaleway')`);
});

afterEach(() => {
  db.run(`DELETE FROM ai_consent WHERE user_id = ?`, [MEMBER.id]);
  db.run(`UPDATE households SET scaleway_api_key = NULL WHERE id = 'default'`);
  delete process.env.MAURICE_DICTATION_ENGINE;
  delete process.env.CORPUS_EMBEDDING_BASE_URL;
});

afterAll(() => {
  db.run(`DELETE FROM models WHERE id = 'consent-test-model'`);
});

test("a member with no answer on file is refused: silence is not a yes", () => {
  expect(aiAllowed(MEMBER.id, "scaleway")).toBe(false);
  expect(aiAllowed(MEMBER.id, "anthropic")).toBe(false);
  expect(aiAllowed(MEMBER.id, "ollama")).toBe(true);
  expect(uncovered(MEMBER.id, ["scaleway", "ollama"])).toEqual(["scaleway"]);
});

test("a no stops every provider outside the house, and never a local model", () => {
  setConsent(MEMBER.id, "declined", ["scaleway"]);
  expect(aiAllowed(MEMBER.id, "scaleway")).toBe(false);
  expect(aiAllowed(MEMBER.id, "anthropic")).toBe(false);
  expect(aiAllowed(MEMBER.id, "ollama")).toBe(true);
});

test("a yes covers the providers it named, and only those", () => {
  setConsent(MEMBER.id, "accepted", ["scaleway", "ollama"]);
  expect(aiAllowed(MEMBER.id, "scaleway")).toBe(true);
  expect(aiAllowed(MEMBER.id, "anthropic")).toBe(false);
  expect(uncovered(MEMBER.id, ["scaleway", "anthropic", "ollama"])).toEqual(["anthropic"]);
});

test("the household's own work, done for no member, is not asked about", () => {
  setConsent(MEMBER.id, "declined", []);
  expect(aiAllowed(null, "scaleway")).toBe(true);
});

test("the embedding provider is read from the container's settings", () => {
  expect(embeddingProvider()).toBe(null);
  process.env.CORPUS_EMBEDDING_BASE_URL = "https://api.scaleway.ai/v1";
  expect(embeddingProvider()).toBe("scaleway");
  process.env.CORPUS_EMBEDDING_BASE_URL = "http://localhost:11434/v1";
  expect(embeddingProvider()).toBe(null);
});

test("the route asks for an answer until there is one, and records it", async () => {
  db.run(`UPDATE households SET scaleway_api_key = 'sk-test' WHERE id = 'default'`);
  process.env.MAURICE_DICTATION_ENGINE = "scaleway";

  const first = await (await me.request("/ai-consent", { headers: auth })).json() as any;
  expect(first.record).toBe(null);
  expect(first.needs_answer).toBe(true);
  expect(first.providers.map((p: any) => p.id)).toContain("scaleway");
  expect(first.providers.find((p: any) => p.id === "scaleway").name).toBe("Scaleway Generative APIs");

  const shown: string[] = first.providers.map((p: any) => p.id);
  const partial = await (await me.request("/ai-consent", {
    method: "PUT", headers: auth, body: JSON.stringify({ status: "accepted", providers: ["scaleway", "nowhere"] }),
  })).json() as any;
  // Only providers the household uses are kept, and what was left out is asked again.
  expect(partial.record.providers).toEqual(["scaleway"]);
  expect(partial.needs_answer).toBe(shown.length > 1);

  const after = await (await me.request("/ai-consent", {
    method: "PUT", headers: auth, body: JSON.stringify({ status: "accepted", providers: shown }),
  })).json() as any;
  expect(after.record.status).toBe("accepted");
  expect(after.needs_answer).toBe(false);

  const bad = await me.request("/ai-consent", { method: "PUT", headers: auth, body: JSON.stringify({ status: "maybe" }) });
  expect(bad.status).toBe(400);
});

test("a no is held by the server: no dictation clip goes to Scaleway", async () => {
  db.run(`UPDATE households SET scaleway_api_key = 'sk-test' WHERE id = 'default'`);
  process.env.MAURICE_DICTATION_ENGINE = "scaleway";
  setConsent(MEMBER.id, "declined", []);

  const info = await (await dictation.request("/", { headers: auth })).json() as any;
  expect(info.allowed).toBe(false);
  expect(info.available).toBe(false);

  const res = await dictation.request("/?duration=2", {
    method: "POST", headers: { ...auth, "Content-Type": "audio/mp4" }, body: new Uint8Array(16),
  });
  expect(res.status).toBe(403);
});

test("a no is held by the server: background work for the member is refused before any call", async () => {
  db.run(`UPDATE households SET scaleway_api_key = 'sk-test' WHERE id = 'default'`);
  setConsent(MEMBER.id, "declined", []);
  let err: unknown = null;
  try {
    await ancillaryComplete({
      invocation: "conversation_summary", memberId: MEMBER.id, model: "consent-test-model", prompt: "hi", maxTokens: 16,
    });
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(AncillaryError);
  expect((err as InstanceType<typeof AncillaryError>).status).toBe(403);
});

// ── Silence is not a yes, and a yes is to named providers (INV-IA-01, INV-IA-02) ──

/** Runs `work` with the network replaced by a counter: what would have left the house. */
async function sent(work: () => Promise<unknown>): Promise<{ calls: number; error: unknown }> {
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error("network reached"); }) as unknown as typeof fetch;
  let error: unknown = null;
  try { await work(); } catch (e) { error = e; } finally { globalThis.fetch = real; }
  return { calls, error };
}

const background = (model: string) => () => ancillaryComplete({
  invocation: "conversation_summary", memberId: MEMBER.id, model, prompt: "hi", maxTokens: 16,
});

test("a member who never answered: no dictation clip and no background work leave the house", async () => {
  db.run(`UPDATE households SET scaleway_api_key = 'sk-test' WHERE id = 'default'`);
  process.env.MAURICE_DICTATION_ENGINE = "scaleway";

  const info = await (await dictation.request("/", { headers: auth })).json() as any;
  expect(info.allowed).toBe(false);

  const clip = await sent(async () => {
    const res = await dictation.request("/?duration=2", {
      method: "POST", headers: { ...auth, "Content-Type": "audio/mp4" }, body: new Uint8Array(16),
    });
    expect(res.status).toBe(403);
  });
  expect(clip.error).toBe(null);
  expect(clip.calls).toBe(0);

  const work = await sent(background("consent-test-model"));
  expect(work.error).toBeInstanceOf(AncillaryError);
  expect((work.error as InstanceType<typeof AncillaryError>).status).toBe(403);
  expect(work.calls).toBe(0);
});

test("a provider that appears after the yes is not covered by it: refused until the member is asked again", async () => {
  db.run(`UPDATE households SET scaleway_api_key = 'sk-test' WHERE id = 'default'`);
  // The household adds a provider: a key, and a model on it.
  db.run(`UPDATE households SET mistral_api_key = 'sk-test' WHERE id = 'default'`);
  db.run(`INSERT OR IGNORE INTO models (id, name, tier, provider) VALUES ('consent-test-later', 'Later', 'cloud', 'mistral')`);
  try {
    setConsent(MEMBER.id, "accepted", ["scaleway"]);

    // The provider that was accepted is not stopped by consent…
    const covered = await sent(background("consent-test-model"));
    expect((covered.error as { status?: number } | null)?.status).not.toBe(403);

    // …the one that came later is, before anything is sent.
    const later = await sent(background("consent-test-later"));
    expect(later.error).toBeInstanceOf(AncillaryError);
    expect((later.error as InstanceType<typeof AncillaryError>).status).toBe(403);
    expect(later.calls).toBe(0);
    expect(uncovered(MEMBER.id, ["scaleway", "mistral"])).toEqual(["mistral"]);

    // Saying yes to it lifts the refusal; a later no closes both again.
    setConsent(MEMBER.id, "accepted", ["scaleway", "mistral"]);
    expect(aiAllowed(MEMBER.id, "mistral")).toBe(true);
    setConsent(MEMBER.id, "declined", []);
    expect(aiAllowed(MEMBER.id, "scaleway")).toBe(false);
    expect(aiAllowed(MEMBER.id, "mistral")).toBe(false);
  } finally {
    db.run(`DELETE FROM models WHERE id = 'consent-test-later'`);
    db.run(`UPDATE households SET mistral_api_key = NULL WHERE id = 'default'`);
  }
});

test("the apps are told to ask again when the household starts using a provider the yes did not name", async () => {
  // The member answers yes to everything in use today.
  const first = await (await me.request("/ai-consent", { headers: auth })).json() as any;
  const shown: string[] = first.providers.map((p: any) => p.id);
  const answered = await (await me.request("/ai-consent", {
    method: "PUT", headers: auth, body: JSON.stringify({ status: "accepted", providers: shown }),
  })).json() as any;
  expect(answered.record.status).toBe("accepted");
  expect(answered.needs_answer).toBe(false);

  // The household changes what embeds its search index: a provider that was not there.
  process.env.CORPUS_EMBEDDING_BASE_URL = "https://api.mistral.ai/v1";
  const changed = await (await me.request("/ai-consent", { headers: auth })).json() as any;
  expect(shown).not.toContain("mistral");
  expect(changed.providers.map((p: any) => p.id)).toContain("mistral");
  expect(changed.needs_answer).toBe(true);
  expect(changed.uncovered).toContain("mistral");
  // Until they do, the server holds the line itself: nothing of theirs goes to it.
  expect(aiAllowed(MEMBER.id, "mistral")).toBe(false);

  // Saying yes to it settles it; the earlier yes still stands for the others.
  const again = await (await me.request("/ai-consent", {
    method: "PUT", headers: auth, body: JSON.stringify({ status: "accepted", providers: changed.providers.map((p: any) => p.id) }),
  })).json() as any;
  expect(again.needs_answer).toBe(false);
  expect(aiAllowed(MEMBER.id, "mistral")).toBe(true);
  for (const p of shown) expect(aiAllowed(MEMBER.id, p)).toBe(true);
});

test("a household that thinks on Lyceum and keeps Scaleway for dictation and embeddings asks about both", async () => {
  const before = db.query(`SELECT default_model, ancillary_model FROM households WHERE id = 'default'`).get() as any;
  // What the tower writes: the household's Scaleway identity, then its provider's key and models.
  db.run(
    `UPDATE households SET scaleway_api_key = 'sk-test', lyceum_api_key = 'lk-test',
       default_model = 'deepseek/deepseek-v4.1-flash', ancillary_model = 'deepseek/deepseek-v4.1-flash' WHERE id = 'default'`,
  );
  process.env.MAURICE_DICTATION_ENGINE = "scaleway";
  process.env.CORPUS_EMBEDDING_BASE_URL = "https://api.scaleway.ai/v1";
  // A household just made has no pin yet; other suites leave theirs behind.
  const pins = db.query(`SELECT * FROM ancillary_models`).all() as Record<string, any>[];
  db.run(`DELETE FROM ancillary_models`);
  try {
    const view = await (await me.request("/ai-consent", { headers: auth })).json() as any;
    const ids = view.providers.map((p: any) => p.id);
    expect(ids).toContain("lyceum");
    expect(ids).toContain("scaleway");
    expect(view.providers.find((p: any) => p.id === "lyceum").name).toBe("Lyceum Technology");
    // Each says what it receives, so the member sees why Scaleway is there.
    expect(view.providers.find((p: any) => p.id === "lyceum").uses).toEqual(["models"]);
    expect(view.providers.find((p: any) => p.id === "scaleway").uses).toEqual(["dictation", "notes_search"]);

    // A yes to Lyceum alone leaves Scaleway to be asked.
    setConsent(MEMBER.id, "accepted", ["lyceum"]);
    const after = await (await me.request("/ai-consent", { headers: auth })).json() as any;
    expect(after.needs_answer).toBe(true);
    expect(after.uncovered).toContain("scaleway");
  } finally {
    for (const row of pins) {
      const cols = Object.keys(row);
      db.run(`INSERT OR REPLACE INTO ancillary_models (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, cols.map((c) => row[c]));
    }
    db.run(`UPDATE households SET lyceum_api_key = NULL, default_model = ?, ancillary_model = ? WHERE id = 'default'`,
      [before.default_model, before.ancillary_model]);
  }
});
