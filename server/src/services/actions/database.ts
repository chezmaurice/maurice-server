// The database of a project (26 December 2026): one SQLite file its actions
// share, and make what they like of. Maurice knows nothing of what it holds.
//
//   <app dir>/projects/<member>/<project>.db          the present one
//   <app dir>/projects/<member>/<project>~trial.db    the one its owner tries things on, in a project shared with others
//   <app dir>/projects/<member>/<project>~own.db      what they keep for that member alone, in a project of theirs or another's
//   <app dir>/projects/<member>/<project>/<when>.db   copies kept of it: the last
//                                                     ones, and the first of each day
// Beside the present one and each copy, `<its name>.authors.json` when some of its
// rows are not its owner's: whose they are (authors.ts).
//
// It is never opened here: an action's process (runner.ts) reads it into
// memory, where SQLite runs compiled to WebAssembly and has no other file
// within its reach, and writes a new one beside it, which takes its place only
// if the action ended well. So an action that fails leaves nothing behind, and
// the file on the disk is whole at any moment.
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getMauriceDbPath } from "../../../lib/appDir";
import type { Authors } from "./authors";

const LAST = 10, DAYS = 30;
export const projectsDir = () => join(dirname(getMauriceDbPath()), "projects");
const place = (memberId: string) => join(projectsDir(), memberId);
export const databasePath = (memberId: string, projectId: string) => join(place(memberId), `${projectId}.db`);

export const authorsAt = (path: string) => path.replace(/\.db$/, ".authors.json");
export function authorsIn(path: string): Authors { return existsSync(authorsAt(path)) ? JSON.parse(readFileSync(authorsAt(path), "utf8")) : {}; }
export function keepAuthors(path: string, authors: Authors): void {
  const at = authorsAt(path);
  if (!Object.keys(authors).length) return rmSync(at, { force: true });
  writeFileSync(`${at}.new`, JSON.stringify(authors), { mode: 0o600 });
  renameSync(`${at}.new`, at);
}
/** Those with words in the present database, its owner apart: in how many rows
 *  of theirs alone, and in how many with others. */
export function authorsOf(memberId: string, projectId: string): Map<string, { alone: number; together: number }> {
  const out = new Map<string, { alone: number; together: number }>();
  for (const rows of Object.values(authorsIn(databasePath(memberId, projectId)))) for (const all of Object.values(rows)) for (const who of all) {
    if (who === memberId) continue;
    const n = out.get(who) ?? out.set(who, { alone: 0, together: 0 }).get(who)!;
    if (all.length === 1) n.alone++; else n.together++;
  }
  return out;
}

/** What the actions keep for one person alone, whoever's the project is: beside
 *  their own projects' databases, as if it were the one of another project.
 *  Nobody else's run reads it, and it is in no copy worked on elsewhere. */
export const ownPart = (projectId: string) => `${projectId}~own`;
/** Everyone's, when the project is no more. */
export function dropOwnParts(projectId: string): void {
  if (existsSync(projectsDir())) for (const d of readdirSync(projectsDir(), { withFileTypes: true })) if (d.isDirectory()) dropDatabase(d.name, ownPart(projectId));
}

/** What its owner tries things on while others use the project: as the present
 *  one was at the first try. */
const trialPath = (memberId: string, projectId: string) => databasePath(memberId, `${projectId}~trial`);
export function trialDatabase(memberId: string, projectId: string): string {
  const at = trialPath(memberId, projectId), from = databasePath(memberId, projectId);
  if (!existsSync(at) && existsSync(from)) copyFileSync(from, at);
  return at;
}
export function takeTrial(memberId: string, projectId: string, incoming: string): void {
  if (!lstatSync(incoming).isFile()) { rmSync(incoming, { force: true, recursive: true }); throw new Error("the action left no database"); }
  renameSync(incoming, trialPath(memberId, projectId));
}
export const dropTrial = (memberId: string, projectId: string) => rmSync(trialPath(memberId, projectId), { force: true });

const copiesDir = (memberId: string, projectId: string) => join(place(memberId), projectId);

export interface Copy { id: string; size: number }
/** The copies kept, the latest first. Their names say when. */
export function copiesOf(memberId: string, projectId: string): Copy[] {
  const dir = copiesDir(memberId, projectId);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => n.endsWith(".db")).sort().reverse().map((n) => ({ id: n.slice(0, -3), size: statSync(join(dir, n)).size }));
}
export function databaseState(memberId: string, projectId: string): { size: number; updated_at: string; copies: Copy[] } | null {
  const p = databasePath(memberId, projectId), copies = copiesOf(memberId, projectId);
  if (!existsSync(p)) return copies.length ? { size: 0, updated_at: "", copies } : null;
  const s = statSync(p);
  return { size: s.size, updated_at: s.mtime.toISOString(), copies };
}

