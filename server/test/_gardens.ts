import fs from "node:fs";
import path from "node:path";

/**
 * Name members in the gardens manifest of `root`, as provision-member.ts does:
 * entries carry a web_path only for a member whose garden the household serves.
 */
export function serveGardens(root: string, ...usernames: string[]): void {
  const file = path.join(root, "gardens.json");
  const manifest = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  for (const u of usernames) manifest[u] = { base: `/g/${u}` };
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(manifest));
}
