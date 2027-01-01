#!/usr/bin/env bun
/**
 * What a project worked on apart, in a copy, needs of Maurice. For the person
 * who runs it, on this machine: no route does this, and the questions are asked
 * before, by what calls it. Answers one line of JSON.
 *
 *   bun scripts/project-copy.ts list <username>
 *       their projects that have a folder
 *   bun scripts/project-copy.ts state <project id>
 *       where its folder and its database are, its version, and what in its
 *       folder is not published yet
 *   bun scripts/project-copy.ts publish <project id> <expected.json>
 *       publish a version of its actions, if they are the expected ones:
 *       { "<folder>": { "<file>": "<sha256>" } }
 *       and tell the people in it, as the app does; "told" is who got it
 *   bun scripts/project-copy.ts database <project id> <file.db> <sha256 of the one it came from, or none>
 *       put a database in the place of the one it was copied from
 *
 * The server may be running: it takes up what changes on the disk by itself,
 * and is waited for; nothing here looks at the library in its place.
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
// @ts-ignore: it comes without types
import initSql from "sql.js";
import { getMauriceDbPath } from "../lib/appDir";
import db from "../src/db";
import { allActions, build, publishNow, toPublish } from "../src/services/actions";
import { signed, trace } from "../src/services/actions/authors";
import { authorsIn, bringDatabase, databasePath } from "../src/services/actions/database";
import { toldOf } from "../src/services/actions/tools";
import { rootOf } from "../src/services/libraryDisk";
import { isShared, peopleOf } from "../src/services/projectMembers";
import { tellVersion } from "../src/services/projectNews";
import { getProject, listProjects, type Project } from "../src/services/projects";
import { latest } from "../src/services/projectVersions";

const MOST = 50 << 20, WAIT = Number(process.env.MAURICE_COPY_WAIT) || 60_000;
console.log = console.error;   // the answer alone is on the output
function answer(o: Record<string, unknown>, code = 0): never { process.stdout.write(JSON.stringify(o) + "\n"); process.exit(code); }
const fail = (error: string): never => answer({ error }, 1);
const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");

/** Where a project's folder is on the disk. */
function placeOf(p: Project): string {
  const names: string[] = [];
  for (let id: string | null = p.folder!.id, n = 0; id && n < 200; n++) {
    const f = db.query(`SELECT name, parent_id FROM folders WHERE id = ? AND trashed_at IS NULL AND missing_at IS NULL`).get(id) as { name: string; parent_id: string | null } | null;
    if (!f) return fail("its folder is not there any more");
    names.unshift(f.name); id = f.parent_id;
  }
  return join(rootOf(p.owner.id), ...names);
}

const [what, id = "", ...rest] = process.argv.slice(2);
if (what === "list") {
  const user = db.query(`SELECT id FROM users WHERE username = ?`).get(id) as { id: string } | null;
  if (!user) fail(`no member called ${id}`);
  answer({ projects: listProjects(user!.id).filter((p) => p.mine && p.state === "active" && p.folder).map((p) => ({ id: p.id, name: p.name })) });
}
const row = db.query(`SELECT member_id FROM projects WHERE id = ? AND state = 'active'`).get(id) as { member_id: string } | null;
const owner = row?.member_id ?? fail("no such project"), project = getProject(id, owner) ?? fail("no such project");
if (!project.folder) fail("this project has no folder");

if (what === "state") {
  answer({ id, name: project.name, folder: placeOf(project), member: owner, database: databasePath(owner, id), version: latest(id, build)?.number ?? null, people: peopleOf(id).map((x) => x.name), pending: toPublish(owner, project), tools: toldOf(id), maurice: getMauriceDbPath() });
}

if (what === "publish") {
  const plain = (o: Record<string, Record<string, string>>) => JSON.stringify(Object.entries(o).map(([f, files]) => [f.normalize("NFC"), Object.entries(files).sort()]).sort());
  const expected = plain(JSON.parse(readFileSync(rest[0]!, "utf8")));
  for (const end = Date.now() + WAIT; ; await Bun.sleep(300)) {
    const now = allActions(owner, project);
    if (plain(Object.fromEntries(now.map((a) => [a.folder, Object.fromEntries([...a.sources].map(([n, t]) => [n, sha(t)]))]))) === expected) break;
    if (Date.now() > end) fail("Maurice does not see these actions yet: is its server running?");
  }
  const waits = toPublish(owner, project);
  if (!waits) answer({ version: latest(id, build)?.number ?? null, nothing: true });
  const n = publishNow(owner, project, waits!.hash, rest[1] ?? "");
  if (typeof n === "string") fail(n === "changed" ? "the actions changed meanwhile" : "the actions are too large");
  // It is published, whatever becomes of the notices.
  const told = await Promise.race([tellVersion(project).catch(() => []), Bun.sleep(20_000).then(() => [])]);
  answer({ version: n, people: peopleOf(id).map((x) => x.name), told });
}

if (what === "database") {
  const [from, was] = rest as [string, string];
  if (!from || !was) fail("usage: database <project id> <file.db> <sha256 or none>");
  if (!statSync(from).isFile() || statSync(from).size > MOST) fail(`the database is too large (${MOST >> 20} MB at most)`);
  const at = databasePath(owner, id), SQL = await initSql(), now = new Uint8Array(readFileSync(from));
  let after: any, before: any = null, authors = authorsIn(at);
  try {
    after = new SQL.Database(now);
    if (after.exec("PRAGMA integrity_check")[0]?.values[0]?.[0] !== "ok") throw new Error();
  } catch { fail("this is not a whole database"); }
  // Whose rows they are, as after an action: what was written apart is its owner's.
  if (isShared(id) || Object.keys(authors).length) {
    try { before = new SQL.Database(new Uint8Array(readFileSync(at))); } catch {}
    authors = signed(authors, trace(before, after, new Set()), owner, owner);
  }
  answer({ result: bringDatabase(owner, id, from, was === "none" ? "" : was, authors) });
}
fail("list, state, publish or database");