function keepCopy(memberId: string, projectId: string): void {
  const from = databasePath(memberId, projectId), dir = copiesDir(memberId, projectId);
  if (!existsSync(from)) return;
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  copyFileSync(from, join(dir, `${stamp}.db`));
  keepAuthors(join(dir, `${stamp}.db`), authorsIn(from));
  // The first of a day is what was there before anything was done that day:
  // however many are made after it, they do not push it out.
  const copies = copiesOf(memberId, projectId), days = new Map(copies.map((c) => [c.id.slice(0, 10), c.id]));
  const firsts = new Set([...days.values()].slice(0, DAYS));
  for (const c of copies.slice(LAST)) if (!firsts.has(c.id)) for (const end of [".db", ".authors.json"]) rmSync(join(dir, c.id + end), { force: true });
}

/** Where an action's process writes what the database becomes. */
export function incomingDatabase(memberId: string, projectId: string): string {
  mkdirSync(place(memberId), { recursive: true });
  return join(place(memberId), `.${projectId}.${crypto.randomUUID()}.new`);
}

/** The new one in the place of the present one. A copy is kept of what was
 *  there: before its tables change, and before the first change of a day. */
export function takeDatabase(memberId: string, projectId: string, incoming: string, tablesChanged: boolean, authors: Authors): void {
  // The process wrote it: a link left there would be followed, and let read, at the next run.
  if (!lstatSync(incoming).isFile()) { rmSync(incoming, { force: true, recursive: true }); throw new Error("the action left no database"); }
  const today = copiesOf(memberId, projectId)[0]?.id.startsWith(new Date().toISOString().slice(0, 10));
  // What is someone's alone may come from their mail: erased is erased.
  if (!projectId.endsWith("~own") && (tablesChanged || !today)) keepCopy(memberId, projectId);
  renameSync(incoming, databasePath(memberId, projectId));
  keepAuthors(databasePath(memberId, projectId), authors);
}

/** Back to a copy; what was there is kept as one, so that this too is undone. */
export function restoreDatabase(memberId: string, projectId: string, copy: string): boolean {
  if (!copiesOf(memberId, projectId).some((c) => c.id === copy)) return false;
  const incoming = incomingDatabase(memberId, projectId);
  const from = join(copiesDir(memberId, projectId), `${copy}.db`), authors = authorsIn(from);
  copyFileSync(from, incoming);
  keepCopy(memberId, projectId);
  renameSync(incoming, databasePath(memberId, projectId));
  keepAuthors(databasePath(memberId, projectId), authors);
  return true;
}

/** What file is there now: another one in its place is another database. */
export function databaseMark(path: string): string {
  const s = statSync(path, { throwIfNoEntry: false });
  return s ? `${s.ino}/${s.size}/${s.mtimeMs}` : "";
}
const fingerprint = (path: string) => (existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : "");

/** One worked on apart, back in the place of the one it was copied from
 *  (scripts/project-copy.ts). `was` is the fingerprint of that one: if it is
 *  no longer there, something was kept since, and nothing is replaced. */
export function bringDatabase(memberId: string, projectId: string, from: string, was: string, authors: Authors): "done" | "changed" {
  const at = databasePath(memberId, projectId), incoming = incomingDatabase(memberId, projectId);
  try {
    copyFileSync(from, incoming);
    chmodSync(incoming, 0o600);
    keepCopy(memberId, projectId);
    if (fingerprint(at) !== was) return "changed";
    renameSync(incoming, at);
    keepAuthors(at, authors);
    return "done";
  } finally { rmSync(incoming, { force: true }); }
}

export function dropDatabase(memberId: string, projectId: string): void {
  const at = databasePath(memberId, projectId);
  for (const p of [at, authorsAt(at)]) rmSync(p, { force: true });
  dropTrial(memberId, projectId);
  rmSync(copiesDir(memberId, projectId), { recursive: true, force: true });
}
// One action of a project at a time: two that read the same database and each
// write their own would lose what the first one wrote.
const turns = new Map<string, Promise<unknown>>();
export function inTurn<T>(projectId: string, work: () => Promise<T>): Promise<T> {
  const mine = (turns.get(projectId) ?? Promise.resolve()).then(work, work);
  const settled = mine.then(() => {}, () => {});
  turns.set(projectId, settled);
  settled.then(() => { if (turns.get(projectId) === settled) turns.delete(projectId); });
  return mine;
}
