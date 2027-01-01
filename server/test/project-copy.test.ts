// A project worked on in a copy (scripts/project-copy.ts): what comes back
// takes the place only of what it was copied from. Every name is invented.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

process.env.MAURICE_DATA_DIR ||= fs.mkdtempSync(path.join(tmpdir(), "maurice-copy-"));
const db = (await import("../src/db")).default;
const lib = await import("../src/services/files");
const disk = await import("../src/services/libraryDisk");
const P = await import("../src/services/projects");
const G = await import("../src/services/projectFiles");
const A = await import("../src/services/actions");
const D = await import("../src/services/actions/database");

const ADA = "pc-ada", BEN = "pc-ben";
const tmp = fs.mkdtempSync(path.join(tmpdir(), "maurice-copied-")), sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");
const wipe = () => { for (const id of [ADA, BEN]) { const l = disk.libraryOf(id); if (l) fs.rmSync(l.root, { recursive: true, force: true }); disk.forgetRoot(id); db.run(`DELETE FROM users WHERE id = ?`, [id]); } };
afterAll(() => { wipe(); fs.rmSync(tmp, { recursive: true, force: true }); });
const script = (...args: string[]) => {
  const r = Bun.spawnSync([process.execPath, "scripts/project-copy.ts", ...args], { cwd: path.join(import.meta.dir, ".."), env: { ...process.env, MAURICE_COPY_WAIT: "500" } });
  return JSON.parse(r.stdout.toString().trim().split("\n").at(-1)!);
};
const ADD = `export default async ({ db, input }) => { db.run("CREATE TABLE IF NOT EXISTS items (name TEXT)"); if (input.add) db.run("INSERT INTO items VALUES (?)", [input.add]); return { content: [{ type: "text", text: db.query("SELECT name FROM items").map((r) => r.name).join(", ") || "none" }] }; }`;
let project = "", files: Record<string, string> = {};
const add = (name: string) => A.runAction(ADA, P.getProject(project, ADA)!, A.allActions(ADA, P.getProject(project, ADA)!)[0]!, { add: name }, null);

