// The notes a project keeps at hand (services/projects.ts, followLinks in
// composer/specs.ts): a note linked later comes in by itself, never one the
// member left out, never past a weight; and Maurice is told which note is which.
import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { Project } from "../src/services/projects";

const { default: db } = await import("../src/db");
const P = await import("../src/services/projects");
const { gardensRoot } = await import("../src/services/gardensRoot");
const { invalidateNotes } = await import("../src/services/composer/notes");
const { ARRIVAL_BUDGET } = await import("../src/services/composer/specs");
const convos = await import("../src/services/conversations");

const ANNA = "ps2-anna";
const garden = path.join(gardensRoot(), ANNA);
const write = (slug: string, body: string, flags = "") => {
  fs.mkdirSync(path.join(garden, "notes", "fr"), { recursive: true });
  fs.writeFileSync(path.join(garden, "notes", "fr", `${slug}.md`), `---\ntitle: The ${slug}\n${flags}---\n${body}\n`);
  invalidateNotes(ANNA);
};
const make = (item: object = {}) => P.createProject(ANNA, { name: "Shopping", context: [{ type: "note", id: "list", recurse: true, include_archived: false, exclude: [], ...item }] }) as Project;
const now = (p: Project) => P.getProject(p.id, ANNA)!.context[0]!.snapshot;
const text = (p: Project) => P.resolveProjectContext(ANNA, P.getProject(p.id, ANNA)!).items.map((i) => i.text).join("\n");

beforeEach(() => {
  db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [ANNA, ANNA, ANNA]);
  db.run(`DELETE FROM projects WHERE member_id = ?`, [ANNA]);
  db.run(`DELETE FROM conversations WHERE user_id = ?`, [ANNA]);
  fs.rmSync(garden, { recursive: true, force: true });
  write("list", "Milk. [[spices]]");
  write("spices", "Cumin");
});
afterAll(() => { fs.rmSync(garden, { recursive: true, force: true }); db.run(`DELETE FROM users WHERE id = ?`, [ANNA]); });

test("a note linked later comes in, and is said to have", () => {
  const p = make();
  expect(now(p)).toMatchObject({ slugs: ["list", "spices"], arrived: [], held: [], web_path: `/g/${ANNA}/fr/notes/list` });
  write("spices", "Cumin [[bakery]]");
  write("bakery", "Rye bread");
  expect(now(p)).toMatchObject({ slugs: ["list", "spices", "bakery"], count: 3 });
  expect(now(p).arrived!.map((n) => n.title)).toEqual(["The bakery"]);
  expect(text(p)).toContain("Rye bread");
  // Chosen again: it is one of them.
  P.updateProject(p.id, ANNA, { context: P.getProject(p.id, ANNA)!.context });
  expect(now(p)).toMatchObject({ slugs: ["list", "spices", "bakery"], arrived: [] });
  // No longer linked: gone.
  write("spices", "Cumin");
  expect(now(p).slugs).toEqual(["list", "spices"]);
});

test("a note linked under one left out stays out, as when links are not followed", () => {
  const p = make({ exclude: ["spices"] }), alone = make({ recurse: false });
  write("spices", "Cumin [[bakery]]");
  write("bakery", "Rye bread");
  expect(now(p).slugs).toEqual(["list"]);
  expect(now(alone).slugs).toEqual(["list"]);
  expect(text(p)).not.toContain("Rye");
});

test("a heavy one is named and left out, unless the member takes it", () => {
  const p = make();
  write("spices", "Cumin [[tome]] [[bakery]]");
  write("tome", "word ".repeat(ARRIVAL_BUDGET));
  write("bakery", "Rye bread");
  expect(now(p).slugs).toEqual(["list", "spices", "bakery"]);
  expect(now(p).held!.map((n) => n.id)).toEqual(["tome"]);
  expect(P.projectNotesSection(ANNA, P.getProject(p.id, ANNA)!)).toContain(`too long to load by themselves; read one when the question calls for it:\n- The tome — id "tome"`);
  P.updateProject(p.id, ANNA, { name: "Renamed" });
  expect(now(p).held!.length).toBe(1);
  P.updateProject(p.id, ANNA, { context: P.getProject(p.id, ANNA)!.context });
  expect(now(p)).toMatchObject({ held: [], arrived: [] });
  expect(now(p).slugs).toContain("tome");
});


