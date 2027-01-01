// What a project is, as its owner published it (28 December 2026): its actions
// with all they are made of, and what is written for whoever works on it, kept
// here under a number. That is what runs, not the files in the folder: these
// may change at any moment, and wait for the next version to be used.
//
// Publishing is the owner's yes, given to a hash of the whole. The people a
// project is shared with each give theirs, to a version whole too; until they
// do, none of its actions runs for them. Not the former version meanwhile: two
// programs of different ages over one database would damage it.
//
// While developing, and for a few hours, the owner's own turns run the files as
// they are. Nobody else's do, and in a project shared with others that is over
// a copy of its database (actions/index.ts).
import { createHash } from "node:crypto";
import db from "../db";
import type { Action } from "./actions";
import { dropTrial } from "./actions/database";
import { isShared } from "./projectMembers";
import type { Project } from "./projects";

const HOURS = 4, SIZE = 8 << 20, KEPT = 20;

type Frozen = { id: string; folder: string; sources: [name: string, text: string][] };
export interface Version { number: number; hash: string; note: string; name: string; goal: string; instructions: string; published_at: string; actions: Action[] }
interface Row { number: number; hash: string; note: string; name: string; goal: string; instructions: string; published_at: string; actions_json: string }
/** Made of its files again: what an action is said to be is read from them (actions/index.ts). */
type Build = (id: string, folder: string, sources: Map<string, string>) => Action | null;
const read = (r: Row | null, build: Build): Version | null => {
  if (!r) return null;
  const { actions_json, ...rest } = r;
  return { ...rest, actions: (JSON.parse(actions_json) as Frozen[]).flatMap((a) => build(a.id, a.folder, new Map(a.sources)) ?? []) };
};
export const latest = (projectId: string, build: Build): Version | null =>
  read(db.query(`SELECT * FROM project_versions WHERE project_id = ? ORDER BY number DESC LIMIT 1`).get(projectId) as Row | null, build);
const numbered = (projectId: string, n: number | null, build: Build): Version | null =>
  n === null ? null : read(db.query(`SELECT * FROM project_versions WHERE project_id = ? AND number = ?`).get(projectId, n) as Row | null, build);

/** What the server itself sees between two states, whatever the owner says of it. */
export interface Difference { added: string[]; changed: string[]; removed: string[]; instructions: boolean; renamed: boolean }
type State = { name: string; goal: string; instructions: string; actions: Action[] };
export function between(was: State | null, now: State): Difference {
  const before = new Map((was?.actions ?? []).map((a) => [a.id, a])), after = new Set(now.actions.map((a) => a.id));
  return {
    added: now.actions.filter((a) => !before.has(a.id)).map((a) => a.title),
    changed: now.actions.filter((a) => before.has(a.id) && before.get(a.id)!.hash !== a.hash).map((a) => a.title),
    removed: [...before.values()].filter((a) => !after.has(a.id)).map((a) => a.title),
    instructions: was ? was.goal !== now.goal || was.instructions !== now.instructions : !!(now.goal || now.instructions),
    renamed: !!was && was.name !== now.name,
  };
}
const any = (d: Difference) => d.added.length + d.changed.length + d.removed.length > 0 || d.instructions || d.renamed;
const hashOf = (s: State) => createHash("sha256").update(JSON.stringify([s.name, s.goal, s.instructions, s.actions.map((a) => [a.id, a.hash]).sort()])).digest("hex");

/** What the owner would publish now, and what it changes; null when nothing
 *  does. Words alone wait for nothing in a project that is theirs only. */
export function pending(project: Project, live: Action[], build: Build): (Difference & { hash: string }) | null {
  const now = { name: project.name, goal: project.goal, instructions: project.instructions, actions: live }, d = between(latest(project.id, build), now);
  if (!isShared(project.id)) d.instructions = d.renamed = false;
  return any(d) ? { ...d, hash: hashOf(now) } : null;
}

