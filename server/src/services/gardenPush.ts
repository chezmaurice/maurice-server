/**
 * After a push into a member's notes (3 December 2026): what the server does
 * once git has moved the branch and the files.
 *
 *   - the changed notes go to the corpus, the deleted ones leave it — the
 *     gateway's watcher is off, so nothing else would tell it before the night;
 *   - a garden with a remote of its own (the home's bare repositories) gets
 *     the push forwarded, as every write by Maurice already is.
 *
 * The web pages need nothing: they read the files on each request, and the
 * live reload of an open page follows the files on disk.
 */

import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { indexGardenPaths, unindexGardenPath } from "../../data-api/services/gardenIndex";

/** The corpus calls, replaceable by a test (the real ones go to the gateway). */
let index = { write: indexGardenPaths, remove: unindexGardenPath };
export function setPushIndexer(next: typeof index): void { index = next; }

export function headOf(root: string): string | null {
  const r = spawnSync("git", ["rev-parse", "--verify", "--quiet", "HEAD"], { cwd: root, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** What changed between two commits: paths relative to `root`. */
export function changedBetween(root: string, from: string, to: string): { written: string[]; deleted: string[] } {
  const r = spawnSync("git", ["diff", "--name-status", "-z", "--no-renames", from, to], { cwd: root, encoding: "utf8" });
  const parts = (r.stdout ?? "").split("\0");
  const written: string[] = [];
  const deleted: string[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (!parts[i]) break;
    (parts[i][0] === "D" ? deleted : written).push(parts[i + 1]);
  }
  return { written, deleted };
}

export function afterGardenPush(memberId: string, member: string, root: string, before: string | null): void {
  const after = headOf(root);
  if (!before || !after || before === after) return;
  const { written, deleted } = changedBetween(root, before, after);
  console.log(`[git] ${member}: push received ${before.slice(0, 7)}..${after.slice(0, 7)}, ${written.length} written, ${deleted.length} deleted`);
  index.write(memberId, written.map((p) => join(root, p)));
  for (const p of deleted) if (/\.(md|mdx|frag)$/.test(p)) index.remove(memberId, join(root, p));
  const remote = spawnSync("git", ["remote"], { cwd: root, encoding: "utf8" });
  if (remote.status === 0 && remote.stdout.trim()) {
    Bun.spawn(["git", "push", "--quiet"], { cwd: root, stdout: "ignore", stderr: "pipe" }).exited.then((code) => {
      if (code !== 0) console.warn(`[git] ${member}: forwarding the push to the notes' remote failed (${code})`);
    });
  }
}
