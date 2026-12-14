/**
 * The mail's notes have a folder of their own (services/mailNotes.ts): what
 * an earlier version wrote among the member's notes moves to `mail/`. What
 * is nailed down: only the mail's notes move, with what hangs off them; the
 * member's own stay; the paths the domains keep follow; a second run moves
 * nothing; the app's list of the garden names the hub and none of the
 * digests; a slug taken in `mail/` is not handed out for a note.
 */
import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const GARDENS = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "maurice-mail-notes-"));
process.env.MAURICE_GARDENS_DIR = GARDENS;

const db = (await import("../src/db")).default;
const notes = await import("../src/services/mailNotes");
const { gardensFor } = await import("../src/services/gardens");
const { freeSlug } = await import("../src/services/domainSeeding");
const { listMailThreads } = await import("../src/services/domainMail");
const { resolveContentFile, publicState, togglePublic, reviewState } = await import("../src/services/gardenTools");

const NORA = "mn-nora";
const root = path.join(GARDENS, NORA);
const garden = { root, username: NORA };

const mailNote = (kind: string, title: string, body: string) =>
  `---\ntitle: "${title}"\ndate: "2026-09-28"\nflags: [${kind === "hub" ? "moc" : ""}]\nlocale: fr\ntags:\n  - mail\n${kind === "hub" ? "" : "parent: mon-courrier\n"}meta:\n  opened: false\n  author: maurice\n  origin: mail\n  kind: ${kind}\n  key: ${kind === "hub" ? "hub" : "<t1@x>"}\n---\n\n${body}\n`;

function seed() {
  fs.rmSync(root, { recursive: true, force: true });
  const dir = path.join(root, "notes", "fr");
  fs.mkdirSync(path.join(dir, "jeudi", "_fragments"), { recursive: true });
  fs.writeFileSync(path.join(dir, "a-moi.md"), `---\ntitle: "À moi"\nflags: []\nlocale: fr\n---\n\nUne note qui parle d'un origin: mail sans en être une.\n`);
  fs.writeFileSync(path.join(dir, "jeudi.md"), mailNote("thread", "Jeudi", "## Chronologie\n\n- 2026-09-01 — Jean propose jeudi."));
  fs.writeFileSync(path.join(dir, "jeudi", "_fragments", "001.frag"), `---\nsummary: "x"\n---\nUn fragment.\n`);
  fs.writeFileSync(path.join(dir, "mon-courrier.md"), mailNote("hub", "Mon courrier", "## Fils\n\n- [[jeudi|Jeudi]]"));
}