/** False when it is no longer what they were shown. */
export function publish(project: Project, live: Action[], hash: string, note: string): number | "changed" | "too_large" {
  const now = { name: project.name, goal: project.goal, instructions: project.instructions, actions: live };
  if (hashOf(now) !== hash) return "changed";
  const json = JSON.stringify(live.map((a): Frozen => ({ id: a.id, folder: a.folder, sources: [...a.sources] })));
  if (json.length > SIZE) return "too_large";
  return db.transaction(() => {
    const { n } = db.query(`SELECT COALESCE(MAX(number), 0) + 1 AS n FROM project_versions WHERE project_id = ?`).get(project.id) as { n: number };
    db.run(`INSERT INTO project_versions (project_id, number, hash, note, name, goal, instructions, actions_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [project.id, n, hash, note.trim(), project.name, project.goal, project.instructions, json]);
    // Those someone still goes by stay: what changed since is told from them.
    db.run(`DELETE FROM project_versions WHERE project_id = ?1 AND number <= ?2 AND number NOT IN (SELECT version FROM project_members WHERE project_id = ?1 AND version IS NOT NULL)`, [project.id, n - KEPT]);
    return n;
  })();
}

// ── The others' yes ─────────────────────────────────────────────

const acceptedBy = (projectId: string, memberId: string): number | null =>
  (db.query(`SELECT version FROM project_members WHERE project_id = ? AND member_id = ?`).get(projectId, memberId) as { version: number | null } | null)?.version ?? null;
/** The number of the version that waits for this person's yes, or null. */
export function waits(projectId: string, memberId: string): number | null {
  const { n } = db.query(`SELECT MAX(number) AS n FROM project_versions WHERE project_id = ?`).get(projectId) as { n: number | null };
  return n !== null && acceptedBy(projectId, memberId) !== n ? n : null;
}

/** What its people go by: the words of the version they accepted, and of none before. */
export const wordsFor = (projectId: string, memberId: string): { goal: string; instructions: string } =>
  (waits(projectId, memberId) === null ? db.query(`SELECT goal, instructions FROM project_versions WHERE project_id = ? ORDER BY number DESC LIMIT 1`).get(projectId) as { goal: string; instructions: string } | null : null) ?? { goal: "", instructions: "" };

/** Its name to them: that of the version they accepted, or before any of the one they are asked about. */
export const nameFor = (projectId: string, memberId: string): string | null =>
  (db.query(`SELECT name FROM project_versions WHERE project_id = ?1 AND name != '' ORDER BY number = ?2 DESC, number DESC LIMIT 1`).get(projectId, acceptedBy(projectId, memberId)) as { name: string } | null)?.name ?? null;

export interface News extends Difference {
  number: number;
  /** Nothing was accepted yet: all of it is new. */
  first: boolean;
  /** The owner's own words on each version since. */
  notes: { number: number; note: string; published_at: string }[];
  name: string; goal: string; instructions_text: string;
  actions: Action[];
}
/** What waits for a person's yes, against what they last said yes to. */
export function newsFor(projectId: string, memberId: string, build: Build): News | null {
  if (waits(projectId, memberId) === null) return null;
  const now = latest(projectId, build)!, n = acceptedBy(projectId, memberId), was = numbered(projectId, n, build);
  const notes = db.query(`SELECT number, note, published_at FROM project_versions WHERE project_id = ? AND number > ? AND note != '' ORDER BY number DESC LIMIT 20`).all(projectId, was ? n : now.number - 1) as News["notes"];
  return { ...between(was, now), number: now.number, first: !was, notes, name: now.name, goal: now.goal, instructions_text: now.instructions, actions: now.actions };
}
/** To this version, and only while it is the latest. */
export function accept(projectId: string, memberId: string, number: number): boolean {
  return waits(projectId, memberId) === number
    && db.run(`UPDATE project_members SET version = ? WHERE project_id = ? AND member_id = ?`, [number, projectId, memberId]).changes > 0;
}

// ── While it is being made ──────────────────────────────────────

/** Until when (UTC), or null. What is tried may be someone's proposal
 *  (projectProposals.ts): gone, it leaves nothing running in its place. */
export const developingUntil = (projectId: string): string | null =>
  (db.query(`SELECT dev_until AS u FROM projects WHERE id = ? AND dev_until > datetime('now')
    AND (dev_proposal IS NULL OR EXISTS (SELECT 1 FROM project_proposals x WHERE x.id = dev_proposal AND x.state = 'waiting'))`).get(projectId) as { u: string } | null)?.u ?? null;
export function setDeveloping(ownerId: string, projectId: string, on: boolean, proposal: string | null = null): void {
  // Each time from what the others have then.
  if (!on || proposal || !developingUntil(projectId) || db.query(`SELECT 1 FROM projects WHERE id = ? AND dev_proposal IS NOT NULL`).get(projectId)) dropTrial(ownerId, projectId);
  db.run(`UPDATE projects SET dev_until = ${on ? `datetime('now', '+${HOURS} hours')` : "NULL"}, dev_proposal = ? WHERE id = ?`, [on ? proposal : null, projectId]);
}
