import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import db from "../db";
import { autoCommit, gardenFor, parseFiche, type GardenRef } from "../../data-api/services/gardenFiche";
import { corpusCall } from "./mcpClient";
import { invalidateNotes } from "./composer/notes";
import { listUsers } from "./users";

// Where the mail's notes live (14 December 2026).
//
// The documents pass (services/mailDocuments.ts) writes one digest per thread
// and a hub that lists them. Until this date they went to
// `notes/<locale>/`, among the notes the member writes: on the owner's garden
// 555 of 719 notes were the mail's. They now have a folder of their own,
// `mail/<locale>/<slug>.md` — a sibling of `notes/` and `people/` — and a
// page of their own on the web, `/mail/<slug>`, which only the garden's owner
// is served: nothing under `mail/` is published, shared or listed among the
// notes. The fiches of people stay in `people/`.
//
// A slug is still unique across `notes/` and `mail/` (freeSlug looks in
// both): a `[[wiki-link]]` resolves by file name anywhere in the garden.
//
// `migrateMailNotes` moves what an earlier version wrote. It is idempotent
// and cheap when there is nothing to move; it runs for every member shortly
// after the server starts and before each documents pass.

export const MAIL_DIR = "mail";

export function mailNoteFile(garden: GardenRef, locale: string, slug: string): string {
  return path.join(garden.root, MAIL_DIR, locale, `${slug}.md`);
}

export function mailNoteWebPath(username: string, locale: string, slug: string): string {
  return `/g/${username}${locale === "en" ? "" : `/${locale}`}/${MAIL_DIR}/${slug}`;
}

