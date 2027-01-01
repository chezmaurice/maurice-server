// A project shared with other people (28 December 2026): whole, with its
// folder, its actions and the one database these keep, or not at all. Its
// conversations are not: each person's stay theirs, and so does the choice to
// have its actions in all of them.
//
// Being in a project rests on the share of its folder (services/files.ts),
// which begins with the person's yes. Whatever ends that share — the owner
// here or among their files, the person themselves, a guest's contact taken
// back — ends their place in the project with it, for good: a trigger sees to
// it (db.ts), and `IN_IT` looks at the share each time besides.
import db from "../db";
import { aiAllowed } from "./aiConsent";
import { authorsOf, dropDatabase, ownPart } from "./actions/database";
import { memberLocale } from "./domainBriefs";
import { shareItem, unshareItem } from "./files";
import { projectFolder } from "./projectFiles";
import { getUser, guestCanReach } from "./users";

export interface ProjectPerson { id: string; name: string; state: "invited" | "in" }
const nameOf = (id: string) => getUser(id)?.display_name ?? "?";
const SOMEONE: Record<string, string> = { en: "Someone else", fr: "Quelqu’un d’autre", it: "Qualcun altro", de: "Jemand anderes", es: "Otra persona", pt: "Outra pessoa", nl: "Iemand anders" };
/** A guest knows the people they may reach, and of the others only that there are some. */
const nameFor = (viewer: string, id: string) => (guestCanReach(viewer, id) ? nameOf(id) : SOMEONE[memberLocale(viewer).slice(0, 2)] ?? SOMEONE.en!);

/** What a project's owner sees them called. */
export const nameToOwner = (ownerId: string, id: string): string => nameFor(ownerId, id);

/** SQL: the member ?2 is in the project `p`, which is somebody else's. */
export const IN_IT = `EXISTS (SELECT 1 FROM project_members m JOIN library_shares s ON s.item_id = p.folder_id AND s.member_id = m.member_id
  WHERE m.project_id = p.id AND m.member_id = ?2 AND m.state = 'in')`;

/** Everyone but its owner, those who have not answered yet included. */
export function peopleOf(projectId: string): ProjectPerson[] {
  return (db.query(
    `SELECT m.member_id AS id, m.state FROM project_members m JOIN projects p ON p.id = m.project_id
      WHERE m.project_id = ? AND (m.state = 'invited' OR EXISTS (SELECT 1 FROM library_shares s WHERE s.item_id = p.folder_id AND s.member_id = m.member_id))
      ORDER BY m.invited_at, m.member_id`,
  ).all(projectId) as { id: string; state: "invited" | "in" }[]).map((r) => ({ id: r.id, name: nameOf(r.id), state: r.state }));
}

/** Someone else is in it, or was asked in. */
export const isShared = (projectId: string): boolean => !!db.query(`SELECT 1 FROM project_members WHERE project_id = ?`).get(projectId);

const mine = (ownerId: string, projectId: string) =>
  db.query(`SELECT id, name, state, folder_id FROM projects WHERE id = ? AND member_id = ?`).get(projectId, ownerId) as { id: string; name: string; state: string; folder_id: string | null } | null;

/** The owner asks someone in. Nothing is shared until they accept. */
export function invite(ownerId: string, projectId: string, memberId: string): "invited" | "already" | "not_found" | "no_folder" | "unknown" {
  const p = mine(ownerId, projectId);
  if (!p) return "not_found";
  if (memberId === ownerId || !getUser(memberId) || !guestCanReach(ownerId, memberId)) return "unknown";
  if (p.state !== "active" || !projectFolder(ownerId, p.folder_id)) return "no_folder";
  return db.run(`INSERT OR IGNORE INTO project_members (project_id, member_id) VALUES (?, ?)`, [projectId, memberId]).changes ? "invited" : "already";
}

export interface Invitation { id: string; name: string; from: string; files: number }
interface Asked { id: string; name: string; member_id: string; folder_id: string | null }
const asked = (memberId: string): Asked[] =>
  (db.query(`SELECT p.id, p.name, p.member_id, p.folder_id FROM project_members m JOIN projects p ON p.id = m.project_id
              WHERE m.member_id = ? AND m.state = 'invited' AND p.state = 'active' ORDER BY m.invited_at, p.id`).all(memberId) as Asked[])
    .filter((p) => guestCanReach(p.member_id, memberId) && projectFolder(p.member_id, p.folder_id));

export const invitations = (memberId: string): Invitation[] =>
  asked(memberId).map((p) => ({ id: p.id, name: p.name, from: nameOf(p.member_id), files: projectFolder(p.member_id, p.folder_id)!.files }));

