/**
 * INV-IA-01 — nothing of a member goes to an outside provider without their
 * yes. The yes is checked in one place, the ancillary door
 * (services/ancillary.ts), and only for the member the call names: a call
 * that names nobody is taken for the household's own work and goes through.
 * So every call through that door says whose text it carries — or is written
 * below, with the reason it carries nobody's.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, expect, test } from "bun:test";

const ROOT = path.resolve(import.meta.dir, "..");
const sources = (dir: string): string[] =>
  fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (e.name === "node_modules" ? [] : sources(path.join(dir, e.name)))
      : e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") ? [path.join(dir, e.name)] : []);

/** The argument of each call that hands the door a request written in place. */
function requests(file: string): Array<{ line: number; text: string }> {
  const src = fs.readFileSync(path.join(ROOT, file), "utf8");
  const found: Array<{ line: number; text: string }> = [];
  for (const m of src.matchAll(/\binvocation\b\s*[:,}]/g)) {
    // Walk out to the object literal this property sits in.
    let depth = 0, start = -1;
    for (let i = m.index!; i >= 0; i--) {
      if (src[i] === "}") depth++;
      else if (src[i] === "{") { if (depth === 0) { start = i; break; } depth--; }
    }
    if (start < 0) continue;
    let end = start; depth = 0;
    for (let i = start; i < src.length; i++) {
      if (src[i] === "{") depth++;
      else if (src[i] === "}") { depth--; if (depth === 0) { end = i; break; } }
    }
    const text = src.slice(start, end + 1);
    // A request, not a type, a catalogue entry or a log line: it carries a prompt.
    if (!/\bprompt\b/.test(text) || /\bprompt\s*[?]?:\s*string\b/.test(text)) continue;
    found.push({ line: src.slice(0, start).split("\n").length, text });
  }
  return found;
}

// Calls that name no member, and why that is right.
const HOUSEHOLD: Record<string, string> = {
  "src/services/domainMapping.ts": "the member's answer is checked before the pass starts (mapMember), and the pass is charged to the household",
};

test("every request through the ancillary door names the member whose text it carries", () => {
  const unnamed: string[] = [];
  let seen = 0;
  for (const file of [...sources("src"), ...sources("data-api")]) {
    for (const r of requests(file)) {
      seen++;
      if (/\bmemberId\b/.test(r.text)) continue;
      if (file in HOUSEHOLD) continue;
      unnamed.push(`${file}:${r.line}`);
    }
  }
  expect(seen).toBeGreaterThan(15);
  expect(unnamed).toEqual([]);
});

// And the six that did not, until 26 November 2026, now stop at the door for
// a member who said no — before any request leaves.
const db = (await import("../src/db")).default;
const { setConsent } = await import("../src/services/aiConsent");
const MEMBER = "ancillary-names-member";
db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, 'ancnames', 'Member', 'standard')`, [MEMBER]);
const realFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = realFetch;
  db.run(`DELETE FROM users WHERE id = ?`, [MEMBER]);
});

test("a member who said no: their article, their conversation are not sent", async () => {
  setConsent(MEMBER, "declined", []);
  const sent: string[] = [];
  globalThis.fetch = (async (input: any) => { sent.push(String(input?.url ?? input)); return new Response("{}", { status: 500 }); }) as any;
  const { summarizeArticleText } = await import("../data-api/services/articleSummary");
  const { cleanArticleText } = await import("../data-api/services/articleCleanup");
  const { summarizeEntryConversation } = await import("../data-api/services/entryConversations");
  const long = Array.from({ length: 30 }, (_, i) => `Paragraph ${i} of a private text.`).join("\n\n");
  await expect(summarizeArticleText({ title: "t", text: long, memberId: MEMBER })).rejects.toThrow(/not agreed/);
  await expect(cleanArticleText({ title: "t", text: long, memberId: MEMBER })).rejects.toThrow(/not agreed/);
  await expect(summarizeEntryConversation({ entryTitle: "e", conversationTitle: "c", memberName: "m", transcript: long, memberId: MEMBER })).rejects.toThrow(/not agreed/);
  expect(sent).toEqual([]);
});
