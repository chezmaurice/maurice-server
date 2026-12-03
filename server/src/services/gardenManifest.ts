import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gardensRoot } from "./gardensRoot";

/**
 * The household's gardens, from gardens.json: the members with a /g/ base.
 *
 * Read again whenever the file changes. It used to be read once at start-up,
 * so a garden provisioned while the server ran (provision-member.ts writes the
 * manifest) answered "Site not available" until the next restart. A stat per
 * call is cheap; the parse happens only when the file's mtime or size moves.
 */
let cache: { path: string; stamp: string; members: Set<string> } | null = null;

export function gardenMembers(): Set<string> {
  const path = join(gardensRoot(), "gardens.json");
  let stamp: string;
  try {
    const st = statSync(path);
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch (err) {
    // No manifest is the ordinary state of a household where no member has a
    // garden yet (provision-member.ts writes it with the first one).
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error("[gardens] could not read gardens.json:", (err as Error).message);
    }
    cache = null;
    return new Set<string>();
  }
  if (cache && cache.path === path && cache.stamp === stamp) return cache.members;
  try {
    const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, { base?: string }>;
    const members = new Set(
      Object.entries(manifest)
        .filter(([, cfg]) => cfg?.base?.startsWith("/g/"))
        .map(([member]) => member),
    );
    cache = { path, stamp, members };
    return members;
  } catch (err) {
    // Unreadable or not JSON — possibly caught mid-write. Keep the last good
    // set rather than shutting every garden; the next change is read again.
    console.error("[gardens] could not load gardens.json:", (err as Error).message);
    return cache?.path === path ? cache.members : new Set<string>();
  }
}
