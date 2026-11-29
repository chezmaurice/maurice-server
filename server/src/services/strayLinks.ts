/**
 * Links in a member's folder that lead out of it.
 *
 * The server reads a garden by walking its folders, in many places, and a
 * walk reads what it finds: a link named like a note is read as a note. The
 * checks on a path a client gives (lib/pathInside.ts) do not cover those
 * walks. What keeps them safe is that nothing a member can do puts a link in
 * a garden — a push is refused, an upload writes a plain file, a member's
 * archive is restored without its links (test/stray-links.test.ts). This is
 * the net under that: shortly after it starts, and once a day, the server
 * looks for links that lead out of the folder they are in and says so — in
 * its log and in the detailed health — so that a link put there some other
 * way (a household archive restored by the operator, a tool writing on the
 * disk) is seen rather than silently followed.
 *
 * It reports; it removes nothing. At home a link may be the owner's own doing.
 */
import fs from "node:fs";
import path from "node:path";
import { staysInside } from "../../lib/pathInside";
import { gardensRoot } from "./gardensRoot";

export type LinksOut = { at: string; gardens: number; links: number; examples: string[] };

const SKIP = new Set([".git", "node_modules"]);
const MAX_EXAMPLES = 5;
/** Enough for the largest garden; a garden past it is reported as far as it was read. */
const MAX_ENTRIES = 400_000;

/** The links under `root` — one member's folder — whose target, links followed, is not inside it. Paths relative to `root`. */
export function linksLeadingOut(root: string): string[] {
  const out: string[] = [];
  let seen = 0;
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (++seen > MAX_ENTRIES) return;
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        // Not followed either way: a link that stays inside is someone else's turn in the walk.
        if (!staysInside(root, full)) out.push(path.relative(root, full));
      } else if (e.isDirectory() && !SKIP.has(e.name)) {
        walk(full);
      }
    }
  };
  walk(root);
  return out;
}

let last: LinksOut | null = null;

/** Every member's folder under the gardens' root. Kept for the health report; never throws. */
export function sweepGardenLinks(now = new Date()): LinksOut {
  const result: LinksOut = { at: now.toISOString(), gardens: 0, links: 0, examples: [] };
  let members: fs.Dirent[] = [];
  try { members = fs.readdirSync(gardensRoot(), { withFileTypes: true }); } catch { /* no gardens yet */ }
  for (const m of members) {
    if (!m.isDirectory() || m.name.startsWith(".")) continue;
    result.gardens++;
    for (const rel of linksLeadingOut(path.join(gardensRoot(), m.name))) {
      result.links++;
      if (result.examples.length < MAX_EXAMPLES) result.examples.push(`${m.name}/${rel}`);
    }
  }
  last = result;
  return result;
}

/** What the last sweep found; null before the first one. */
export function gardenLinksOut(): LinksOut | null {
  return last;
}

/** A first look a few seconds after the start, then once a day. */
export function scheduleGardenLinkSweep(): void {
  const run = () => {
    try {
      const r = sweepGardenLinks();
      if (r.links) {
        console.error(`[gardens] ${r.links} link(s) lead out of a member's folder and are read as if they were theirs: ${r.examples.join(", ")}${r.links > r.examples.length ? ", …" : ""}`);
      }
    } catch (err) {
      console.error("[gardens] the link sweep failed:", (err as Error).message);
    }
  };
  setTimeout(run, 8000).unref?.();
  setInterval(run, 86_400_000).unref?.();
}
