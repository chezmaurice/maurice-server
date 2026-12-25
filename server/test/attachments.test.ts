/**
 * What is attached to a conversation is kept apart, in a folder that bears the
 * conversation's name, and goes to the trash once nothing uses it. What a
 * member filed, or took out of there, is never thrown away.
 */
import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.MAURICE_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), "maurice-attachments-"));

const db = (await import("../src/db")).default;
const files = await import("../src/services/files");
const att = await import("../src/services/attachments");
const { rootOf } = await import("../src/services/libraryDisk");
const { runFileTool } = await import("../src/services/fileTools");

let ME = "", n = 0;
const made: string[] = [];
beforeEach(() => {
  ME = `att-${process.pid}-${++n}`; made.push(ME);
  db.run(`INSERT INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [ME, ME, ME]);
  db.run(`INSERT INTO user_preferences (user_id, locale) VALUES (?, 'fr')`, [ME]);
});
afterAll(() => { for (const id of made) { fs.rmSync(rootOf(id), { recursive: true, force: true }); db.run(`DELETE FROM users WHERE id = ?`, [id]); } });

const convo = (title: string | null, ago = 0) => {
  const id = crypto.randomUUID();
  db.run(`INSERT INTO conversations (id, user_id, title, created_at) VALUES (?, ?, ?, datetime('now', ?))`, [id, ME, title, `-${ago} days`]);
  return id;
};
const upload = (name: string) => {
  const f = files.saveFile(ME, att.attachmentFolder(ME), name, Buffer.from(name))!;
  att.noteAttachment(ME, f.id);
  return f.id;
};
const attach = (cid: string, ...ids: string[]) => {
  const items = ids.map((id) => ({ type: "file", id }));
  att.bindAttachments(ME, cid, items);
  db.run(`INSERT OR REPLACE INTO composer_specs (conversation_id, account_id, spec_json) VALUES (?, ?, ?)`, [cid, ME, JSON.stringify({ items })]);
};
const onDisk = () => (fs.readdirSync(rootOf(ME), { recursive: true }) as string[]).filter((p) => !p.startsWith(".maurice")).sort();
const age = (days: number) => db.run(`UPDATE attachments SET at = datetime('now', ?) WHERE member_id = ?`, [`-${days} days`, ME]);
const live = () => files.listLibrary(ME).files.map((f) => f.name).sort();

test("an attachment goes to its conversation's folder, which follows the title", () => {
  const c = convo("Voyage à Rome"), other = convo("Voyage à Rome");
  attach(c, upload("billets.pdf"));
  attach(other, upload("hotel.pdf"));
  expect(onDisk()).toEqual(["Pièces jointes", "Pièces jointes/Voyage à Rome", "Pièces jointes/Voyage à Rome (2)", "Pièces jointes/Voyage à Rome (2)/hotel.pdf", "Pièces jointes/Voyage à Rome/billets.pdf"]);
  db.run(`UPDATE conversations SET title = 'Rome/en mai' WHERE id = ?`, [c]);
  att.followTitles();
  expect(onDisk()).toContain("Pièces jointes/Rome-en mai/billets.pdf");
  // Nothing more to do the next time.
  expect(att.followTitles()).toBe(0);
});

test("a folder the member named keeps that name", () => {
  const c = convo("Impôts");
  attach(c, upload("avis.pdf"));
  const folder = files.listLibrary(ME).folders.find((f) => f.name === "Impôts")!;
  files.updateFolder(ME, folder.id, { name: "Fisc" });
  db.run(`UPDATE conversations SET title = 'Impôts 2026' WHERE id = ?`, [c]);
  att.followTitles();
  expect(onDisk()).toContain("Pièces jointes/Fisc/avis.pdf");
  attach(c, upload("suite.pdf"));
  expect(onDisk()).toContain("Pièces jointes/Fisc/suite.pdf");
});

test("what a member filed themselves is not moved, nor thrown away, when attached", () => {
  const c = convo("Bail", 90);
  const f = files.saveFile(ME, null, "bail.pdf", Buffer.from("x"))!;
  attach(c, f.id);
  att.sweepAttachments();
  expect(onDisk()).toEqual(["bail.pdf"]);
});

test("a second conversation shares the file and keeps it alive", () => {
  const old = convo("Ancienne", 60), now = convo("Récente");
  const id = upload("plan.pdf");
  attach(old, id); attach(now, id);
  age(60);
  att.sweepAttachments();
  expect(onDisk()).toContain("Pièces jointes/Ancienne/plan.pdf");
  db.run(`UPDATE conversations SET created_at = datetime('now', '-40 days') WHERE id = ?`, [now]);
  att.sweepAttachments();
  expect(live()).toEqual([]);
});

test("silent for thirty days: the folder goes to the trash whole, and comes back to stay", () => {
  const c = convo("Oubliée", 60);
  attach(c, upload("a.pdf"), upload("b.pdf"));
  att.sweepAttachments();
  expect(live()).toEqual(["a.pdf", "b.pdf"]); // attached today
  age(31);
  db.run(`INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, 'user', 'x', datetime('now', '-2 days'))`, [crypto.randomUUID(), c]);
  att.sweepAttachments();
  expect(live()).toEqual(["a.pdf", "b.pdf"]); // still spoken in
  db.run(`UPDATE messages SET created_at = datetime('now', '-31 days') WHERE conversation_id = ?`, [c]);
  expect(att.sweepAttachments().trashed).toBe(2);
  const bin = files.listTrash(ME);
  expect(bin.map((t) => t.name)).toEqual(["Oubliée"]);
  expect(files.restoreItem(ME, bin[0]!.id)).toBe(true);
  att.sweepAttachments();
  expect(live()).toEqual(["a.pdf", "b.pdf"]);
});

test("a project that uses one keeps it, itself or through its folder", () => {
  const c = convo("Chantier", 60);
  const id = upload("devis.pdf");
  attach(c, id); age(60);
  const folder = files.listLibrary(ME).folders.find((f) => f.name === "Chantier")!;
  const p = crypto.randomUUID();
  const cols = (db.query(`PRAGMA table_info(projects)`).all() as any[]).filter((x) => x.notnull && x.dflt_value === null && !["id", "context_json"].includes(x.name));
  db.run(`INSERT INTO projects (id, context_json${cols.map((x) => `, ${x.name}`).join("")}) VALUES (?, ?${cols.map(() => ", ?").join("")})`,
    [p, JSON.stringify({ items: [{ type: "folder", id: folder.id }] }), ...cols.map((x) => (/user|member|owner|account|created_by/.test(x.name) ? ME : "x"))]);
  att.sweepAttachments();
  expect(live()).toEqual(["devis.pdf"]);
  db.run(`DELETE FROM projects WHERE id = ?`, [p]);
  att.sweepAttachments();
  expect(live()).toEqual([]);
});

test("a deleted conversation takes its attachments along, but not what was kept", () => {
  const c = convo("Jetée");
  const kept = upload("garder.pdf");
  attach(c, kept, upload("jeter.pdf"));
  files.updateFile(ME, kept, { folder_id: null });
  db.run(`DELETE FROM conversations WHERE id = ?`, [c]);
  att.sweepAttachments();
  att.sweepAttachments();
  expect(live()).toEqual(["garder.pdf"]);
});

test("a file of the member's own in that folder is never thrown away", () => {
  const c = convo("Mêlée");
  attach(c, upload("piece.pdf"));
  const folder = files.listLibrary(ME).folders.find((f) => f.name === "Mêlée")!;
  files.saveFile(ME, folder.id, "à moi.pdf", Buffer.from("x"));
  db.run(`DELETE FROM conversations WHERE id = ?`, [c]);
  att.sweepAttachments();
  expect(live()).toEqual(["à moi.pdf"]);
});

test("taken out by hand on the disk, it is kept; the empty folders go", async () => {
  const c = convo("Finder", 60);
  attach(c, upload("photo.png"));
  const root = rootOf(ME);
  fs.renameSync(path.join(root, "Pièces jointes/Finder/photo.png"), path.join(root, "photo.png"));
  await files.syncLibrary(ME);
  age(60);
  att.sweepAttachments();
  expect(onDisk()).toEqual(["photo.png"]);
  expect(files.listTrash(ME)).toEqual([]);
  expect(att.attachmentsView(ME)).toBeNull();
});

test("the apps from before are told apart by what they send", () => {
  const form = (o: Record<string, string>) => { const f = new FormData(); for (const k in o) f.set(k, o[k]!); return f; };
  const ios = "Maurice/83 CFNetwork/3860.300.31 Darwin/25.2.0", mac = "Chez%20Maurice/83 CFNetwork/3860.300.31 Darwin/25.2.0";
  expect(att.isAttachment(form({}), ios)).toBe(true);
  expect(att.isAttachment(form({}), mac)).toBe(true);
  expect(att.isAttachment(form({ name: "a.pdf" }), ios)).toBe(false);
  expect(att.isAttachment(form({ folder_id: "x" }), ios)).toBe(false);
  // Up to build 78 the library named nothing either.
  expect(att.isAttachment(form({}), "Maurice/78 CFNetwork/3860.300.31 Darwin/25.2.0")).toBe(false);
  expect(att.isAttachment(form({}), "ktor-client")).toBe(false);
  expect(att.isAttachment(form({ attachment: "1", name: "a" }))).toBe(true);
  expect(att.isAttachment(form({ attachment: "0" }), ios)).toBe(false);
});

test("Maurice's tidying leaves them where they are", async () => {
  const c = convo("Rangement");
  attach(c, upload("piece.pdf"));
  files.saveFile(ME, null, "facture.pdf", Buffer.from("x"));
  const to = files.createFolder(ME, null, "Factures")!;
  const ctx = { memberId: ME, provider: "ollama", alone: true };
  expect((await runFileTool("browse_files", {}, ctx)).text).toContain("[attachments]");
  await runFileTool("arrange_files", { steps: [{ do: "move_all", in: "root", deep: true, to: to.id }] }, ctx);
  expect(onDisk()).toContain("Factures/facture.pdf");
  expect(onDisk()).toContain("Pièces jointes/Rangement/piece.pdf");
});
