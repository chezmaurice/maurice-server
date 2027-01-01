// The notes of a garden that a project's actions read: those its owner chose as
// sources, the fields the action said, and nobody else's. Every name is invented.
import { afterAll, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

process.env.MAURICE_DATA_DIR ||= fs.mkdtempSync(path.join(tmpdir(), "maurice-project-notes-"));
process.env.MAURICE_GARDENS_DIR ||= fs.mkdtempSync(path.join(tmpdir(), "maurice-project-gardens-"));
const db = (await import("../src/db")).default;
const { gardensRoot } = await import("../src/services/gardensRoot");
const disk = await import("../src/services/libraryDisk");
const lib = await import("../src/services/files");
const P = await import("../src/services/projects");
const F = await import("../src/services/projectFiles");
const A = await import("../src/services/actions");
const N = await import("../src/services/composer/notes");

const ANNA = "pn-anna", BEN = "pn-ben", CONVO = "pn-convo", garden = path.join(gardensRoot(), ANNA);
const write = (id: string, front: string, body = "Text.") => {
  fs.mkdirSync(path.join(garden, "notes/en"), { recursive: true });
  fs.writeFileSync(path.join(garden, `notes/en/${id}.md`), `---\n${front}\n---\n\n${body}\n`);
};
const wipe = () => {
  db.run(`DELETE FROM conversations WHERE id = ?`, [CONVO]);
  for (const id of [ANNA, BEN]) { const l = disk.libraryOf(id); if (l) fs.rmSync(l.root, { recursive: true, force: true }); disk.forgetRoot(id); db.run(`DELETE FROM users WHERE id = ?`, [id]); }
  fs.rmSync(garden, { recursive: true, force: true });
  N.invalidateNotes();
};
afterAll(wipe);

const CONTACTS = { type: "notetype", id: "contact", actions_only: true };
let id = "";
const make = (context: unknown[]) => {
  id = (P.createProject(ANNA, { name: "People", context }) as { id: string }).id;
  F.setProjectFolder(ANNA, id, "new");
  P.setConversationProject(ANNA, CONVO, id);
};
beforeEach(() => {
  wipe();
  for (const u of [ANNA, BEN]) db.run(`INSERT INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [u, u, u]);
  db.run(`INSERT INTO conversations (id, user_id) VALUES (?, ?)`, [CONVO, ANNA]);
  db.run(`INSERT INTO conversation_participants (conversation_id, member_id) VALUES (?, ?)`, [CONVO, ANNA]);
  write("leo", `title: Leo\ntype: contact\nstatus: waiting\nemail: leo@example.org\nnext_action_date: 2027-01-05\ntags:\n  - a\n  - b`, "Met in the spring.");
  write("diary", "title: Diary\nstatus: secret");
  make([CONTACTS]);
});
const all = `async ({ callTool }) => ({ content: [{ type: "text", text: "ok" }], structuredContent: await callTool("project_notes") })`;
/** An action of hers, as its owner or someone else runs it. */
const read = async (notes: string | null, as = ANNA) => {
  const action = A.build("x", "Look", new Map([["ACTION.md", `---\nname: Look\ndescription: Looks.\n${notes === null ? "" : `notes: ${notes}\n`}---\n`], ["action.js", `export default ${all}`]]))!;
  const p = P.getProject(id, ANNA)!;
  return (await A.runAction(as, as === ANNA ? p : { ...p, mine: false }, action, {}, null)).structuredContent as any;
};

test("an action reads the fields it named, of the notes among the sources", async () => {
  const { notes } = await read("status, next_action_date, tags, missing");
  expect(notes).toEqual([{ id: "leo", title: "Leo", type: "contact", modified: expect.any(String), fields: { status: "waiting", next_action_date: "2027-01-05", tags: ["a", "b"] } }]);
  expect(JSON.stringify(notes)).not.toContain("example.org");
  expect((await read("body")).notes[0]).toMatchObject({ fields: {}, body: "Met in the spring." });
});

test("a note changed a moment ago is read as it is now", async () => {
  await read("status");
  write("leo", "title: Leo\ntype: contact\nstatus: done");
  expect((await read("status")).notes[0].fields).toEqual({ status: "done" });
});

test("one that names nothing reads nothing", async () => {
  expect(read(null)).rejects.toThrow("ACTION.md must say");
});

test("someone the project is shared with is given none", async () => {
  const p = P.getProject(id, ANNA)!;
  const tools = A.projectTools(BEN, { ...p, mine: false }, null, false, ["status"]);
  expect(tools("project_notes", {})).toEqual({ notes: [], withheld: true });
});

test("front matter that cannot be read, or unfolds without end, is said and not fatal", async () => {
  write("bad", "title: Bad\ntype: contact\nstatus: [a");
  write("bomb", `title: Bomb\ntype: contact\na: &a [x,x,x,x,x,x,x,x,x]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a]\nc: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b]\nstatus: [*c,*c,*c,*c,*c,*c,*c,*c,*c]`);
  const { notes } = await read("status"), by = Object.fromEntries(notes.map((n: any) => [n.id, n]));
  expect([by.bad.error, by.bomb.error]).toEqual(["its front matter cannot be read", "its front matter cannot be read"]);
  expect(by.leo.fields).toEqual({ status: "waiting" });
});

test("a source kept to the actions is in no conversation, and weighs nothing there", () => {
  expect(P.getProject(id, ANNA)!.weight).toBe(0);
  const turn = P.projectForTurn(ANNA, CONVO)!;
  expect(turn.context).toEqual([]);
  expect(P.projectNotesSection(ANNA, turn)).toBe("");
  P.updateProject(id, ANNA, { context: [{ ...CONTACTS, actions_only: false }] });
  expect(P.projectForTurn(ANNA, CONVO)!.context).toHaveLength(1);
});

test("an app that does not know of it leaves it so", () => {
  P.updateProject(id, ANNA, { context: [{ type: "notetype", id: "contact", exclude: [] }] });
  expect(P.getProject(id, ANNA)!.context[0]!.actions_only).toBe(true);
  expect(P.updateProject(id, ANNA, { context: [{ type: "file", id: "f", actions_only: true }] })).toHaveProperty("errors");
});