function localeDirs(root: string): Array<{ locale: string; dir: string }> {
  let names: fs.Dirent[];
  try {
    names = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return names.filter((d) => d.isDirectory()).map((d) => ({ locale: d.name, dir: path.join(root, d.name) }));
}

function markdownIn(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

const isMailNote = (file: string): boolean => {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return false;
  }
  return text.includes("origin: mail") && parseFiche(text)?.frontmatter.meta?.origin === "mail";
};

/** Every note the mail pass wrote in a garden: those in `mail/`, and any
 *  still in `notes/` that the migration has not moved yet. */
export function mailNoteFiles(garden: GardenRef): string[] {
  const out: string[] = [];
  for (const root of [MAIL_DIR, "notes"]) {
    for (const { dir } of localeDirs(path.join(garden.root, root))) out.push(...markdownIn(dir).filter(isMailNote));
  }
  return out;
}

/** The hub of a garden's mail — the note that lists the fiches and the
 *  digests — or null when the pass has not written one (or it was thrown
 *  away). */
export function mailHub(garden: GardenRef): { slug: string; locale: string; title: string; file: string } | null {
  for (const { locale, dir } of localeDirs(path.join(garden.root, MAIL_DIR))) {
    for (const file of markdownIn(dir)) {
      let text: string;
      try {
        text = fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
      if (!/^\s+kind:\s*hub\s*$/m.test(text)) continue;
      const p = parseFiche(text);
      if (p?.frontmatter.meta?.origin !== "mail" || p.frontmatter.meta?.kind !== "hub") continue;
      const slug = path.basename(file, ".md");
      return { slug, locale, title: String(p.frontmatter.title ?? slug), file };
    }
  }
  return null;
}

/** The paths of a list that git tracks in the garden's repo — all of them
 *  when the garden is not a repo (autoCommit then does nothing anyway). */
export function trackedPaths(garden: GardenRef, paths: string[]): string[] {
  if (!paths.length) return [];
  const known = new Set<string>();
  // In batches: several hundred paths on one command line is too long for
  // some systems.
  for (let i = 0; i < paths.length; i += 200) {
    const r = spawnSync("git", ["ls-files", "-z", "--", ...paths.slice(i, i + 200)], { cwd: garden.root });
    if (r.status !== 0) return paths;
    for (const p of String(r.stdout).split("\0").filter(Boolean)) known.add(path.resolve(garden.root, p));
  }
  return paths.filter((p) => known.has(path.resolve(p)));
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out;
}

/** The garden-relative paths the domains keep (`domain_mail.path`, a
 *  proposal's `mail_json`), rewritten for the notes that moved. */
function rewriteDomainPaths(memberId: string, moved: Map<string, string>): void {
  const up = db.prepare(`UPDATE OR IGNORE domain_mail SET path = ? WHERE member_id = ? AND path = ?`);
  const drop = db.prepare(`DELETE FROM domain_mail WHERE member_id = ? AND path = ?`);
  for (const [from, to] of moved) {
    up.run(to, memberId, from);
    // A row the update could not move already had its twin under the new path.
    drop.run(memberId, from);
  }
  const rows = db.query(`SELECT id, mail_json FROM domain_proposals WHERE member_id = ? AND mail_json LIKE '%notes/%'`).all(memberId) as Array<{ id: string; mail_json: string }>;
  for (const r of rows) {
    let list: unknown;
    try {
      list = JSON.parse(r.mail_json);
    } catch {
      continue;
    }
    if (!Array.isArray(list)) continue;
    const next = list.map((p) => (typeof p === "string" ? moved.get(p) ?? p : p));
    if (next.some((p, i) => p !== list[i])) db.run(`UPDATE domain_proposals SET mail_json = ? WHERE id = ?`, [JSON.stringify(next), r.id]);
  }
}

/** Move the mail's notes an earlier version left in `notes/` to `mail/`:
 *  the files (and a note's own folder of fragments, if it has one), in one
 *  commit; the paths the domains keep; the corpus, told in the background.
 *  Returns how many moved. */
export function migrateMailNotes(memberId: string): number {
  const garden = gardenFor(memberId);
  if (!garden) return 0;
  const gone: string[] = [];
  const there: string[] = [];
  const moved = new Map<string, string>();
  const rel = (f: string) => path.relative(garden.root, f).split(path.sep).join("/");
  for (const { locale, dir } of localeDirs(path.join(garden.root, "notes"))) {
    for (const file of markdownIn(dir)) {
      if (!isMailNote(file)) continue;
      const slug = path.basename(file, ".md");
      const dest = mailNoteFile(garden, locale, slug);
      if (fs.existsSync(dest)) {
        console.warn(`[mail] ${garden.username}: ${rel(file)} not moved, ${rel(dest)} exists`);
        continue;
      }
      try {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.renameSync(file, dest);
      } catch (err) {
        console.warn(`[mail] ${garden.username}: could not move ${rel(file)}: ${(err as Error).message}`);
        continue;
      }
      gone.push(file);
      there.push(dest);
      moved.set(rel(file), rel(dest));
      // What hangs off the note (fragments) follows it.
      const own = path.join(dir, slug);
      const ownDest = path.join(path.dirname(dest), slug);
      try {
        if (fs.statSync(own).isDirectory() && !fs.existsSync(ownDest)) {
          const before = filesUnder(own);
          fs.renameSync(own, ownDest);
          gone.push(...before);
          there.push(...filesUnder(ownDest));
        }
      } catch {
        // No folder of its own: the usual case.
      }
    }
  }
  if (!moved.size) return 0;
  try {
    autoCommit(garden, [...gone, ...there], `Mail notes moved to ${MAIL_DIR}/: ${moved.size} note(s)`, { only: true });
  } catch (err) {
    console.warn(`[mail] ${garden.username}: the move was not committed: ${(err as Error).message}`);
  }
  try {
    rewriteDomainPaths(memberId, moved);
  } catch (err) {
    console.warn(`[mail] ${garden.username}: the domains' paths were not rewritten: ${(err as Error).message}`);
  }
  invalidateNotes(memberId);
  void followInCorpus(memberId, garden.username);
  console.log(`[mail] ${garden.username}: ${moved.size} mail note(s) moved from notes/ to ${MAIL_DIR}/`);
  return moved.size;
}

/** The corpus after a move: one walk of the cards' source, which embeds the
 *  notes under their new path (a file it already holds is skipped by its
 *  hash), then a prune of the member's store, which drops the old ones. Two
 *  calls, one after the other: a push per file — more than a thousand at once
 *  on the owner's garden, 14 December 2026 — closed the gateway's door on most
 *  of them. What fails here the night's reconciliation does again
 *  (services/corpusNightly.ts). */
async function followInCorpus(memberId: string, username: string): Promise<void> {
  try {
    const w = await corpusCall(memberId, "reindex", { sources: ["garden-cards"] });
    if (w?.error || w?.raw) throw new Error(String(w.error ?? w.raw));
    const p = await corpusCall(memberId, "prune", {});
    if (p?.error || p?.raw) throw new Error(String(p.error ?? p.raw));
    console.log(`[mail] ${username}: the corpus followed the move (${Number(w?.indexed ?? 0)} file(s) indexed, ${Number(p?.removed ?? 0)} stale entr${Number(p?.removed ?? 0) === 1 ? "y" : "ies"} pruned)`);
  } catch (err) {
    console.warn(`[mail] ${username}: the corpus did not follow the move, the night's reconciliation will: ${(err as Error).message}`);
  }
}

/** The migration for every member of the household. Never throws. */
export function migrateAllMailNotes(): number {
  let n = 0;
  for (const u of listUsers()) {
    try {
      n += migrateMailNotes(u.id);
    } catch (err) {
      console.warn(`[mail] migration for ${u.id} failed: ${(err as Error).message}`);
    }
  }
  return n;
}
