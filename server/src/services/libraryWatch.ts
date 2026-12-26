// Keeping the index of the libraries in step with the disk. A library on a
// place of its own (`library_places`) is worked in by hand, so it is watched;
// the others are only ever written by the server and are looked at when it
// starts and every hour. A missed event costs a wait until the next look.
import { watch, type FSWatcher } from "node:fs";
import db from "../db";
import { refreshLabels } from "./copies";
import { syncLibrary, whenNoticed, LibraryUnavailable } from "./files";
import { placeOf, PRIVATE } from "./libraryDisk";

const QUIET_MS = 700;
const watchers = new Map<string, FSWatcher>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const running = new Map<string, Promise<void>>();
const waiting = new Set<string>();
/** How long the last look took: a large library is not looked at without end. */
const took = new Map<string, number>();

async function look(ownerId: string): Promise<void> {
  const start = performance.now();
  try {
    const r = await syncLibrary(ownerId);
    if (r.added + r.moved + r.changed + r.missing) console.log(`[files] taken up from the disk: ${r.added} new, ${r.moved} moved, ${r.changed} changed, ${r.missing} gone`);
  } catch (e) {
    console.warn(`[files] ${e instanceof LibraryUnavailable ? "a library's folder is not available: nothing is changed until it is back" : `look failed: ${(e as Error).message}`}`);
  } finally { took.set(ownerId, performance.now() - start); }
  void refreshLabels(ownerId);
}

/** One look at a time for each owner; asked again meanwhile, one more after. */
export function lookNow(ownerId: string): Promise<void> {
  clearTimeout(timers.get(ownerId)); timers.delete(ownerId);
  const now = running.get(ownerId);
  if (now) { waiting.add(ownerId); return now.then(() => running.get(ownerId)); }
  const p = look(ownerId).finally(() => { running.delete(ownerId); if (waiting.delete(ownerId)) void lookNow(ownerId); });
  running.set(ownerId, p);
  return p;
}

function soon(ownerId: string): void {
  if (timers.has(ownerId)) return;
  const t = setTimeout(() => { timers.delete(ownerId); void lookNow(ownerId); }, Math.max(QUIET_MS, 5 * (took.get(ownerId) ?? 0)));
  (t as any).unref?.();
  timers.set(ownerId, t);
}

/** Before a listing or a turn of Maurice's: what was seen to move is taken up. */
export async function upToDate(ownerIds: string[]): Promise<void> {
  await Promise.all(ownerIds.map((o) => (timers.has(o) ? lookNow(o) : running.get(o))));
}

/** Whose libraries a member sees something of. */
export const ownersSeenBy = (memberId: string): string[] =>
  [memberId, ...(db.query(`SELECT DISTINCT owner_id FROM library_shares WHERE member_id = ?`).all(memberId) as { owner_id: string }[]).map((r) => r.owner_id)];

function watchPlace(ownerId: string, dir: string): void {
  if (watchers.has(ownerId)) return;
  try {
    const w = watch(dir, { recursive: true, persistent: false });
    w.on("change", (_e, name) => { if (!String(name ?? "").startsWith(PRIVATE)) soon(ownerId); });
    w.on("error", () => { w.close(); watchers.delete(ownerId); });
    watchers.set(ownerId, w);
  } catch (e) { console.warn(`[files] cannot watch a library: ${(e as Error).message}`); }
}

/** Look at every library in use, and watch those on a place of their own. */
export async function lookAtAll(): Promise<void> {
  const owners = db.query(
    `SELECT user_id AS id FROM files UNION SELECT user_id FROM folders UNION SELECT member_id FROM library_places`).all() as { id: string }[];
  for (const { id } of owners) {
    const place = placeOf(id);
    if (place) watchPlace(id, place);
    await lookNow(id);
  }
}

export const startLibraryWatch = () => { whenNoticed(soon); void lookAtAll(); };
