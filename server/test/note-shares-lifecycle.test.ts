/**
 * INV-PARTAGE-04: access ends when the thing shared ends. A share is of a
 * note, not of a name: when the note goes — by the app, by the notes tool, by
 * a git push — its audience goes, and a note that later takes the same name
 * starts with nobody. And the owner can take someone out of the audience;
 * nobody else can.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";

process.env.MAURICE_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), "maurice-note-shares-"));
const GARDENS = fs.mkdtempSync(path.join(os.tmpdir(), "maurice-note-shares-gardens-"));
const before = process.env.MAURICE_GARDENS_DIR;
process.env.MAURICE_GARDENS_DIR = GARDENS;

const db = (await import("../src/db")).default;
const gardens = await import("../src/services/gardens");
const { invalidateNotes } = await import("../src/services/composer/notes");
const routes = (await import("../src/routes/gardens")).default;

const ADA = "nsl-ada", BEN = "nsl-ben", CLEO = "nsl-cleo";
beforeAll(() => {
  for (const id of [ADA, BEN, CLEO]) db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, id]);
});
afterAll(() => {
  for (const id of [ADA, BEN, CLEO]) db.run(`DELETE FROM users WHERE id = ?`, [id]);
  if (before === undefined) delete process.env.MAURICE_GARDENS_DIR; else process.env.MAURICE_GARDENS_DIR = before;
  invalidateNotes();
});

const file = (owner: string, slug: string) => path.join(GARDENS, owner, "notes", "en", `${slug}.md`);
function write(owner: string, slug: string, title = slug) {
  fs.mkdirSync(path.dirname(file(owner, slug)), { recursive: true });
  fs.writeFileSync(file(owner, slug), `---\ntitle: ${title}\ndate: '2026-01-01'\n---\n\nText.\n`);
  invalidateNotes(owner);
}
/** As a git push or the notes tool would: the file goes, the server is not told. */
function removeOutside(owner: string, slug: string) {
  fs.rmSync(file(owner, slug));
  invalidateNotes(owner);
}
const rows = (owner: string) => (db.query(`SELECT slug, member_id FROM note_shares WHERE owner_id = ? ORDER BY slug, member_id`).all(owner) as any[]).map((r) => `${r.slug}:${r.member_id}`);

describe("INV-PARTAGE-04: a share ends with its note", () => {
  test("a note deleted outside the server takes its audience with it; the same name later starts with nobody", () => {
    write(ADA, "keep"); write(ADA, "trip");
    gardens.addShare(ADA, "trip", BEN);
    expect(gardens.isNoteSharedWith(ADA, "trip", BEN)).toBe(true);

    removeOutside(ADA, "trip");
    expect(gardens.isNoteSharedWith(ADA, "trip", BEN)).toBe(false);
    expect(rows(ADA)).toEqual([]);

    write(ADA, "trip", "Another trip altogether");
    expect(gardens.isNoteSharedWith(ADA, "trip", BEN)).toBe(false);
  });

  test("listing the gardens forgets the audiences of notes that are gone, before the name is taken again", () => {
    write(ADA, "plans");
    gardens.addShare(ADA, "plans", BEN);
    gardens.addShare(ADA, "keep", BEN);
    removeOutside(ADA, "plans");
    gardens.gardensFor(ADA);
    expect(rows(ADA)).toEqual([`keep:${BEN}`]);
    write(ADA, "plans");
    expect(gardens.isNoteSharedWith(ADA, "plans", BEN)).toBe(false);
    expect(gardens.isNoteSharedWith(ADA, "keep", BEN)).toBe(true);
  });

  test("a garden that cannot be read just now forgets nothing", () => {
    const real = path.join(GARDENS, ADA), away = path.join(GARDENS, `${ADA}.away`);
    fs.renameSync(real, away); invalidateNotes(ADA);
    expect(gardens.isNoteSharedWith(ADA, "keep", BEN)).toBe(false);   // closed while unreadable
    gardens.gardensFor(BEN);
    expect(rows(ADA)).toEqual([`keep:${BEN}`]);                          // and nothing forgotten
    fs.renameSync(away, real); invalidateNotes(ADA);
    expect(gardens.isNoteSharedWith(ADA, "keep", BEN)).toBe(true);
  });
});

describe("INV-PARTAGE-04: who takes whom out of a note's audience", () => {
  const app = new Hono<{ Variables: { userId: string } }>();
  app.use("/*", async (c, next) => { c.set("userId", c.req.header("x-test-user") ?? ""); await next(); });
  app.route("/", routes);
  const post = (who: string, url: string, body: unknown = {}) =>
    app.request(url, { method: "POST", headers: { "x-test-user": who, "content-type": "application/json" }, body: JSON.stringify(body) });

  test("the owner removes someone; a member who was brought in cannot remove another", async () => {
    gardens.addShare(ADA, "keep", CLEO);
    const byBen = await post(BEN, `/note/${ADA}/keep/unshare`, { member_id: CLEO });
    expect(byBen.status).toBe(403);
    expect(gardens.isNoteSharedWith(ADA, "keep", CLEO)).toBe(true);

    const byAda = await post(ADA, `/note/${ADA}/keep/unshare`, { member_id: CLEO });
    expect(byAda.status).toBe(200);
    expect(gardens.isNoteSharedWith(ADA, "keep", CLEO)).toBe(false);
    expect(gardens.isNoteSharedWith(ADA, "keep", BEN)).toBe(true);

    expect((await post(ADA, `/note/${ADA}/keep/unshare`, { member_id: CLEO })).status).toBe(404);
    expect((await post(ADA, `/note/${ADA}/keep/unshare`, {})).status).toBe(400);
  });

  test("only the owner widens a note's audience", async () => {
    // Ben has the note; he cannot hand it on to Cleo.
    const byBen = await post(BEN, `/note/${ADA}/keep/share`, { member_id: CLEO });
    expect(byBen.status).toBe(403);
    expect(((await byBen.json()) as { code?: string }).code).toBe("not_owner");
    expect(gardens.isNoteSharedWith(ADA, "keep", CLEO)).toBe(false);
    // Someone the note was never shared with learns nothing more than that.
    expect((await post(CLEO, `/note/${ADA}/keep/share`, { member_id: CLEO })).status).toBe(403);
    // The owner does.
    expect((await post(ADA, `/note/${ADA}/keep/share`, { member_id: CLEO })).status).toBe(200);
    expect(gardens.isNoteSharedWith(ADA, "keep", CLEO)).toBe(true);
  });
});
