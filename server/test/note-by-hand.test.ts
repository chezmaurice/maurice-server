/** A note written by hand in the app, read there, and changed there by its owner and by those they let write in it. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";

process.env.MAURICE_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), "maurice-note-hand-"));
const GARDENS = fs.mkdtempSync(path.join(os.tmpdir(), "maurice-note-hand-gardens-"));
const before = process.env.MAURICE_GARDENS_DIR;
process.env.MAURICE_GARDENS_DIR = GARDENS;

const db = (await import("../src/db")).default;
const { sharesFor, addShare } = await import("../src/services/gardens");
const { invalidateNotes } = await import("../src/services/composer/notes");
const { setNoteEditor, setNoteKeeper, setNoteRemover } = await import("../src/services/noteKeeper");
const routes = (await import("../src/routes/gardens")).default;

const ADA = "nbh-ada", BEN = "nbh-ben", CLEO = "nbh-cleo", GUEST = "nbh-guest";
let written = 0;
let down = false;
const app = (as: string) => new Hono<any>().use("*", async (c, next) => { c.set("userId", as); await next(); }).route("/", routes);
const post = (as: string, body: unknown) => app(as).request("/notes", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

beforeAll(() => {
  for (const [id, role] of [[ADA, "standard"], [BEN, "standard"], [CLEO, "standard"], [GUEST, "guest"]] as const) db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, ?, ?)`, [id, id, id, role]);
});
beforeEach(() => {
  written = 0;
  // What the garden tool does, without its gateway.
  setNoteKeeper(async (member, n) => {
    const file = path.join(GARDENS, member, "notes", n.locale, `${n.id}.md`);
    if (fs.existsSync(file)) return { ok: false, exists: true };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `---\ntitle: ${n.title}\n---\n\n${n.body}\n`);
    written++;
    return { ok: true };
  });
  setNoteRemover(async (member, n) => {
    if (down) return { ok: false, error: "gateway down" };
    fs.unlinkSync(path.join(GARDENS, member, "notes", n.locale, `${n.id}.md`));
    return { ok: true };
  });
  setNoteEditor(async (member, n) => {
    const file = path.join(GARDENS, member, "notes", n.locale, `${n.id}.md`);
    const [, front] = fs.readFileSync(file, "utf8").match(/^(---\n[\s\S]*?\n---\n)/)!;
    await Bun.sleep(5);
    fs.writeFileSync(file, `${n.title ? front!.replace(/^title: .*$/m, `title: ${n.title}`) : front}\n${n.body}\n`);
    return { ok: true };
  });
});
afterAll(() => {
  setNoteKeeper(null); setNoteEditor(null); setNoteRemover(null);
  for (const id of [ADA, BEN, CLEO, GUEST]) { db.run(`DELETE FROM note_shares WHERE owner_id = ?`, [id]); db.run(`DELETE FROM users WHERE id = ?`, [id]); }
  if (before === undefined) delete process.env.MAURICE_GARDENS_DIR; else process.env.MAURICE_GARDENS_DIR = before;
  invalidateNotes();
});

describe("a note written by hand", () => {
  test("in a project: filed there; in one that is not theirs, nothing is written", async () => {
    const { createProject, getProject } = await import("../src/services/projects");
    const p = createProject(ADA, { name: "Accounts" }) as { id: string };
    const res = await post(ADA, { title: "Missing invoices", text: "Two", project: p.id });
    expect(res.status).toBe(201);
    expect(getProject(p.id, ADA)!.notes).toEqual([(await res.json()).note.id]);
    written = 0;
    expect((await post(BEN, { title: "Mine", text: "x", project: p.id })).status).toBe(400);
    expect(written).toBe(0);
    db.run(`DELETE FROM projects WHERE id = ?`, [p.id]);
  });

  test("with nobody: it is among one's own notes at once", async () => {
    const r = await post(ADA, { title: "Été à la mer", text: "Prendre le train." });
    expect(r.status).toBe(201);
    const { note } = await r.json() as any;
    expect(note.id).toBe("ete-a-la-mer");
    expect(sharesFor(ADA, note.id)).toEqual([]);
    const list = await (await app(ADA).request("/")).json() as any;
    expect(list.can_write).toBe(true);
    expect(list.gardens[0].notes.map((n: any) => n.slug)).toContain("ete-a-la-mer");
  });

  test("in a shared set: the other sees it, in the same set", async () => {
    const { note } = await (await post(ADA, { title: "Films", text: "", with: [BEN, ADA] })).json() as any;
    expect(sharesFor(ADA, note.id)).toEqual([BEN]);
    const list = await (await app(BEN).request("/")).json() as any;
    expect(list.gardens.find((g: any) => !g.mine).notes.map((n: any) => n.slug)).toContain(note.id);
  });

  test("no title: the first line is one; a taken name gets the next", async () => {
    const a = await (await post(ADA, { text: "# Pain\nFarine, eau." })).json() as any;
    const b = await (await post(ADA, { title: "Pain", text: "Autre." })).json() as any;
    expect([a.note.title, a.note.id, b.note.id]).toEqual(["Pain", "pain", "pain-2"]);
  });

  test("an audience left behind by an older note of that name is not taken over", async () => {
    addShare(ADA, "secret", BEN);
    const { note } = await (await post(ADA, { title: "Secret", text: "x" })).json() as any;
    expect(note.id).toBe("secret");
    expect(sharesFor(ADA, "secret")).toEqual([]);
  });

  test("refused before anything is written: empty, unknown person, guest", async () => {
    expect((await post(ADA, { title: " ", text: "" })).status).toBe(400);
    expect((await post(ADA, { title: "A", text: "a", with: [BEN, "nobody"] })).status).toBe(400);
    expect((await post(ADA, { title: "A", text: "a", with: [GUEST] })).status).toBe(400);
    expect((await post(GUEST, { title: "A", text: "a" })).status).toBe(403);
    expect(written).toBe(0);
  });

  test("the garden tool is down: said, and nothing shared", async () => {
    setNoteKeeper(async () => ({ ok: false, error: "gateway down" }));
    expect((await post(ADA, { title: "Perdue", text: "x", with: [BEN] })).status).toBe(502);
    expect(sharesFor(ADA, "perdue")).toEqual([]);
  });
});

describe("a note opened and changed in the app", () => {
  const at = (slug: string) => `/note/${ADA}/${slug}`;
  const get = async (as: string, slug: string) => { const r = await app(as).request(at(slug)); return { status: r.status, body: await r.json() as any }; };
  const put = async (as: string, slug: string, body: unknown) => {
    const r = await app(as).request(at(slug), { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() as any };
  };
  const share = (as: string, slug: string, body: unknown) => app(as).request(`${at(slug)}/share`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const make = async (title: string, more = {}) => (await (await post(ADA, { title, text: "Un.\n\n- deux", ...more })).json() as any).note.id as string;

  test("its owner reads the text without its front matter, and changes it", async () => {
    const id = await make("Lire");
    const seen = await get(ADA, id);
    expect(seen.body).toMatchObject({ is_owner: true, can_write: true, note: { title: "Lire", text: "Un.\n\n- deux" } });
    const done = await put(ADA, id, { title: "Relire", text: "Trois.\n", base: seen.body.note.version });
    expect(done.status).toBe(200);
    expect((await get(ADA, id)).body.note).toMatchObject({ title: "Relire", text: "Trois.", version: done.body.note.version });
  });

  test("shared: read only, until the owner says otherwise, and again after", async () => {
    const id = await make("Partage", { with: [BEN] });
    const seen = await get(BEN, id);
    expect(seen.body).toMatchObject({ is_owner: false, can_write: false });
    const change = { title: "Partage", text: "Ben.", base: seen.body.note.version };
    expect((await put(BEN, id, change)).status).toBe(403);
    expect((await share(ADA, id, { member_id: BEN, can_write: true })).status).toBe(200);
    // An older app shares without saying: what was given stays.
    await share(ADA, id, { member_id: BEN });
    expect((await put(BEN, id, change)).status).toBe(200);
    expect((await get(ADA, id)).body.note.text).toBe("Ben.");
    await share(ADA, id, { member_id: BEN, can_write: false });
    expect((await put(BEN, id, { ...change, base: (await get(BEN, id)).body.note.version })).status).toBe(403);
  });

  test("writing is not sharing, and gives nothing over the owner's other notes", async () => {
    const id = await make("Ecrire", { with: [BEN], can_write: true }), other = await make("Autre");
    expect((await get(BEN, id)).body.can_write).toBe(true);
    expect((await share(BEN, id, { member_id: CLEO })).status).toBe(403);
    expect((await share(BEN, id, { member_id: BEN, can_write: true })).status).toBe(403);
    for (const who of [BEN, CLEO, GUEST]) {
      expect((await get(who, other)).status).toBe(404);
      expect((await put(who, other, { title: "x", text: "x", base: "x" })).status).toBe(404);
    }
  });

  test("taken out: neither read nor written, and coming back starts with reading", async () => {
    const id = await make("Sortie", { with: [BEN], can_write: true });
    await app(ADA).request(`${at(id)}/unshare`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ member_id: BEN }) });
    expect((await get(BEN, id)).status).toBe(404);
    await share(ADA, id, { member_id: BEN });
    expect((await get(BEN, id)).body.can_write).toBe(false);
  });

  test("two changes from the same state: one is kept, the other is handed what the note has become", async () => {
    const id = await make("Course"), base = (await get(ADA, id)).body.note.version;
    const both = await Promise.all(["A", "B"].map((text) => put(ADA, id, { title: "Course", text, base })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const lost = both.find((r) => r.status === 409)!.body, now = (await get(ADA, id)).body.note;
    expect(lost.error).toBe("stale");
    expect(lost.note).toEqual(now);
  });

  test("a note behind a password is opened by the web page, which asks for it", async () => {
    const id = await make("Coffre", { with: [BEN], can_write: true });
    const file = path.join(GARDENS, ADA, "notes", (await get(ADA, id)).body.note.locale, `${id}.md`);
    fs.writeFileSync(file, "---\ntitle: Coffre\nflags: [encrypted]\n---\n\nSecret.\n");
    invalidateNotes(ADA);
    for (const who of [ADA, BEN]) {
      const seen = await get(who, id);
      expect(seen.status).toBe(403);
      expect(JSON.stringify(seen.body)).not.toContain("Secret");
      expect((await put(who, id, { title: "x", text: "x", base: "x" })).status).toBe(403);
    }
  });
});

describe("a note deleted in the app", () => {
  const del = (as: string, slug: string) => app(as).request(`/note/${ADA}/${slug}`, { method: "DELETE" });
  const make = async (title: string, more = {}) => (await (await post(ADA, { title, text: "Un.", ...more })).json() as any).note as { id: string; locale: string };
  const file = (n: { id: string; locale: string }) => path.join(GARDENS, ADA, "notes", n.locale, `${n.id}.md`);

  test("by its owner alone, even when others may write in it", async () => {
    const n = await make("Jeter", { with: [BEN], can_write: true });
    expect((await del(BEN, n.id)).status).toBe(403);
    for (const who of [CLEO, GUEST]) expect((await del(who, n.id)).status).toBe(404);
    expect(fs.existsSync(file(n))).toBe(true);
    expect((await del(ADA, n.id)).status).toBe(200);
    expect(fs.existsSync(file(n))).toBe(false);
    expect((await del(ADA, n.id)).status).toBe(404);
  });

  test("its audience goes with it: the same name later starts with nobody", async () => {
    const n = await make("Revenante", { with: [BEN], can_write: true });
    await del(ADA, n.id);
    expect((await make("Revenante")).id).toBe(n.id);
    expect((await app(BEN).request(`/note/${ADA}/${n.id}`)).status).toBe(404);
  });

  test("the index line that led to it goes, a mention in a sentence stays", async () => {
    const n = await make("Cible"), hub = await make("Table", { text: `[[${n.id}|Cible]]\n\nVoir [[${n.id}]] aussi.` });
    await del(ADA, n.id);
    const left = fs.readFileSync(file(hub), "utf8");
    expect(left).toContain(`Voir [[${n.id}]] aussi.`);
    expect(left).not.toContain("|Cible]]");
  });

  test("a deletion that fails keeps the note and who reads it", async () => {
    const n = await make("Tenace", { with: [BEN] });
    down = true;
    try { expect((await del(ADA, n.id)).status).toBe(502); } finally { down = false; }
    expect(fs.existsSync(file(n))).toBe(true);
    expect((await app(BEN).request(`/note/${ADA}/${n.id}`)).status).toBe(200);
  });
});

describe("the trash", () => {
  const call = (as: string, method: string, url: string) => app(as).request(url, { method });
  const make = async (title: string, more = {}) => (await (await post(ADA, { title, text: "Un.", ...more })).json() as any).note as { id: string; locale: string };
  const file = (n: { id: string; locale: string }) => path.join(GARDENS, ADA, "notes", n.locale, `${n.id}.md`);
  const del = (n: { id: string }) => call(ADA, "DELETE", `/note/${ADA}/${n.id}`);
  const list = async (as = ADA) => (await (await call(as, "GET", "/trash")).json() as any).notes as any[];
  const count = async () => (await (await call(ADA, "GET", "/")).json() as any).trash;

  test("a deleted note waits there, and comes back whole, for those who were reading it", async () => {
    await call(ADA, "DELETE", "/trash");
    const n = await make("Revenir", { with: [BEN], can_write: true });
    const before = fs.readFileSync(file(n), "utf8");
    const frag = path.join(path.dirname(file(n)), n.id, "_fragments", "001.frag"), pic = path.join(GARDENS, ADA, "images", "notes", `${n.id}.png`);
    for (const [f, data] of [[frag, Buffer.from("bout")], [pic, Buffer.from([0, 255, 137, 10])]] as const) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); }
    await del(n);
    fs.rmSync(path.join(path.dirname(file(n)), n.id), { recursive: true }); fs.rmSync(pic);
    expect(await list()).toMatchObject([{ title: "Revenir", days_left: 30, shared: true }]);
    expect(await count()).toBe(1);
    expect((await call(BEN, "GET", `/note/${ADA}/${n.id}`)).status).toBe(404);
    const back = await call(ADA, "POST", `/trash/${(await list())[0].id}/restore`);
    expect((await back.json() as any).note.slug).toBe(n.id);
    expect(fs.readFileSync(file(n), "utf8")).toBe(before);
    expect(fs.readFileSync(frag, "utf8")).toBe("bout");
    expect([...fs.readFileSync(pic)]).toEqual([0, 255, 137, 10]);
    expect((await (await call(BEN, "GET", `/note/${ADA}/${n.id}`)).json() as any).can_write).toBe(true);
    expect(await count()).toBe(0);
  });

  test("its name taken since: it comes back beside, and the new note's readers do not change", async () => {
    const old = await make("Doublon", { with: [BEN] });
    await del(old);
    const fresh = await make("Doublon");
    expect(fresh.id).toBe(old.id);
    const { note } = await (await call(ADA, "POST", `/trash/${(await list())[0].id}/restore`)).json() as any;
    expect(note.slug).toBe(`${old.id}-2`);
    expect((await call(BEN, "GET", `/note/${ADA}/${fresh.id}`)).status).toBe(404);
    expect((await call(BEN, "GET", `/note/${ADA}/${note.slug}`)).status).toBe(200);
  });

  test("it is its owner's alone", async () => {
    const n = await make("Secret", { with: [BEN], can_write: true });
    await del(n);
    const id = (await list())[0].id;
    expect(await list(BEN)).toEqual([]);
    expect((await call(BEN, "POST", `/trash/${id}/restore`)).status).toBe(404);
    expect((await call(BEN, "DELETE", `/trash/${id}`)).status).toBe(404);
    await call(BEN, "DELETE", "/trash");
    expect((await call(GUEST, "GET", "/trash")).status).toBe(403);
    expect((await list()).some((t) => t.id === id)).toBe(true);
    expect((await call(ADA, "DELETE", `/trash/${id}`)).status).toBe(200);
    expect((await list()).some((t) => t.id === id)).toBe(false);
  });

  test("a deletion that fails leaves nothing in it", async () => {
    const n = await make("Reste"), had = (await list()).length;
    down = true;
    try { await del(n); } finally { down = false; }
    expect((await list()).length).toBe(had);
  });

  test("thirty days, then gone", async () => {
    await del(await make("Vieille"));
    const id = (await list())[0].id;
    db.run(`UPDATE note_trash SET deleted_at = datetime('now', '-29 days') WHERE id = ?`, [id]);
    expect((await list()).find((t) => t.id === id).days_left).toBe(1);
    db.run(`UPDATE note_trash SET deleted_at = datetime('now', '-30 days') WHERE id = ?`, [id]);
    expect((await list()).some((t) => t.id === id)).toBe(false);
    expect(db.query(`SELECT 1 FROM note_trash WHERE id = ?`).get(id)).toBeNull();
  });
});
