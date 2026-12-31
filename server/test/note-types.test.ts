/** What a text is, said by its `type` or by its folder; and a project that takes every text of a type. */
import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import type { Project } from "../src/services/projects";

const { default: db } = await import("../src/db");
const P = await import("../src/services/projects");
const { gardensRoot } = await import("../src/services/gardensRoot");
const N = await import("../src/services/composer/notes");
const G = await import("../src/services/gardens");
const { TYPE_BUDGET } = await import("../src/services/composer/weights");
const { setNoteEditor, setNoteKeeper, setNoteRemover } = await import("../src/services/noteKeeper");
const { restoreNote, trashedNotes } = await import("../src/services/noteTrash");
const gardens = (await import("../src/routes/gardens")).default;
const composer = (await import("../src/routes/composer")).default;

const ANNA = "nty-anna", BEN = "nty-ben";
const garden = path.join(gardensRoot(), ANNA);
const at = (rel: string) => path.join(garden, rel);
const write = (rel: string, title: string, body = "Text.", front = "") => {
  fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
  fs.writeFileSync(at(rel), `---\ntitle: ${title}\n${front}---\n\n${body}\n`);
  N.invalidateNotes();
};
const call = (as: string, method: string, url: string, body?: unknown, routes = gardens) =>
  new Hono<any>().use("*", async (c, next) => { c.set("userId", as); await next(); }).route("/", routes)
    .request(url, { method, headers: { "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const project = (item: object = {}) => P.createProject(ANNA, { name: "Writing", context: [{ type: "notetype", id: "blog", ...item }] }) as Project;
const seen = (p: Project) => P.getProject(p.id, ANNA)!;
const text = (p: Project) => P.resolveProjectContext(ANNA, seen(p)).items.map((i) => i.text).join("\n");

let edits: any[] = [];
beforeEach(() => {
  for (const id of [ANNA, BEN]) db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, id]);
  db.run(`DELETE FROM projects WHERE member_id = ?`, [ANNA]);
  db.run(`DELETE FROM note_shares WHERE owner_id = ?`, [ANNA]);
  db.run(`DELETE FROM note_trash WHERE member_id = ?`, [ANNA]);
  fs.rmSync(garden, { recursive: true, force: true });
  edits = [];
  setNoteKeeper(async (_m, n) => {
    write(`${N.folderForType(n.type)}/${n.locale}/${n.id}.md`, n.title, n.body, N.folderForType(n.type) === "notes" && n.type ? `type: ${n.type}\n` : "");
    return { ok: true };
  });
  setNoteEditor(async (_m, n) => { edits.push(n); return { ok: true }; });
  setNoteRemover(async (_m, n) => { const p = N.textPlace(n.id, n.locale); fs.unlinkSync(at(`${p.folder}/${p.locale}/${p.name}.md`)); return { ok: true }; });
  write("notes/fr/trip.md", "Trip note");
  write("notes/fr/soup.md", "Soup", "Leeks.", "type: Recette\n");
  write("blog/fr/trip.md", "Trip post", "The post.");
  write("blog/en/trip.md", "Trip post, in English", "The English post.");
  write("mail/fr/bill.md", "A bill", "Secret.", "type: blog\n");
});
afterAll(() => {
  setNoteKeeper(null); setNoteEditor(null); setNoteRemover(null);
  fs.rmSync(garden, { recursive: true, force: true });
  for (const id of [ANNA, BEN]) db.run(`DELETE FROM users WHERE id = ?`, [id]);
  N.invalidateNotes();
});

test("a type is the text's own, or its folder's; a post, its translation and a note may share a name", () => {
  const type = (id: string) => N.getNote(ANNA, id)?.type;
  expect([type("trip"), type("soup"), type("blog.fr.trip"), type("blog.en.trip")]).toEqual([undefined, "Recette", "blog", "blog"]);
  expect(N.readNoteBody(ANNA, "trip")!.body).toBe("Text.");
  expect(N.readNoteBody(ANNA, "blog.en.trip")!.body).toBe("The English post.");
  write("blog/fr/how.md", "How", "x", "type: tutorial\n");
  expect(type("blog.fr.how")).toBe("tutorial");
  // Front matter closed by a line with a space after it is still front matter.
  fs.writeFileSync(at("blog/fr/spaced.md"), "---\ntitle: Spaced\n--- \n\nBody\n");
  N.invalidateNotes();
  expect(N.readNoteBody(ANNA, "blog.fr.spaced")).toEqual({ title: "Spaced", body: "Body" });
  expect(N.noteTypes(ANNA)[0]).toEqual({ type: "blog", count: 3 });
});

test("the mail stays out, whatever its files say", () => {
  expect(N.notesOfType(ANNA, "blog").map((n) => n.title)).not.toContain("A bill");
  expect(text(project())).not.toContain("Secret");
  for (const id of ["mail.fr.bill", "bill", "pages.fr.home"]) expect(N.getNote(ANNA, id)).toBeNull();
});

test("a post never takes over the readers of a note that is gone, and is not shared", async () => {
  G.addShare(ANNA, "trip", BEN);
  fs.unlinkSync(at("notes/fr/trip.md"));
  N.invalidateNotes();
  expect(G.isNoteSharedWith(ANNA, "blog.fr.trip", BEN)).toBe(false);
  expect((await call(BEN, "GET", `/note/${ANNA}/blog.fr.trip`)).status).toBe(404);
  expect((await call(ANNA, "POST", `/note/${ANNA}/blog.fr.trip/share`, { member_id: BEN })).status).toBe(400);
  expect((await call(ANNA, "POST", "/notes", { title: "Draft", text: "x", type: "blog", with: [BEN] })).status).toBe(400);
  expect((await call(ANNA, "GET", `/note/${ANNA}/blog.fr...`)).status).toBe(400);
});

test("listed with its type and its page; opened and written like a note", async () => {
  const mine = (await (await call(ANNA, "GET", "/")).json() as any).gardens[0].notes;
  expect(mine.find((n: any) => n.slug === "blog.fr.trip")).toMatchObject({ kind: "note", type: "blog", web_path: `/g/${ANNA}/fr/blog/trip` });
  expect(mine.find((n: any) => n.slug === "trip").type).toBeUndefined();
  const made = (await (await call(ANNA, "POST", "/notes", { title: "First draft", text: "Hello", type: "Blog" })).json() as any).note;
  expect(made.id).toMatch(/^blog\.(en|fr)\.first-draft$/);
  expect(((await (await call(ANNA, "GET", `/note/${ANNA}/${made.id}`)).json()) as any).note).toMatchObject({ text: "Hello", type: "blog" });
});

test("saying what a note is: its owner only, one line, and nothing its folder says already", async () => {
  const say = (id: string, type: unknown, as = ANNA) => call(as, "PUT", `/note/${ANNA}/${id}/type`, { type });
  expect((await say("trip", " idée\n d'article ")).status).toBe(200);
  await say("trip", null);
  await say("blog.fr.trip", "BLOG");
  expect(edits.map((e) => [e.id, e.locale, e.type])).toEqual([["trip", "fr", "idée d'article"], ["trip", "fr", null], ["blog.fr.trip", "fr", null]]);
  expect(edits.every((e) => !("body" in e))).toBe(true);
  for (const bad of ["", "x".repeat(61), 3, undefined, "[a, b]"]) expect((await say("trip", bad)).status).toBe(400);
  G.addShare(ANNA, "trip", BEN, true);
  expect((await say("trip", "recipe", BEN)).status).toBe(403);
});

test("a project takes every text of a type, those to come included, less what was taken out", () => {
  const p = project();
  expect([...seen(p).notes!].sort()).toEqual(["blog.en.trip", "blog.fr.trip"]);
  write("notes/fr/idea.md", "A new one", "Fresh.", "type: Blog\n");
  expect(seen(p).notes).toContain("idea");
  expect(text(p)).toContain("Fresh.");
  expect(P.projectNotesSection(ANNA, seen(p))).toContain(`id "blog.fr.trip", locale "fr"`);
  P.takeOutNote(p.id, ANNA, "idea");
  expect(seen(p).notes).not.toContain("idea");
  expect(P.fileNote(p.id, ANNA, "idea")!.notes).toContain("idea");
});

test("too much of it is named and not loaded; nothing behind a password or archived is", () => {
  write("blog/fr/long.md", "Long one", "word ".repeat(TYPE_BUDGET));
  write("blog/fr/closed.md", "Closed", "Hidden.", "flags: [encrypted]\n");
  write("blog/fr/old.md", "Old", "Past.", "flags: [archived]\n");
  const p = seen(project()), s = p.context[0]!.snapshot;
  expect(s.held!.map((n) => n.id)).toEqual(["blog.fr.long"]);
  expect(s.weight).toBeLessThanOrEqual(TYPE_BUDGET);
  expect(P.projectNotesSection(ANNA, p)).toContain(`"blog.fr.long"`);
  expect(p.notes!.some((n) => /closed|old/.test(n))).toBe(false);
});

test("the picker offers types only to a client that knows of them", async () => {
  const kinds = async (q: string) => ((await (await call(ANNA, "GET", `/search?q=${q}`, undefined, composer)).json()) as any).results.map((r: any) => r.type);
  expect(await kinds("blog")).not.toContain("notetype");
  expect(await kinds("blog&types=1")).toContain("notetype");
});

test("deleted and brought back where it was, beside one that took its name", async () => {
  expect((await call(ANNA, "DELETE", `/note/${ANNA}/blog.fr.trip`)).status).toBe(200);
  expect(fs.existsSync(at("notes/fr/trip.md"))).toBe(true);
  write("blog/fr/trip.md", "Another");
  expect(restoreNote(ANNA, trashedNotes(ANNA)[0]!.id)!.slug).toBe("blog.fr.trip-2");
  expect(fs.readFileSync(at("blog/fr/trip-2.md"), "utf8")).toContain("The post.");
});