/** What they answer. What is noted in the project is read by the AI provider
 *  when any of its people asks Maurice: who has not agreed to it stays out. */
export function answer(memberId: string, projectId: string, yes: boolean, provider: string | null): "ok" | "not_found" | "provider" {
  const p = asked(memberId).find((x) => x.id === projectId);
  if (!p) return "not_found";
  if (!yes) { db.run(`DELETE FROM project_members WHERE project_id = ? AND member_id = ?`, [projectId, memberId]); return "ok"; }
  if (provider && !aiAllowed(memberId, provider)) return "provider";
  return db.transaction(() => {
    if (!shareItem(p.member_id, p.folder_id!, memberId)) return "not_found" as const;
    db.run(`UPDATE project_members SET state = 'in', joined_at = datetime('now') WHERE project_id = ? AND member_id = ?`, [projectId, memberId]);
    return "ok" as const;
  })();
}

/** The owner takes someone out, or takes an invitation back; or a person
 *  leaves. The folder is no longer shared with them either. */
export function takeOut(actorId: string, projectId: string, memberId: string): boolean {
  const p = db.query(`SELECT member_id, folder_id FROM projects WHERE id = ?`).get(projectId) as { member_id: string; folder_id: string | null } | null;
  if (!p || (actorId !== p.member_id && actorId !== memberId)) return false;
  const out = db.transaction(() => {
    const was = db.query(`SELECT state FROM project_members WHERE project_id = ? AND member_id = ?`).get(projectId, memberId) as { state: string } | null;
    if (!was) return false;
    if (was.state === "in" && p.folder_id) unshareItem(actorId, p.folder_id, memberId);
    db.run(`DELETE FROM project_members WHERE project_id = ? AND member_id = ?`, [projectId, memberId]);
    return true;
  })();
  // What the actions kept for them alone goes with them.
  if (out) dropDatabase(memberId, ownPart(projectId));
  return out;
}

/** Those whose words are in what the project keeps, whether they are in it still or not. */
const wroteIn = (project: { id: string; owner: { id: string } }): string[] => [...new Set([
  ...(db.query(`SELECT member_id FROM project_writers WHERE project_id = ?`).all(project.id) as { member_id: string }[]).map((r) => r.member_id),
  ...authorsOf(project.owner.id, project.id).keys(),
])].filter((id) => id !== project.owner.id);
/** Of these, the ones who left. */
export function gone(project: { id: string; owner: { id: string } }, provider: string | null): { id: string; name: string; agreed: boolean; erased: boolean; alone: number; together: number }[] {
  const rows = authorsOf(project.owner.id, project.id), there = new Set(peopleOf(project.id).filter((x) => x.state === "in").map((x) => x.id));
  return wroteIn(project).filter((id) => !there.has(id)).map((id) => ({ id, name: nameFor(project.owner.id, id), agreed: !!getUser(id) && aiAllowed(id, provider), erased: !getUser(id), ...(rows.get(id) ?? { alone: 0, together: 0 }) }));
}

/** Those who have not agreed to this provider, among its people and those who
 *  noted something there and have left, their words being there still: while
 *  there is one, Maurice has none of a shared project's actions, for anyone. */
export function notAgreed(project: { id: string; owner: { id: string } }, provider: string, viewer: string): string[] {
  const people = peopleOf(project.id).filter((x) => x.state === "in").map((x) => x.id);
  const all = new Set([project.owner.id, ...people, ...wroteIn(project)]);
  return all.size > 1 ? [...all].filter((id) => !aiAllowed(id, provider)).map((id) => nameFor(viewer, id)) : [];
}

// ── Who did what ────────────────────────────────────────────────

const KEPT = 500;
export interface Change { who: string; action: string; at: string }

/** An action kept or wrote something at someone's word. */
export function noteChange(projectId: string, memberId: string, action: string): void {
  db.run(`INSERT OR IGNORE INTO project_writers (project_id, member_id) VALUES (?, ?)`, [projectId, memberId]);
  db.run(`INSERT INTO project_changes (project_id, member_id, action) VALUES (?, ?, ?)`, [projectId, memberId, action]);
  db.run(`DELETE FROM project_changes WHERE project_id = ?1 AND id <= (SELECT id FROM project_changes WHERE project_id = ?1 ORDER BY id DESC LIMIT 1 OFFSET ${KEPT})`, [projectId]);
}
/** The latest first. */
export const changesOf = (projectId: string, viewer: string, limit = 50): Change[] =>
  (db.query(`SELECT member_id, action, at FROM project_changes WHERE project_id = ? ORDER BY id DESC LIMIT ?`).all(projectId, limit) as { member_id: string; action: string; at: string }[])
    .map((r) => ({ who: nameFor(viewer, r.member_id), action: r.action, at: r.at }));
