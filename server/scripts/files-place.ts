/**
 * Where a member's library is on this machine. For the person who runs it: no
 * route does this, as it names a folder of the disk.
 *
 *   bun scripts/files-place.ts                      who has a place of their own
 *   bun scripts/files-place.ts <username> <folder>  put their library there
 *
 * Stop the server first (scripts/service.sh stop api) and bring it back with
 * `scripts/service.sh install api`. The folder may be new,
 * or hold documents already: they are left as they are and become part of the
 * library when the server next starts, beside what the library held. From then
 * on it is worked in from both sides, the apps' and the disk's.
 *
 * Not in Documents, on the Desktop or in iCloud Drive: macOS keeps background
 * services out of the first two, and the third takes files off the disk.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import db, { dataDir } from "../src/db";
import { gardensRoot } from "../src/services/gardensRoot";
import { settle } from "../src/services/files";
import { forgetRoot, freeName, isIn, moveOnDisk, openRoot, placeOf, PRIVATE, rootOf } from "../src/services/libraryDisk";

const fail = (m: string): never => { console.error(m); process.exit(1); };
const [username, folder] = process.argv.slice(2);

if (!username) {
  for (const r of db.query(`SELECT u.username, p.dir FROM library_places p JOIN users u ON u.id = p.member_id`).all() as { username: string; dir: string }[]) console.log(`${r.username}\t${r.dir}`);
  process.exit(0);
}
if (!folder) fail("usage: files-place.ts <username> <folder>");
const user = (db.query(`SELECT id FROM users WHERE username = ?`).get(username) as { id: string } | null) ?? fail(`no member called ${username}`);
const dir = resolve(folder!);

const port = process.env.PORT ?? "3001";
if (await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2000) }).then(() => true, () => false)) fail(`a server answers on port ${port}: stop it first`);
for (const away of [dataDir, gardensRoot(), ...["Documents", "Desktop", "Library"].map((d) => join(homedir(), d))]) if (isIn(dir, away) || (isIn(away, dir))) fail(`${dir} cannot be used: it holds, or is in, ${away}`);
for (const p of db.query(`SELECT dir FROM library_places WHERE member_id != ?`).all(user.id) as { dir: string }[]) if (isIn(dir, p.dir) || isIn(p.dir, dir)) fail(`${dir} meets another member's library`);
if (existsSync(dir) && !statSync(dir).isDirectory()) fail(`${dir} is not a folder`);
if (existsSync(join(dir, PRIVATE))) fail(`${dir} is a library already`);

settle(user.id);
const from = rootOf(user.id);
if (from === dir || isIn(dir, from) || isIn(from, dir)) fail(`the library is at ${from}`);
openRoot(dir, user.id);
// Names free where they are going: the rows follow what is renamed.
for (const name of readdirSync(from)) {
  if (name === PRIVATE) continue;
  const free = freeName(dir, name);
  moveOnDisk(join(from, name), join(dir, free));
  if (free !== name) for (const [t, up] of [["folders", "parent_id"], ["files", "folder_id"]]) db.run(`UPDATE ${t} SET name = ? WHERE user_id = ? AND ${up} IS NULL AND name = ? AND trashed_at IS NULL`, [free, user.id, name]);
}
for (const name of ["trash", "versions"]) if (existsSync(join(from, PRIVATE, name))) moveOnDisk(join(from, PRIVATE, name), join(dir, PRIVATE, name));
db.run(`INSERT INTO library_places (member_id, dir) VALUES (?1, ?2) ON CONFLICT (member_id) DO UPDATE SET dir = ?2`, [user.id, dir]);
forgetRoot(user.id);
console.log(`${username}'s library is now at ${placeOf(user.id)}. Start the server again.`);
