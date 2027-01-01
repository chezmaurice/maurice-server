/**
 * A change to a project's actions that someone made apart and asks its owner to
 * take (1 January 2027, docs/terminal.md). Nothing of it is in the project, and
 * none of it runs, until its owner says so: they read what changes, may try it
 * as they try their own (on a copy of the database, no file written), and then
 * publish it, which is the only way in.
 *
 * One waits at a time from each person: another takes its place, under another
 * id, so that what was looked at is what is published.
 */
import db from "../db";
import { allActions, build, publishNow, toPublish, type Action } from "./actions";
import { dropTrial } from "./actions/database";
import { cleanName, createFolder, deleteFile, deleteFolder, replaceContent, saveFile } from "./files";
import { lineDiff, type Line } from "./lineDiff";
import { nameToOwner } from "./projectMembers";
import type { Project } from "./projects";
import { setDeveloping } from "./projectVersions";
import { heldActions, PART, sha, SOURCE, type Held } from "./workshop";

const MOST = 60, WHOLE = 4 << 20, KEPT = 20;
type Files = Record<string, string>;
/** `files` null: the action is taken away. `was`: what it was made from, by the fingerprint of each file. */
interface Part { folder: string; was: Files; files: Files | null }
interface Row { id: string; project_id: string; member_id: string; note: string; actions_json: string; state: "waiting" | "published" | "refused"; answer: string; created_at: string; decided_at: string | null }

const rowOf = (projectId: string, id: string) => db.query(`SELECT * FROM project_proposals WHERE id = ? AND project_id = ?`).get(id, projectId) as Row | null;
const partsOf = (r: Row) => JSON.parse(r.actions_json) as Part[];
const marks = (h?: Held): Files => Object.fromEntries([...(h?.files ?? [])].map(([n, f]) => [n, sha(f.text)]));
const same = (a: Files, b: Files) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
const isFiles = (v: unknown): v is Files => !!v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "string");
const sourcesOf = (files: Files) => new Map(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)));

/** Why it cannot be taken, in a word and the action it is about; or its id. */
export function propose(project: Project, memberId: string, note: unknown, actions: unknown): { id: string } | { error: "invalid" | "changed" | "nothing" | "too_large"; about?: string } {
  if (!project.folder || project.state !== "active" || !Array.isArray(actions) || !actions.length || actions.length > MOST) return { error: "invalid" };
  const held = heldActions(project).actions, parts: Part[] = [];
  let size = 0;
  for (const a of actions) {
    const folder = typeof a?.folder === "string" ? a.folder.normalize("NFC") : "";
    if (!folder || cleanName(folder) !== folder || folder.startsWith(".") || parts.some((p) => p.folder === folder) || !isFiles(a.was ?? {}) || (a.files !== null && !isFiles(a.files))) return { error: "invalid", about: folder };
    const now = held.get(folder), was: Files = a.was ?? {}, files: Files | null = a.files;
    if (!same(marks(now), was)) return { error: "changed", about: folder };
    if (files) {
      for (const [n, text] of Object.entries(files)) {
        if (!PART.test(n) || cleanName(n) !== n) return { error: "invalid", about: folder };
        const b = Buffer.byteLength(text);
        if (b > SOURCE || (size += b) > WHOLE) return { error: "too_large", about: folder };
      }
      if (!build("-", folder, sourcesOf(files))) return { error: "invalid", about: folder };
      if (now && same(marks(now), Object.fromEntries(Object.entries(files).map(([n, t]) => [n, sha(t)])))) continue;
    } else if (!now) continue;
    parts.push({ folder, was, files });
  }
  if (!parts.length) return { error: "nothing" };
  const id = crypto.randomUUID(), words = String(note ?? "").trim().slice(0, 1_000);
  db.transaction(() => {
    db.run(`DELETE FROM project_proposals WHERE project_id = ? AND member_id = ? AND state = 'waiting'`, [project.id, memberId]);
    db.run(`INSERT INTO project_proposals (id, project_id, member_id, note, actions_json) VALUES (?, ?, ?, ?, ?)`, [id, project.id, memberId, words, JSON.stringify(parts)]);
    db.run(`DELETE FROM project_proposals WHERE project_id = ?1 AND state != 'waiting' AND id NOT IN (SELECT id FROM project_proposals WHERE project_id = ?1 AND state != 'waiting' ORDER BY decided_at DESC LIMIT ${KEPT})`, [project.id]);
  })();
  return { id };
}

