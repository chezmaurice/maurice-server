/**
 * Where a path really is, and whether that is inside a directory.
 *
 * Comparing the text of two paths says where a path claims to be. A link
 * placed in a member's folder — by a push of their notes, by anything that
 * writes files without going through the server — makes a path that reads as
 * inside the folder and leads out of it. Every check that a client-given path
 * stays in a member's folder therefore follows the links first.
 */
import fs from "node:fs";
import path from "node:path";

/** A place no directory contains: what a link to nowhere resolves to. */
const NOWHERE = "\0nowhere";

/** The real location of a path that may not exist yet: links are followed on
 *  the part that exists, and the rest is appended as written. A link whose
 *  target is missing leads nowhere, rather than "inside, to be created". */
export function realLocation(target: string): string {
  let current = path.resolve(target);
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...rest);
    } catch {
      try { if (fs.lstatSync(current).isSymbolicLink()) return NOWHERE; } catch { /* not there at all */ }
    }
    const up = path.dirname(current);
    if (up === current) return path.resolve(target);
    rest.unshift(path.basename(current));
    current = up;
  }
}

/** Is `target`, links followed, strictly inside `root`, links followed? */
export function staysInside(root: string, target: string): boolean {
  const real = realLocation(target);
  return real !== NOWHERE && real.startsWith(realLocation(root) + path.sep);
}