beforeAll(() => {
  wipe();
  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
  for (const id of [ADA, BEN]) db.run(`INSERT INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, id.slice(3)]);
  project = (P.createProject(ADA, { name: "Shelf" }) as { id: string }).id;
  P.createProject(ADA, { name: "No folder" });
  G.setProjectFolder(ADA, project, "new");
  const f = lib.createFolder(ADA, lib.createFolder(ADA, P.getProject(project, ADA)!.folder!.id, "Actions")!.id, "Add")!.id;
  files = { "ACTION.md": "---\nname: Add\ndescription: Adds.\n---", "action.js": ADD };
  for (const [n, t] of Object.entries(files)) lib.saveFile(ADA, f, n, Buffer.from(t));
});

test("only one's own projects that have a folder are listed, and it is where it is said to be", () => {
  expect(script("list", ADA).projects).toEqual([{ id: project, name: "Shelf" }]);
  expect(script("list", BEN).projects).toEqual([]);
  const s = script("state", project);
  expect(s).toMatchObject({ name: "Shelf", version: null, people: [], database: D.databasePath(ADA, project) });
  expect(fs.readFileSync(path.join(s.folder, "Actions/Add/action.js"), "utf8")).toBe(ADD);
});

test("a version is published of the expected actions, and of no others", () => {
  const expected = path.join(tmp, "expected.json");
  const put = (code: string) => fs.writeFileSync(expected, JSON.stringify({ Add: { "ACTION.md": sha(files["ACTION.md"]!), "action.js": sha(code) } }));
  put("something else");
  expect(script("publish", project, expected).error).toContain("does not see");
  put(ADD);
  expect(script("publish", project, expected)).toEqual({ version: 1, people: [], told: [] });
  expect(script("publish", project, expected)).toEqual({ version: 1, nothing: true });
});

test("the people in it are told of a version, once, and those only asked in are not", async () => {
  const sent: any[] = [], relay = Bun.serve({ port: 0, async fetch(r) { sent.push(await r.json()); return Response.json({ ok: true, status: 200 }); } });
  const CY = "pc-cy", code = ADD + "\n", expected = path.join(tmp, "second.json");
  try {
    db.run(`INSERT INTO users (id, username, display_name, role) VALUES (?, ?, 'cy', 'standard')`, [CY, CY]);
    db.run(`INSERT INTO project_members (project_id, member_id, state) VALUES (?, ?, 'in'), (?, ?, 'invited')`, [project, BEN, project, CY]);
    db.run(`INSERT INTO library_shares (item_id, kind, owner_id, member_id) VALUES (?, 'folder', ?, ?)`, [P.getProject(project, ADA)!.folder!.id, ADA, BEN]);
    for (const id of [BEN, CY]) db.run(`INSERT INTO device_tokens (token, user_id, platform) VALUES (?, ?, 'ios')`, [`token-${id}`, id]);
    fs.writeFileSync(path.join(script("state", project).folder, "Actions/Add/action.js"), code); await lib.syncLibrary(ADA);
    fs.writeFileSync(expected, JSON.stringify({ Add: { "ACTION.md": sha(files["ACTION.md"]!), "action.js": sha(code) } }));
    const publish = async () => {
      const r = Bun.spawn([process.execPath, "scripts/project-copy.ts", "publish", project, expected], { cwd: path.join(import.meta.dir, ".."), env: { ...process.env, MAURICE_COPY_WAIT: "500", APNS_KEY_ID: "", MAURICE_PUSH_RELAY_URL: `http://127.0.0.1:${relay.port}` } });
      return JSON.parse(await new Response(r.stdout).text());
    };
    expect(await publish()).toEqual({ version: 2, people: ["ben", "cy"], told: ["ben"] });
    expect(await publish()).toEqual({ version: 2, nothing: true });
    expect(sent.map((x) => x.token)).toEqual([`token-${BEN}`]);
  } finally {
    relay.stop(true);
    db.run(`DELETE FROM project_members WHERE project_id = ?`, [project]); db.run(`DELETE FROM library_shares WHERE member_id = ?`, [BEN]);
    db.run(`DELETE FROM device_tokens WHERE user_id IN (?, ?)`, [BEN, CY]); db.run(`DELETE FROM users WHERE id = ?`, [CY]);
  }
});

test("a database comes back only in the place of the one it was copied from, which is kept", async () => {
  await add("lamp");
  const at = D.databasePath(ADA, project), mine = path.join(tmp, "mine.db"), was = sha(fs.readFileSync(at)), kept = D.copiesOf(ADA, project).length;
  fs.copyFileSync(at, mine);
  const { Database } = await import("bun:sqlite");
  const d = new Database(mine); d.run("INSERT INTO items VALUES ('chair')"); d.close();
  await add("table");
  expect(script("database", project, mine, was)).toEqual({ result: "changed" });
  expect((await add("rug")).content[0]!.text).toBe("lamp, table, rug");
  expect(script("database", project, mine, sha(fs.readFileSync(at)))).toEqual({ result: "done" });
  expect(D.copiesOf(ADA, project).length).toBeGreaterThan(kept);
  expect((await add("bed")).content[0]!.text).toBe("lamp, chair, bed");
  fs.writeFileSync(mine, "not a database at all");
  expect(script("database", project, mine, sha(fs.readFileSync(at))).error).toContain("not a whole database");
});

test("an action that was running while it was replaced keeps nothing", async () => {
  const at = D.databasePath(ADA, project), other = path.join(tmp, "other.db");
  fs.copyFileSync(at, other);
  const running = add("late");
  await Bun.sleep(1);
  expect(D.bringDatabase(ADA, project, other, sha(fs.readFileSync(at)), {})).toBe("done");
  await expect(running).rejects.toThrow("replaced while it ran");
  expect((await add("soon")).content[0]!.text).toBe("lamp, chair, bed, soon");
});