export interface Proposed { id: string; by: { id: string; name: string }; note: string; state: Row["state"]; answer: string; created_at: string; decided_at: string | null; actions: string[] }
const shown = (r: Row, project: Project): Proposed => ({ id: r.id, by: { id: r.member_id, name: nameToOwner(project.owner.id, r.member_id) }, note: r.note, state: r.state, answer: r.answer, created_at: r.created_at, decided_at: r.decided_at, actions: partsOf(r).map((p) => p.folder) });
/** To its owner those that wait for them; to anybody else their own. */
export function proposalsOf(project: Project, memberId: string): Proposed[] {
  const rows = project.mine
    ? db.query(`SELECT * FROM project_proposals WHERE project_id = ? AND state = 'waiting' ORDER BY created_at, id`).all(project.id)
    : db.query(`SELECT * FROM project_proposals WHERE project_id = ? AND member_id = ? ORDER BY state = 'waiting' DESC, decided_at DESC LIMIT 5`).all(project.id, memberId);
  return (rows as Row[]).map((r) => shown(r, project));
}
export const authorOf = (projectId: string, id: string): string | null => rowOf(projectId, id)?.member_id ?? null;

export interface Seen extends Proposed {
  changes: { folder: string; title: string; kind: "new" | "changed" | "removed";
    /** The project's own changed since it was made: it cannot be published as it is. */
    stale: boolean;
    /** What it would read of its owner's notes, and the hour it would like to run at. */
    notes: string[]; notes_new: string[]; schedule: string | null;
    files: { name: string; plus: number; minus: number; lines: Line[] }[] }[];
  /** What its owner has not published yet, and would be with it. */
  also: string[]; also_hash: string;
}
/** All there is to see of it, to its owner. */
export function seeProposal(project: Project, id: string): Seen | null {
  const r = project.mine ? rowOf(project.id, id) : null;
  if (!r || r.state !== "waiting") return null;
  const held = heldActions(project).actions, drafts = toPublish(project.owner.id, project);
  const changes = partsOf(r).map((p): Seen["changes"][number] => {
    const now = held.get(p.folder), old: Files = Object.fromEntries([...(now?.files ?? [])].map(([n, f]) => [n, f.text]));
    const a = p.files && build("-", p.folder, sourcesOf(p.files)), before = now && build("-", p.folder, sourcesOf(old));
    const names = [...new Set([...Object.keys(old), ...Object.keys(p.files ?? {})])].filter((n) => old[n] !== p.files?.[n]).sort();
    return { folder: p.folder, title: a?.title ?? before?.title ?? p.folder, kind: !p.files ? "removed" : now ? "changed" : "new", stale: !same(marks(now), p.was),
      notes: a?.notes ?? [], notes_new: (a?.notes ?? []).filter((n) => !before?.notes.includes(n)), schedule: a?.schedule ?? null,
      files: names.map((name) => ({ name, ...lineDiff(old[name] ?? "", p.files?.[name] ?? "") })) };
  });
  return { ...shown(r, project), changes, also: drafts ? [...drafts.added, ...drafts.changed, ...drafts.removed] : [], also_hash: drafts?.hash ?? "" };
}

// ── Trying it ───────────────────────────────────────────────────

/** The one its owner is trying, or null. */
export const tryingOf = (projectId: string): string | null =>
  (db.query(`SELECT p.dev_proposal AS id FROM projects p JOIN project_proposals x ON x.id = p.dev_proposal AND x.state = 'waiting' WHERE p.id = ? AND p.dev_until > datetime('now')`).get(projectId) as { id: string } | null)?.id ?? null;
