import db from "../db";
import { projectFolder, type ProjectFolder } from "./projectFiles";
import { dropDatabase } from "./actions/database";
import { countParticipants } from "./conversations";
import { budgetOf, freezeItems, resolveSpecToText, resolveSpecAttachments, type ContextSpec, type SpecItem } from "./composer/specs";
import type { ItemValidationError } from "./composer/weights";

// A project: something the member is working towards (25 December 2026) — a
// name, the result they want, instructions for Maurice and documents every
// conversation of the project carries. Not a theme: a theme (services/
// maurices.ts) is a part of their life Maurice recognises by himself and that
// never ends; a project is opened by the member's hand and can be finished.
// The two are independent, so a conversation may have one of each.
//
// Private to the member who made it. What it holds enters a turn only in a
// conversation the member has alone with Maurice: in a room, the others would
// read answers drawn from documents that were never put in front of them.
//
// `proposed` rows are suggestions: they hold the conversations that justify
// them, change nothing in those, and become `active` on the member's yes.

export type ProjectState = "proposed" | "active" | "done" | "dismissed";
const STATES: ProjectState[] = ["proposed", "active", "done", "dismissed"];
export const isProjectState = (v: unknown): v is ProjectState => STATES.includes(v as ProjectState);

interface ProjectRow {
  id: string;
  member_id: string;
  name: string;
  goal: string;
  instructions: string;
  context_json: string;
  folder_id: string | null;
  actions_everywhere: number;
  state: ProjectState;
  created_at: string;
  updated_at: string;
  ended_at: string | null;
}

export interface Project {
  id: string;
  name: string;
  /** the result the member wants, in their words */
  goal: string;
  instructions: string;
  state: ProjectState;
  /** the documents, as composer items (the client draws them as chips) */
  context: SpecItem[];
  weight: number;
  /** its place in the member's library (services/projectFiles.ts) */
  folder: ProjectFolder | null;
  /** its actions are Maurice's in every conversation alone with him, not in its own only */
  actions_everywhere: boolean;
  conversations: number;
  last_activity: string | null;
  created_at: string;
  updated_at: string;
  ended_at: string | null;
}

export interface ProjectInput {
  name?: string;
  goal?: string;
  instructions?: string;
  /** raw composer items, validated and frozen here */
  context?: any[];
  state?: ProjectState;
  actions_everywhere?: boolean;
}

type Refused = { errors: ItemValidationError[] };

function parseSpec(json: string): ContextSpec {
  try {
    const s = JSON.parse(json) as ContextSpec;
    if (Array.isArray(s.items)) return s;
  } catch {}
  return { items: [], resolved_at: "" };
}

function getRow(id: string, memberId: string): ProjectRow | null {
  return db.query(`SELECT * FROM projects WHERE id = ? AND member_id = ?`).get(id, memberId) as ProjectRow | null;
}

function toProject(row: ProjectRow): Project {
  const { items } = parseSpec(row.context_json);
  const use = db.query(
    `SELECT COUNT(*) AS n, MAX(c.updated_at) AS last
       FROM project_conversations pc JOIN conversations c ON c.id = pc.conversation_id
       JOIN conversation_participants p ON p.conversation_id = c.id AND p.member_id = pc.member_id
      WHERE pc.project_id = ?`,
  ).get(row.id) as { n: number; last: string | null };
  return {
    id: row.id, name: row.name, goal: row.goal, instructions: row.instructions, state: row.state,
    context: items, weight: budgetOf(items).total,
    folder: projectFolder(row.member_id, row.folder_id), actions_everywhere: row.actions_everywhere === 1,
    conversations: use.n, last_activity: use.last,
    created_at: row.created_at, updated_at: row.updated_at, ended_at: row.ended_at,
  };
}

// ── Reads ───────────────────────────────────────────────────────

/** The member's projects, the last worked on first. Refused suggestions are
 *  kept (they are not made again) and never listed. */
