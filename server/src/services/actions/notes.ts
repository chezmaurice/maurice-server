// A person's notes leave a project's database, and every copy of it: with
// their account, or at its owner's word once they have left (28 December 2026).
import { existsSync, lstatSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import db from "../../db";
import { getAppDir } from "../../../lib/appDir";
import { signed, type Authors } from "./authors";
import { authorsAt, authorsIn, dropTrial, incomingDatabase, inTurn, keepAuthors, projectsDir } from "./database";
import { runProgram } from "./index";

/** The databases of one project whose rows are not all its owner's: the present one, and its copies. */
function signedOnes(owner: string, project: string): string[] {
  const dir = join(projectsDir(), owner), copies = join(dir, project);
  return [join(dir, `${project}.db`), ...(existsSync(copies) ? readdirSync(copies).filter((n) => n.endsWith(".db")).map((n) => join(copies, n)) : [])].filter((p) => existsSync(authorsAt(p)));
}
function everyProject(): { owner: string; project: string }[] {
  if (!existsSync(projectsDir())) return [];
  return readdirSync(projectsDir(), { withFileTypes: true }).filter((d) => d.isDirectory()).flatMap(({ name: owner }) => {
    const names = readdirSync(join(projectsDir(), owner), { withFileTypes: true }).filter((f) => !f.name.startsWith("."));
    return [...new Set(names.flatMap((f) => (f.isDirectory() ? [f.name] : f.name.endsWith(".authors.json") ? [basename(f.name, ".authors.json")] : [])))].map((project) => ({ owner, project }));
  });
}
const holds = (a: Authors, who: string) => Object.values(a).some((rows) => Object.values(rows).includes(who));

/** False when some are still there: they are tried again (takeOutTheGone). */
function takeOutOf(owner: string, project: string, who: string): Promise<boolean> {
  return inTurn(project, async () => {
    const wrote = !!db.query(`SELECT 1 FROM project_writers WHERE project_id = ? AND member_id = ?`).get(project, who), at = signedOnes(owner, project).filter((p) => holds(authorsIn(p), who));
    if (!wrote && !at.length) return true;
    // The nightly snapshots do not say whose a row is: none of them is kept.
    const nightly = join(getAppDir(), "backups", "db");
    for (const f of existsSync(nightly) ? readdirSync(nightly) : []) if (f.startsWith(`project-${owner}-${project}-`)) rmSync(join(nightly, f), { force: true });
    dropTrial(owner, project);
    let all = true;
    for (const path of at) {
      const authors = authorsIn(path), to = incomingDatabase(owner, project);
      const erase: Record<string, string[]> = {};
      for (const [t, rows] of Object.entries(authors)) { const keys = Object.keys(rows).filter((k) => rows[k] === who); if (keys.length) erase[t] = keys; }
      try {
        const { database } = await runProgram({ modules: {}, context: { today: "", locale: "", member: "", input: {} }, database: { from: path, to }, trace: true, erase }, () => null);
        if (database) { if (!lstatSync(to).isFile()) throw new Error("no database was left"); renameSync(to, path); }
        keepAuthors(path, database ? signed(authors, database.rows, null) : signed(authors, { fresh: [], moved: [], gone: Object.entries(erase).flatMap(([t, keys]) => keys.map((k): [string, string] => [t, k])) }, null));
      } catch (e: any) {
        console.warn(`[projects] notes not taken out of ${basename(path) === `${project}.db` ? "a database" : "a copy, which is removed"}: ${String(e?.message ?? e).slice(0, 200)}`);
        if (basename(path) === `${project}.db`) all = false; else { rmSync(path, { force: true }); rmSync(authorsAt(path), { force: true }); }
      } finally { rmSync(to, { force: true }); }
    }
    if (all) db.run(`DELETE FROM project_writers WHERE project_id = ? AND member_id = ?`, [project, who]);
    return all;
  });
}

export const takeOutNotes = (owner: string, project: string, who: string): Promise<boolean> => takeOutOf(owner, project, who);

/** Out of every project of the household that is not theirs. */
export async function takeOutEverywhere(who: string): Promise<boolean> {
  let all = true;
  for (const p of everyProject()) if (p.owner !== who) all = (await takeOutOf(p.owner, p.project, who)) && all;
  return all;
}
/** Those whose account is gone, and whose notes could not go with it then. */
export async function takeOutTheGone(): Promise<void> {
  const there = new Set((db.query(`SELECT id FROM users`).all() as { id: string }[]).map((r) => r.id)), gone = new Set<string>();
  for (const { owner, project } of everyProject()) for (const p of signedOnes(owner, project)) for (const rows of Object.values(authorsIn(p))) for (const who of Object.values(rows)) if (!there.has(who)) gone.add(who);
  for (const who of gone) await takeOutEverywhere(who);
}