/** From a fresh copy of the database each time. False when it no longer waits. */
export function tryProposal(project: Project, id: string, on: boolean): boolean {
  const r = project.mine ? rowOf(project.id, id) : null;
  if (!r || r.state !== "waiting") return false;
  if (!on && tryingOf(project.id) !== id) return true;
  setDeveloping(project.owner.id, project.id, on, on ? id : null);
  return true;
}
/** The project's actions as they would be with it. */
export function withProposal(live: Action[], projectId: string, id: string): Action[] {
  const r = rowOf(projectId, id);
  if (!r) return [];
  const parts = new Map(partsOf(r).map((p) => [p.folder, p])), there = new Map(live.map((a) => [a.folder.normalize("NFC"), a.id]));
  return [...live.filter((a) => !parts.has(a.folder.normalize("NFC"))),
    ...[...parts.values()].flatMap((p) => (p.files && build(there.get(p.folder) ?? `proposed:${p.folder}`, p.folder, sourcesOf(p.files))) || [])];
}

// ── The owner's answer ──────────────────────────────────────────

const decide = (project: Project, id: string, state: "published" | "refused", answer: string) => {
  if (tryingOf(project.id) === id) setDeveloping(project.owner.id, project.id, false);
  db.run(`UPDATE project_proposals SET state = ?, answer = ?, decided_at = strftime('%Y-%m-%d %H:%M:%f', 'now') WHERE id = ?`, [state, answer, id]);
};
export function refuse(project: Project, id: string, why: unknown): boolean {
  if (!project.mine || rowOf(project.id, id)?.state !== "waiting") return false;
  decide(project, id, "refused", String(why ?? "").trim().slice(0, 1_000));
  return true;
}
/** Its author takes it back. */
export const withdraw = (projectId: string, memberId: string, id: string): boolean =>
  db.run(`DELETE FROM project_proposals WHERE id = ? AND project_id = ? AND member_id = ? AND state = 'waiting'`, [id, projectId, memberId]).changes > 0;

/** Into the project's folder, as its owner would put it there, and published.
 *  `alsoHash`: what else they were shown would go with it. All of it in one
 *  go, nothing being waited for between what is checked and what is written. */
export function publishProposal(project: Project, id: string, alsoHash: string, note: string): number | "gone" | "changed" | "too_large" | "failed" {
  const r = project.mine ? rowOf(project.id, id) : null, me = project.owner.id;
  if (!r || r.state !== "waiting" || !project.folder) return "gone";
  const { at, actions: held } = heldActions(project), parts = partsOf(r);
  if ((toPublish(me, project)?.hash ?? "") !== alsoHash || parts.some((p) => !same(marks(held.get(p.folder)), p.was))) return "changed";
  const weighs = withProposal(allActions(me, project), project.id, id).reduce((n, a) => n + [...a.sources.values()].reduce((m, t) => m + Buffer.byteLength(t), 0), 0);
  if (weighs > 7 << 20) return "too_large";
  const root = at ?? createFolder(me, project.folder.id, "Actions")?.id;
  if (!root) return "failed";
  for (const p of parts) {
    const now = held.get(p.folder);
    if (!p.files) { if (now && !deleteFolder(me, now.folderId)) return "failed"; continue; }
    const made = now ? null : createFolder(me, root, p.folder), to = now?.folderId ?? made?.id;
    if (!to) return "failed";
    for (const [n, f] of now?.files ?? []) if (!(n in p.files) && !deleteFile(me, f.id)) return "failed";
    for (const [n, text] of Object.entries(p.files)) {
      const was = now?.files.get(n), b = Buffer.from(text);
      if (was ? !replaceContent(me, was.id, b).ok : !saveFile(me, to, n, b)) return "failed";
    }
  }
  const waits = toPublish(me, project);
  const n = waits ? publishNow(me, project, waits.hash, note) : 0;
  if (typeof n === "string") return n === "changed" ? "failed" : n;
  decide(project, id, "published", "");
  dropTrial(me, project.id);
  return n;
}