export function listProjects(memberId: string): Project[] {
  const rows = db.query(`SELECT * FROM projects WHERE member_id = ? AND state != 'dismissed'`).all(memberId) as ProjectRow[];
  const at = (p: Project) => p.last_activity ?? p.updated_at;
  return rows.map(toProject).sort((a, b) => at(b).localeCompare(at(a)) || a.id.localeCompare(b.id));
}

export function getProject(id: string, memberId: string): Project | null {
  const row = getRow(id, memberId);
  return row ? toProject(row) : null;
}

export interface ProjectConversation { id: string; title: string | null; updated_at: string }

export function projectConversations(id: string, memberId: string): ProjectConversation[] {
  return db.query(
    `SELECT c.id, c.title, c.updated_at
       FROM project_conversations pc JOIN conversations c ON c.id = pc.conversation_id
       JOIN conversation_participants p ON p.conversation_id = c.id AND p.member_id = pc.member_id
      WHERE pc.project_id = ? AND pc.member_id = ?
      ORDER BY c.updated_at DESC, c.id`,
  ).all(id, memberId) as ProjectConversation[];
}

// ── Writes ──────────────────────────────────────────────────────

export function createProject(memberId: string, input: ProjectInput & { name: string }): Project | Refused {
  const frozen = freezeItems(memberId, input.context ?? []);
  if ("errors" in frozen) return frozen;
  const id = crypto.randomUUID();
  db.run(
    `INSERT INTO projects (id, member_id, name, goal, instructions, context_json, state) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [id, memberId, input.name.trim(), input.goal?.trim() ?? "", input.instructions?.trim() ?? "", JSON.stringify(frozen.spec), input.state ?? "active"],
  );
  return getProject(id, memberId)!;
}

export function updateProject(id: string, memberId: string, input: ProjectInput): Project | Refused | null {
  const row = getRow(id, memberId);
  if (!row) return null;
  let contextJson = row.context_json;
  if (input.context !== undefined) {
    const frozen = freezeItems(memberId, input.context);
    if ("errors" in frozen) return frozen;
    contextJson = JSON.stringify(frozen.spec);
  }
  const state = input.state ?? row.state;
  db.transaction(() => {
    // A suggestion accepted: the conversations it holds are its own now, but
    // for those the member has since filed in another project.
    if (row.state === "proposed" && (state === "active" || state === "done")) {
      db.run(
        `DELETE FROM project_conversations WHERE project_id = ?1 AND conversation_id IN (
           SELECT o.conversation_id FROM project_conversations o JOIN projects p ON p.id = o.project_id
            WHERE o.member_id = ?2 AND o.project_id != ?1 AND p.state IN ('active', 'done'))`,
        [id, memberId],
      );
    }
    db.run(
      `UPDATE projects SET name = ?, goal = ?, instructions = ?, context_json = ?, state = ?, actions_everywhere = ?, updated_at = datetime('now'),
              ended_at = CASE WHEN ? != 'done' THEN NULL ELSE COALESCE(ended_at, datetime('now')) END
        WHERE id = ?`,
      [input.name?.trim() || row.name, input.goal?.trim() ?? row.goal, input.instructions?.trim() ?? row.instructions, contextJson, state, input.actions_everywhere === undefined ? row.actions_everywhere : Number(input.actions_everywhere), state, id],
    );
  })();
  return getProject(id, memberId);
}

/** The project goes, its conversations stay. */
export function deleteProject(id: string, memberId: string): boolean {
  const gone = db.run(`DELETE FROM projects WHERE id = ? AND member_id = ?`, [id, memberId]).changes > 0;
  if (gone) dropDatabase(memberId, id);
  return gone;
}

/** File a conversation in one of the member's projects, or in none (null). A
 *  conversation is in one project at a time; suggestions do not count. */
export function setConversationProject(memberId: string, conversationId: string, projectId: string | null): boolean {
  const sits = db.query(`SELECT 1 FROM conversation_participants WHERE conversation_id = ? AND member_id = ?`).get(conversationId, memberId);
  if (!sits) return false;
  if (projectId !== null) {
    const row = getRow(projectId, memberId);
    if (!row || (row.state !== "active" && row.state !== "done")) return false;
  }
  db.transaction(() => {
    db.run(
      `DELETE FROM project_conversations WHERE member_id = ? AND conversation_id = ?
          AND project_id IN (SELECT id FROM projects WHERE state IN ('active', 'done'))`,
      [memberId, conversationId],
    );
    if (projectId !== null) {
      db.run(`INSERT INTO project_conversations (project_id, conversation_id, member_id) VALUES (?, ?, ?)`, [projectId, conversationId, memberId]);
    }
  })();
  return true;
}

/** Whether a member may open a conversation in this project. */
export function canUseProject(id: string, memberId: string): boolean {
  const row = getRow(id, memberId);
  return !!row && (row.state === "active" || row.state === "done");
}

/** A suggestion: a project not yet accepted, with what justifies it. */
export function proposeProject(memberId: string, input: { name: string; goal?: string }, conversationIds: string[]): Project {
  const made = createProject(memberId, { ...input, state: "proposed" }) as Project;
  const add = db.prepare(
    `INSERT OR IGNORE INTO project_conversations (project_id, conversation_id, member_id)
     SELECT ?1, conversation_id, member_id FROM conversation_participants WHERE conversation_id = ?2 AND member_id = ?3`,
  );
  db.transaction(() => { for (const c of conversationIds) add.run(made.id, c, memberId); })();
  return getProject(made.id, memberId)!;
}

// ── For generation ──────────────────────────────────────────────

/** The project this member's turn is in, or null — always null in a room. */
export function projectForTurn(memberId: string, conversationId: string): Project | null {
  if (countParticipants(conversationId) !== 1) return null;
  const row = db.query(
    `SELECT p.* FROM projects p JOIN project_conversations pc ON pc.project_id = p.id
      WHERE pc.conversation_id = ? AND pc.member_id = ? AND p.member_id = pc.member_id AND p.state IN ('active', 'done')`,
  ).get(conversationId, memberId) as ProjectRow | null;
  return row ? toProject(row) : null;
}

/** The member's other projects whose actions are not kept to their own conversations, the oldest first. */
export function projectsEverywhere(memberId: string): Project[] {
  return (db.query(`SELECT * FROM projects WHERE member_id = ? AND state = 'active' AND actions_everywhere = 1 AND folder_id IS NOT NULL ORDER BY created_at, id`).all(memberId) as ProjectRow[]).map(toProject);
}

export function projectPromptSection(p: Project): string {
  const parts = [`\n\n## The project "${p.name}"\nThis conversation is part of a project of the member's${p.state === "done" ? ", which they have marked as finished" : ""}. Keep its result in mind and help it move forward.`];
  if (p.goal) parts.push(`The result they want: ${p.goal}`);
  if (p.instructions) parts.push(`Their instructions for this project, which take precedence over your general defaults:\n\n${p.instructions}`);
  parts.push(p.folder
    ? `The project has a folder of its own in the member's library: "${[...p.folder.path, p.folder.name].join(" / ")}" — ${p.folder.id}, ${p.folder.files} file(s)${p.folder.shared_with.length ? `, shared with ${p.folder.shared_with.join(", ")}` : ""}. Look there first for its documents, and put there what they ask you to file for it.`
    : `The project has no folder in the member's library yet.`);
  return parts.join("\n\n");
}

export const resolveProjectContext = (memberId: string, p: Project) =>
  resolveSpecToText(memberId, { items: p.context, resolved_at: "" });
export const resolveProjectAttachments = (memberId: string, p: Project) =>
  resolveSpecAttachments(memberId, { items: p.context, resolved_at: "" });
