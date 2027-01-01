/**
 * What a copy of a project is made of, for whoever works on it elsewhere
 * (routes/workshop.ts): its documents with what Maurice read in them, its
 * actions as they are in its folder, and its database.
 *
 * It goes to a model of that person's choosing. So what is closed to Maurice is
 * not in it, nor what a third person put there, nor a database with that
 * person's rows: those agreed to the household's provider and to no other.
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import db from "../db";
import { authorsOf, databasePath } from "./actions/database";
import { ACTIONS_FOLDER } from "./actions";
import { openFile } from "./files";
import { ignored } from "./libraryDisk";
import type { Project } from "./projects";

/** What an action is made of. */
export const PART = /^(ACTION\.md|input\.json|view\.html|[\w.-]+\.js)$/;
export const SOURCE = 1 << 20;
export const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");

const closed = (folderId: string) => !!db.query(`WITH RECURSIVE a(id, up, private) AS (SELECT id, parent_id, private FROM folders WHERE id = ?
  UNION SELECT f.id, f.parent_id, f.private FROM folders f JOIN a ON f.id = a.up) SELECT 1 FROM a WHERE private = 1`).get(folderId);

export interface Doc {
  id: string; modified: string; path: string; name: string; size: number; stamp: string;
  read: boolean; kind: string; type: string; title: string; about: string; parties: string; date: string | null; period: string | null; keywords: string; text: string;
}
/** Null when the project is in a folder closed to Maurice. */
export function documentsOf(project: Project, memberId: string): Doc[] | null {
  if (!project.folder || closed(project.folder.id)) return null;
  const rows = db.query(`WITH RECURSIVE b(id, path) AS (
      SELECT ?1, '' UNION ALL SELECT f.id, b.path || f.name || '/' FROM folders f JOIN b ON f.parent_id = b.id
       WHERE f.trashed_at IS NULL AND f.missing_at IS NULL AND COALESCE(f.private, 0) = 0 AND f.user_id = ?2 AND NOT (b.path = '' AND lower(f.name) = lower('${ACTIONS_FOLDER}')))
    SELECT f.id, substr(f.content_at, 1, 10) AS modified, b.path || f.name AS path, f.name, f.size_bytes AS size, f.version || '/' || f.size_bytes || '/' || COALESCE(f.mtime, '') AS stamp,
           COALESCE(r.status = 'read', 0) AS read, COALESCE(r.kind, '') AS kind, COALESCE(r.type, '') AS type, COALESCE(r.title, '') AS title, COALESCE(r.about, '') AS about,
           COALESCE(r.parties, '') AS parties, r.date, r.period, COALESCE(r.keywords, '') AS keywords, COALESCE(r.text, '') AS text
      FROM files f JOIN b ON f.folder_id = b.id LEFT JOIN file_readings r ON r.file_id = f.id
     WHERE f.trashed_at IS NULL AND f.missing_at IS NULL AND f.user_id = ?2 AND COALESCE(f.added_by, ?2) IN (?2, ?3) AND COALESCE(f.content_by, ?2) IN (?2, ?3)
     ORDER BY path`).all(project.folder.id, project.owner.id, memberId) as (Omit<Doc, "read"> & { read: number })[];
  return rows.filter((r) => !r.path.split("/").some(ignored)).map((r) => ({ ...r, read: r.read === 1 }));
}

export interface Held { folderId: string; files: Map<string, { id: string; text: string }> }
/** The actions in its folder now, whole or not yet, by their folder's name. */
export function heldActions(project: Project): { at: string | null; actions: Map<string, Held> } {
  const at = project.folder && !closed(project.folder.id) ? (db.query(`SELECT id FROM folders WHERE parent_id = ? AND lower(name) = lower('${ACTIONS_FOLDER}') AND trashed_at IS NULL AND missing_at IS NULL AND COALESCE(private, 0) = 0`).get(project.folder.id) as { id: string } | null)?.id ?? null : null;
  const actions = new Map<string, Held>();
  if (!at) return { at, actions };
  for (const f of db.query(`SELECT id, name FROM folders WHERE parent_id = ? AND trashed_at IS NULL AND missing_at IS NULL AND COALESCE(private, 0) = 0 ORDER BY name`).all(at) as { id: string; name: string }[]) {
    const files: Held["files"] = new Map();
    for (const x of db.query(`SELECT id, name FROM files WHERE folder_id = ? AND trashed_at IS NULL AND missing_at IS NULL ORDER BY name`).all(f.id) as { id: string; name: string }[]) {
      if (!PART.test(x.name)) continue;
      const o = openFile(project.owner.id, x.id);
      if (o && statSync(o.path).size <= SOURCE) files.set(x.name, { id: x.id, text: readFileSync(o.path, "utf8") });
    }
    actions.set(f.name.normalize("NFC"), { folderId: f.id, files });
  }
  return { at, actions };
}

/** One of its documents, and nothing else of the library. */
export function documentPath(project: Project, memberId: string, fileId: string): string | null {
  return documentsOf(project, memberId)?.some((d) => d.id === fileId) ? openFile(project.owner.id, fileId)?.path ?? null : null;
}

/** Its database: its bytes, null when there is none, or that it is kept back. */
export function databaseFor(project: Project, memberId: string): Uint8Array | null | "withheld" {
  const others = [...authorsOf(project.owner.id, project.id).keys()].some((who) => who !== memberId);
  if (others) return "withheld";
  try { return new Uint8Array(readFileSync(databasePath(project.owner.id, project.id))); } catch { return null; }
}
