// A person's notes leave a project's database, and every copy of it: with
// their account, or at its owner's word once they have left (28 December 2026).
// A row several people wrote stays, and the actions wait if they must
// (projectMembers.ts), until its owner says what becomes of it.
import { existsSync, lstatSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import db from "../../db";
import { getAppDir } from "../../../lib/appDir";
import type { Authors } from "./authors";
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
const holds = (a: Authors, who: string, alone = false) => Object.values(a).some((rows) => Object.values(rows).some((all) => all.includes(who) && (!alone || all.length === 1)));
/** Of the rows they wrote with others: left for its owner to say, kept as they are, or taken out too. */
export type Together = "wait" | "keep" | "erase";

/** False when some are still there: they are tried again (takeOutTheGone). */
function takeOutOf(owner: string, project: string, who: string, together: Together): Promise<boolean> {
  return inTurn(project, async () => {
    const wrote = !!db.query(`SELECT 1 FROM project_writers WHERE project_id = ? AND member_id = ?`).get(project, who), at = signedOnes(owner, project).filter((p) => holds(authorsIn(p), who));
    if (!wrote && !at.length) return true;
    // The nightly snapshots do not say whose a row is: none of them is kept.
    const nightly = join(getAppDir(), "backups", "db");
    for (const f of existsSync(nightly) ? readdirSync(nightly) : []) if (f.startsWith(`project-${owner}-${project}`)) rmSync(join(nightly, f), { force: true });
    dropTrial(owner, project);
    let all = true;
    for (const path of at) {
      const authors = authorsIn(path), to = incomingDatabase(owner, project);
      const erase: Record<string, string[]> = {};
      for (const [t, rows] of Object.entries(authors)) { const keys = Object.keys(rows).filter((k) => rows[k]!.includes(who) && (rows[k]!.length === 1 || together === "erase")); if (keys.length) erase[t] = keys; }
      try {
        const { database } = Object.keys(erase).length ? await runProgram({ modules: {}, context: { today: "", locale: "", member: "", input: {} }, database: { from: path, to }, trace: true, erase }, () => null) : { database: undefined };
        if (database) { if (!lstatSync(to).isFile()) throw new Error("no database was left"); renameSync(to, path); }
        // The rows left are where they were: nothing is compacted (authors.ts).
        const left = Object.entries(authors).map(([t, rows]) => [t, Object.fromEntries(Object.entries(rows).filter(([k]) => !erase[t]?.includes(k)).flatMap(([k, all]) => {
          const now = together === "keep" ? all.filter((x) => x !== who) : all;
          return now.some((x) => x !== owner) ? [[k, now]] : [];
        }))] as const).filter(([, rows]) => Object.keys(rows).length);
        keepAuthors(path, Object.fromEntries(left));
      } catch (e: any) {
        console.warn(`[projects] notes not taken out of ${basename(path) === `${project}.db` ? "a database" : "a copy, which is removed"}: ${String(e?.message ?? e).slice(0, 200)}`);
        if (basename(path) === `${project}.db`) all = false; else { rmSync(path, { force: true }); rmSync(authorsAt(path), { force: true }); }
      } finally { rmSync(to, { force: true }); }
    }
    if (all && !signedOnes(owner, project).some((p) => holds(authorsIn(p), who))) db.run(`DELETE FROM project_writers WHERE project_id = ? AND member_id = ?`, [project, who]);
    return all;
  });
}

export const takeOutNotes = (owner: string, project: string, who: string, together: Together): Promise<boolean> => takeOutOf(owner, project, who, together);

/** Out of every project of the household that is not theirs. */
export async function takeOutEverywhere(who: string): Promise<boolean> {
  let all = true;
  for (const p of everyProject()) if (p.owner !== who) all = (await takeOutOf(p.owner, p.project, who, "wait")) && all;
  return all;
}
/** Those whose account is gone, and whose notes could not go with it then. */
export async function takeOutTheGone(): Promise<void> {
  const there = new Set((db.query(`SELECT id FROM users`).all() as { id: string }[]).map((r) => r.id)), gone = new Set<string>();
  for (const { owner, project } of everyProject()) for (const p of signedOnes(owner, project)) for (const rows of Object.values(authorsIn(p))) for (const by of Object.values(rows)) if (by.length === 1 && !there.has(by[0]!)) gone.add(by[0]!);
  for (const who of gone) await takeOutEverywhere(who);
}