db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, 'Nora', 'standard')`, [NORA, NORA]);
db.run(`INSERT OR IGNORE INTO maurices (id, name, created_by, kind) VALUES ('mn-dom', 'Le jeudi', ?, 'domain')`, [NORA]);

afterAll(() => {
  db.run(`DELETE FROM domain_mail WHERE member_id = ?`, [NORA]);
  db.run(`DELETE FROM domain_proposals WHERE member_id = ?`, [NORA]);
  db.run(`DELETE FROM maurices WHERE id = 'mn-dom'`);
  db.run(`DELETE FROM users WHERE id = ?`, [NORA]);
  fs.rmSync(GARDENS, { recursive: true, force: true });
});

test("the mail's notes move to mail/, the member's stay, the domains' paths follow; a second run moves nothing", () => {
  seed();
  db.run(`INSERT OR REPLACE INTO domain_mail (maurice_id, member_id, path) VALUES ('mn-dom', ?, 'notes/fr/jeudi.md')`, [NORA]);
  db.run(`INSERT OR REPLACE INTO domain_proposals (id, member_id, name, mail_json) VALUES ('mn-prop', ?, 'Jeudi', ?)`, [NORA, JSON.stringify(["notes/fr/jeudi.md", "notes/fr/ailleurs.md"])]);

  expect(notes.migrateMailNotes(NORA)).toBe(2);

  expect(fs.readdirSync(path.join(root, "notes", "fr"))).toEqual(["a-moi.md"]);
  expect(fs.readdirSync(path.join(root, "mail", "fr")).sort()).toEqual(["jeudi", "jeudi.md", "mon-courrier.md"]);
  expect(fs.existsSync(path.join(root, "mail", "fr", "jeudi", "_fragments", "001.frag"))).toBe(true);
  expect((db.query(`SELECT path FROM domain_mail WHERE member_id = ?`).all(NORA) as any[]).map((r) => r.path)).toEqual(["mail/fr/jeudi.md"]);
  expect(JSON.parse((db.query(`SELECT mail_json FROM domain_proposals WHERE id = 'mn-prop'`).get() as any).mail_json)).toEqual(["mail/fr/jeudi.md", "notes/fr/ailleurs.md"]);

  expect(notes.migrateMailNotes(NORA)).toBe(0);
  expect(notes.mailNoteFiles(garden).map((f) => path.relative(root, f)).sort()).toEqual(["mail/fr/jeudi.md", "mail/fr/mon-courrier.md"]);
  expect(listMailThreads(NORA).map((t) => t.path)).toEqual(["mail/fr/jeudi.md"]);
});

test("in a garden under git the move is one commit, and nothing is left staged", () => {
  seed();
  const git = (...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  git("add", "-A");
  git("commit", "-q", "-m", "before");
  expect(notes.migrateMailNotes(NORA)).toBe(2);
  expect(git("status", "--porcelain").stdout).toBe("");
  expect(git("log", "--format=%s", "-1").stdout.trim()).toBe("Mail notes moved to mail/: 2 note(s)");
  expect(git("show", "--no-renames", "--name-status", "--format=", "HEAD").stdout.trim().split("\n").sort()).toEqual([
    "A\tmail/fr/jeudi.md", "A\tmail/fr/jeudi/_fragments/001.frag", "A\tmail/fr/mon-courrier.md",
    "D\tnotes/fr/jeudi.md", "D\tnotes/fr/jeudi/_fragments/001.frag", "D\tnotes/fr/mon-courrier.md",
  ]);
});

test("a note with the same name already in mail/ is left where it is", () => {
  seed();
  fs.mkdirSync(path.join(root, "mail", "fr"), { recursive: true });
  fs.writeFileSync(path.join(root, "mail", "fr", "jeudi.md"), mailNote("thread", "Jeudi", "Déjà là."));
  expect(notes.migrateMailNotes(NORA)).toBe(1);
  expect(fs.existsSync(path.join(root, "notes", "fr", "jeudi.md"))).toBe(true);
  expect(fs.readFileSync(path.join(root, "mail", "fr", "jeudi.md"), "utf8")).toContain("Déjà là.");
});

test("the app's garden lists the hub, not the digests; the hub's address is the mail's", () => {
  seed();
  notes.migrateMailNotes(NORA);
  const mine = gardensFor(NORA).find((g) => g.mine)!;
  expect(mine.notes.map((n) => n.slug).sort()).toEqual(["a-moi", "mon-courrier"]);
  const hub = mine.notes.find((n) => n.slug === "mon-courrier")!;
  expect(hub.kind).toBe("card");
  expect(hub.collection).toBe("mail");
  expect(hub.web_path).toBe(`/g/${NORA}/fr/mail/mon-courrier`);
  expect(notes.mailHub(garden)?.title).toBe("Mon courrier");
});

test("a mail note is reviewed and thrown away at /mail/<slug>, and never published", () => {
  seed();
  notes.migrateMailNotes(NORA);
  const found = resolveContentFile(garden, `/g/${NORA}/fr/mail/jeudi`);
  expect(found?.filePath).toBe(path.join(root, "mail", "fr", "jeudi.md"));
  expect(found?.isNotes).toBe(true);
  expect(reviewState(garden, `/g/${NORA}/fr/mail/jeudi`)?.unreviewed).toBe(true);
  expect(publicState(garden, `/g/${NORA}/fr/mail/jeudi`)).toBeNull();
  expect(togglePublic(garden, `/g/${NORA}/fr/mail/jeudi`)).toBeNull();
  expect(fs.readFileSync(path.join(root, "mail", "fr", "jeudi.md"), "utf8")).not.toContain("public");
});

test("a name taken by a mail note is not handed out for a note", () => {
  seed();
  notes.migrateMailNotes(NORA);
  expect(freeSlug(garden, "jeudi", new Set())).toBe("jeudi-2");
  expect(freeSlug(garden, "a-moi", new Set())).toBe("a-moi-2");
  expect(freeSlug(garden, "libre", new Set())).toBe("libre");
});