test("a note is filed alone, once, and the rest is left as it was", () => {
  const p = make();
  write("spices", "Cumin [[tome]]");
  write("tome", "word ".repeat(ARRIVAL_BUDGET));
  write("bread", "Rye [[oven]]");
  write("oven", "Hot");
  expect(P.getProject(p.id, ANNA)!.notes).toEqual(["list", "spices", "tome"]);
  const filed = P.fileNote(p.id, ANNA, "bread")!;
  expect(P.fileNote(p.id, ANNA, "bread")!.context.length).toBe(2);
  expect(filed.notes).toEqual(["list", "spices", "tome", "bread"]);
  expect(now(p).held!.map((n) => n.id)).toEqual(["tome"]);
  expect(text(p)).toContain("Rye");
  expect(text(p)).not.toContain("Hot");
  expect(P.fileNote(p.id, ANNA, "nothing")).toBeNull();
  expect(P.fileNote(p.id, "ps2-other", "bread")).toBeNull();
});

test("many filed notes do not fill every turn: past a weight they are named", () => {
  const p = P.createProject(ANNA, { name: "Bare" }) as Project;
  write("first", "word ".repeat(ARRIVAL_BUDGET / 2));
  write("second", "word ".repeat(ARRIVAL_BUDGET / 2));
  write("small", "Salt");
  for (const s of ["first", "second", "small"]) P.fileNote(p.id, ANNA, s);
  const seen = P.getProject(p.id, ANNA)!;
  expect(seen.notes).toEqual(["first", "second", "small"]);
  expect(seen.context.map((i) => i.snapshot.slugs)).toEqual([["first"], [], ["small"]]);
  expect(seen.weight).toBeLessThanOrEqual(ARRIVAL_BUDGET);
  expect(P.projectNotesSection(ANNA, seen)).toContain(`- The second — id "second"`);
});

test("a note taken out goes however it came in; one that is deleted is no longer there", () => {
  const p = make();
  P.fileNote(p.id, ANNA, "list");
  write("bread", "Rye [[spices]]");
  P.fileNote(p.id, ANNA, "bread");
  expect(P.takeOutNote(p.id, ANNA, "spices")!.notes).toEqual(["list", "bread"]);
  expect(P.takeOutNote(p.id, ANNA, "list")!.notes).toEqual(["bread"]);
  fs.rmSync(path.join(garden, "notes", "fr", "bread.md"));
  invalidateNotes(ANNA);
  expect(P.getProject(p.id, ANNA)).toMatchObject({ notes: [], context: [] });
  expect(P.takeOutNote(p.id, "ps2-other", "bread")).toBeNull();
});

test("Maurice is told where each note is; the turn sees a link made a moment ago", () => {
  const p = make(), c = convos.createConversation(ANNA);
  P.setConversationProject(ANNA, c.id, p.id);
  P.projectForTurn(ANNA, c.id);
  fs.writeFileSync(path.join(garden, "notes", "fr", "bakery.md"), "---\ntitle: Bakery\n---\nRye bread");
  fs.writeFileSync(path.join(garden, "notes", "fr", "spices.md"), "---\ntitle: Spices\n---\n[[bakery]]");
  const said = P.projectNotesSection(ANNA, P.projectForTurn(ANNA, c.id)!);
  expect(said).toContain(`- The list — id "list", locale "fr"`);
  expect(said).toContain(`- Bakery — id "bakery", locale "fr"`);
  expect(P.projectNotesSection(ANNA, P.createProject(ANNA, { name: "Bare" }) as Project)).toBe("");
});
