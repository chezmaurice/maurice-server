import db from "../../db";
import { isParticipant } from "../conversations";
import { getNote, resolveSubtree, readNoteBody, estimateTokens } from "./notes";
import { readChapters, listChapters } from "./calibre";
import { resolveFileItem, resolveFolderItem, fileText, fileBinary, withheldNote, type FileAttachment } from "./files";
import { ficheText, resolveFicheItem } from "./fiches";
import { conversationContext, type SummaryStatus } from "./conversationSummary";
import { getHighlight } from "../../../data-api/services/highlights";
import { getArticleHighlight } from "../../../data-api/services/articleHighlights";
import {
  resolveBookItem,
  resolveTypeItem,
  conversationWeight,
  validateItems,
  CTX_BUDGET,
  type BookFocus,
  type FicheFocus,
  type ItemValidationError,
} from "./weights";

// B5: persist the composed context per (conversation, account) with SNAPSHOT
// semantics — each item freezes the set it resolved to (note slugs / chapter
// refs) at save/refresh time. Adding a child note later can't silently grow an
// existing context until an explicit refresh. The resolve endpoint reads the
// actual text for the frozen set (content stays live; scope is frozen).

export interface SpecItemSnapshot {
  weight: number;
  count: number;
  slugs?: string[]; // note: the frozen descendant set
  refs?: string[]; // book: the frozen included chapters
  representation?: "summary" | "full";
  /** book: true when the item's scope is `progress`, so the frozen refs above
   *  are a snapshot for display only — the resolver recomputes them. */
  tracksProgress?: boolean;
  /** book, `progress` scope: the visible-list index at freeze time. */
  progressChapter?: number;
  /** fiche: how many fragments the item carries. */
  fragments?: number;
  /** conversation: hash of the transcript at freeze time — what the summary
   *  is keyed on, so a continued thread reads as changed. */
  hash?: string;
  /** conversation: the transcript's weight, whatever was loaded. */
  fullWeight?: number;
  /** conversation: state of the summary at freeze time. */
  summary?: SummaryStatus;
  encrypted?: boolean;
  archivedWithheld?: number;
  /** note, in a project: linked since the member last chose the project's
   *  sources, and loaded with the rest (`followLinks`). */
  arrived?: NoteRef[];
  /** note, in a project: linked since then too, and left out for its weight. */
  held?: NoteRef[];
  /** note, in a project: its page in the member's garden. */
  web_path?: string;
  // file/folder
  kind?: string; // file: its kind (text/img/pdf/file)
  na?: boolean; // file: binary (rides along as an attachment, weight 0)
  textIds?: string[]; // folder: frozen included text files
  binaryIds?: string[]; // file (self) or folder: frozen binary attachments
  resolved_at: string;
}
export interface NoteRef { id: string; title: string; weight: number }
export interface SpecItem {
  type: "note" | "book" | "conversation" | "file" | "folder" | "fiche" | "notetype";
  id: string | number;
  [k: string]: any;
  snapshot: SpecItemSnapshot;
}
export interface ContextSpec {
  items: SpecItem[];
  resolved_at: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function budgetOf(items: SpecItem[]) {
  const total = items.reduce((s, i) => s + (i.snapshot?.weight ?? 0), 0);
  const f = total / CTX_BUDGET;
  const tier = f >= 1 ? "warn" : f >= 0.55 ? "caution" : f >= 0.18 ? "inkSoft" : "light";
  return { total, budget: CTX_BUDGET, over: total > CTX_BUDGET, tier };
}

// Resolve one item's set + weight and freeze it into a snapshot.
function freeze(memberId: string, it: any): SpecItem {
  const at = nowIso();
  if (it.type === "note") {
    const r = resolveSubtree(memberId, it.id, {
      recurse: it.recurse,
      includeArchived: it.include_archived,
      excluded: it.exclude,
    });
    const s = r?.resolved;
    return {
      ...it,
      snapshot: {
        weight: s?.weight ?? 0,
        count: s?.count ?? 0,
        slugs: s?.slugs ?? [],
        encrypted: s?.encrypted ?? false,
        archivedWithheld: s?.archivedWithheld ?? 0,
        resolved_at: at,
      },
    };
  }
  if (it.type === "notetype") {
    const r = resolveTypeItem(memberId, it);
    return { ...it, snapshot: { weight: r.weight, count: r.slugs.length, slugs: r.slugs, arrived: [], held: r.held, resolved_at: at } };
  }
  if (it.type === "book") {
    const r = resolveBookItem(memberId, it);
    return {
      ...it,
      snapshot: {
        weight: r.weight,
        count: r.count,
        refs: r.includedRefs,
        representation: r.representation,
        tracksProgress: it.scope?.mode === "progress" || undefined,
        progressChapter: r.progressChapter,
        resolved_at: at,
      },
    };
  }
  if (it.type === "fiche") {
    const r = resolveFicheItem(memberId, it);
    return {
      ...it,
      snapshot: { weight: r.weight, count: r.count, fragments: r.fragments, resolved_at: at },
    };
  }
  if (it.type === "file") {
    const r = resolveFileItem(memberId, String(it.id));
    return {
      ...it,
      snapshot: {
        weight: r.weight, count: 1, kind: r.kind, na: r.na,
        binaryIds: r.na ? [String(it.id)] : [],
        resolved_at: at,
      },
    };
  }
  if (it.type === "folder") {
    const r = resolveFolderItem(memberId, it);
    return {
      ...it,
      snapshot: {
        weight: r?.weight ?? 0, count: r?.count ?? 0,
        textIds: r?.includedTextIds ?? [], binaryIds: r?.includedBinaryIds ?? [],
        resolved_at: at,
      },
    };
  }
  // conversation — the snapshot records what was loaded and the transcript
  // hash it was loaded from. The resolver re-derives both: a conversation is
  // the one item whose content is expected to move under the snapshot.
  const r = conversationWeight(memberId, it);
  return {
    ...it,
    snapshot: {
      weight: r.weight, count: r.count, representation: r.representation,
      fullWeight: r.fullWeight, summary: r.summary, resolved_at: at,
    },
  };
}

/** What notes linked since the member chose them may add to every message of a
 *  project, per item, in tokens. One link to a hub can bring a whole garden:
 *  past this they are named and left out until the member takes them. */
export const ARRIVAL_BUDGET = 30_000;

/** The notes of a project follow their links: each item's frozen set is
 *  replaced by what it resolves to now. What the member chose stays whatever it
 *  weighs, less what is no longer linked; a note linked since comes in by
 *  itself, unless it sits under one they left out. A conversation's own context
 *  is not concerned: there the frozen set holds until it is refreshed. */
// A note filed in the project (`filed`, services/projects.ts) was put there to
// be found, not chosen for its weight: all of those share one such allowance,
// in the order they were filed, and past it they are named and not loaded.
export function followLinks(memberId: string, items: SpecItem[]): SpecItem[] {
  let filedRoom = ARRIVAL_BUDGET;
  return items.map((it) => {
    // Every text of a type is what there is of it now.
    if (it.type === "notetype") return freeze(memberId, it);
    if (it.type !== "note") return it;
    if (it.filed) {
      const note = getNote(memberId, String(it.id)), now = freeze(memberId, it);
      if (!note || note.weight <= filedRoom) { filedRoom -= note?.weight ?? 0; return { ...now, snapshot: { ...now.snapshot, arrived: [], held: [] } }; }
      return { ...now, snapshot: { ...now.snapshot, slugs: [], weight: 0, count: 0, arrived: [], held: [{ id: String(it.id), title: note.title, weight: note.weight }] } };
    }
    const chosen = new Set(it.snapshot?.slugs ?? []);
    const now = freeze(memberId, it);
    const slugs: string[] = [], arrived: NoteRef[] = [], held: NoteRef[] = [];
    let weight = 0, room = ARRIVAL_BUDGET, encrypted = false;
    for (const slug of now.snapshot.slugs ?? []) {
      const note = getNote(memberId, slug);
      if (!note) continue;
      if (!chosen.has(slug)) {
        const ref = { id: slug, title: note.title, weight: note.weight };
        if (note.weight > room) { held.push(ref); continue; }
        room -= note.weight;
        arrived.push(ref);
      }
      slugs.push(slug);
      weight += note.weight;
      encrypted ||= note.isEncrypted;
    }
    return { ...it, snapshot: { ...now.snapshot, slugs, weight, count: slugs.length, encrypted, arrived, held, resolved_at: it.snapshot?.resolved_at ?? now.snapshot.resolved_at } };
  });
}

export function getSpec(memberId: string, conversationId: string): ContextSpec {
  const row = db
    .query(`SELECT spec_json FROM composer_specs WHERE conversation_id = ? AND account_id = ?`)
    .get(conversationId, memberId) as { spec_json: string } | null;
  if (!row) return { items: [], resolved_at: nowIso() };
  try {
    return JSON.parse(row.spec_json) as ContextSpec;
  } catch {
    return { items: [], resolved_at: nowIso() };
  }
}

export interface SaveResult {
  spec: ContextSpec;
  total: number;
  budget: number;
  over: boolean;
  tier: string;
}

export { budgetOf };

/** Validate and freeze a set of items into a snapshot spec, WITHOUT persisting.
 *  Shared by conversation specs and by a Maurice's baked-in context bundle. */
export function freezeItems(
  memberId: string,
  items: any[],
): { spec: ContextSpec } | { errors: ItemValidationError[] } {
  const errors = validateItems(items);
  if (errors.length) return { errors };
  const frozen = items.map((it) => freeze(memberId, it));
  return { spec: { items: frozen, resolved_at: nowIso() } };
}

/** Validate, freeze each item's resolved set, and persist. Returns budget. */
export function saveSpec(
  memberId: string,
  conversationId: string,
  items: any[],
): SaveResult | { errors: ItemValidationError[] } {
  const frozenRes = freezeItems(memberId, items);
  if ("errors" in frozenRes) return frozenRes;
  const spec = frozenRes.spec;
  const frozen = spec.items;
  db.run(
    `INSERT INTO composer_specs (conversation_id, account_id, spec_json, updated_at)
     VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(conversation_id, account_id)
     DO UPDATE SET spec_json = excluded.spec_json, updated_at = datetime('now')`,
    [conversationId, memberId, JSON.stringify(spec)],
  );
  return { spec, ...budgetOf(frozen) };
}

/** Re-resolve every item against the current garden/library (explicit refresh). */
export function refreshSpec(memberId: string, conversationId: string): SaveResult {
  const current = getSpec(memberId, conversationId);
  // strip stale snapshots before re-freezing
  const items = current.items.map(({ snapshot, ...rest }) => rest);
  return saveSpec(memberId, conversationId, items) as SaveResult;
}

export function canCompose(memberId: string, conversationId: string): boolean {
  return isParticipant(conversationId, memberId);
}

// ── Book rendering ──
//
// A loaded book used to be its chapter texts joined by rules: no title, no
// chapter numbers, no id. Twenty thousand tokens of prose the model could not
// name — so it asked calibre which book this was, every turn, and called the
// third file "chapter 3" when the book calls it 1. Each chapter now carries a
// header with the reader's number (1-based over the body chapters, the count
// the calibre tools use) and its title, under one header naming the book and
// its calibre id. Deterministic, so the cached prefix stays byte-stable.

/** A chapter's title as the book prints it: the ref (file stem) without its
 *  NNNN- prefix. `ChapterInfo.name` is the classifier's lowercased form and
 *  would title every chapter in lower case. */
function chapterTitle(ref: string): string {
  return ref.replace(/^\d+[-_]/, "").replace(/[_]+/g, " ").replace(/\s+/g, " ").trim();
}

/** Chapter headers for a book's loaded refs: `ref → header line`. Exported
 *  for tests. Front and back matter are labelled as such, unnumbered. */
export function chapterHeaders(
  chapters: { ref: string; section_type: string }[],
): Map<string, string> {
  const out = new Map<string, string>();
  let n = 0;
  for (const c of chapters) {
    const title = chapterTitle(c.ref);
    if (c.section_type === "body") {
      n += 1;
      out.set(c.ref, `## Chapter ${n}: ${title}`);
    } else {
      const kind = c.section_type === "front_matter" ? "Front matter" : "Back matter";
      out.set(c.ref, `## ${kind}: ${title}`);
    }
  }
  return out;
}

function renderBook(
  memberId: string,
  bookId: number,
  rep: "summary" | "full",
  chs: { ref: string; text: string }[],
): string {
  const book = listChapters(memberId, bookId);
  const headers = book ? chapterHeaders(book.chapters) : new Map<string, string>();
  const parts = chs
    .filter((c) => c.text)
    .map((c) => `${headers.get(c.ref) ?? `## ${c.ref}`}\n\n${c.text}`);
  if (!parts.length) return "";
  const title = book ? `${book.title}${book.authors.length ? ` — ${book.authors.join(", ")}` : ""}` : `Book ${bookId}`;
  const what = rep === "full" ? "full text" : "chapter summaries";
  return `# ${title} (calibre book_id ${bookId}) — ${what}, ${parts.length} chapter${parts.length === 1 ? "" : "s"}\n\n${parts.join("\n\n---\n\n")}`;
}

/**
 * Where a conversation opened from Carnet's reader starts: the chapter open
 * there, or the passage the member just highlighted in it — with that
 * chapter's full text, since the summaries say what a chapter is about, not
 * what it says. Empty without a focus, or when the chapter is not the book's.
 */
function focusText(memberId: string, bookId: number, focus?: BookFocus): string {
  if (!focus) return "";
  const highlight = focus.highlight != null ? getHighlight(memberId, Number(focus.highlight)) : null;
  const ref = highlight && highlight.book_id === bookId ? highlight.chapter_slug : focus.chapter;
  const book = ref ? listChapters(memberId, bookId) : null;
  if (!ref || !book?.chapters.some((c) => c.ref === ref)) return "";
  const header = (chapterHeaders(book.chapters).get(ref) ?? `## ${ref}`).replace(/^## /, "");
  const out = ["# Where this conversation starts"];
  if (highlight && highlight.book_id === bookId) {
    out.push(`The member opened it from Carnet's reader, on a passage they had just highlighted in ${header}. It is what they want to talk about:`);
    out.push(highlight.quote.trim().split("\n").map((l) => `> ${l}`).join("\n"));
    if (highlight.note?.trim()) out.push(`Their note on it: ${highlight.note.trim()}`);
  } else {
    out.push(`The member opened it from Carnet's reader, on ${header}, the chapter they are reading: "this chapter" means this one.`);
  }
  const full = readChapters(memberId, bookId, [ref], "full")[0]?.text;
  if (full) out.push(`## ${header} — full text\n\n${full}`);
  return out.join("\n\n");
}

/**
 * Where a conversation opened from Carnet's article reader starts: the passage
 * the member just highlighted. The article's text is already in the fiche.
 * Empty without a focus, or when the highlight is not on this fiche's article.
 */
function ficheFocusText(memberId: string, ficheId: string, focus?: FicheFocus): string {
  if (focus?.article_highlight == null) return "";
  const h = getArticleHighlight(memberId, Number(focus.article_highlight));
  if (!h || ficheId !== `articles/${h.locale}/${h.slug}-fiche`) return "";
  const out = [
    "# Where this conversation starts",
    "The member opened it from Carnet's article reader, on a passage they had just highlighted in the article. It is what they want to talk about:",
    h.quote.trim().split("\n").map((l) => `> ${l}`).join("\n"),
  ];
  if (h.note?.trim()) out.push(`Their note on it: ${h.note.trim()}`);
  return out.join("\n\n");
}

// ── Resolution to the actual text payload Maurice loads ──

export interface ResolvedItemText {
  type: string;
  id: string | number;
  text: string;
  weight: number;
  encrypted?: boolean;
}
export interface ResolvedPayload {
  items: ResolvedItemText[];
  total: number;
  budget: number;
  over: boolean;
  tier: string;
}

/** Produce the assembled context text from the FROZEN snapshots. Never truncates
 *  — reports per-item weight + total against the budget so the UI can trim. */
export function resolveToText(memberId: string, conversationId: string, may?: (authorId: string) => boolean): ResolvedPayload {
  return resolveSpecToText(memberId, getSpec(memberId, conversationId), may);
}

/** Resolve an arbitrary frozen spec (a conversation's, or a Maurice's baked-in
 *  bundle) to its text payload. */
export function resolveSpecToText(
  memberId: string,
  spec: ContextSpec,
  /** For a turn: whose words in a loaded conversation may go to its provider. */
  may?: (authorId: string) => boolean,
): ResolvedPayload {
  const items: ResolvedItemText[] = spec.items.map((it) => {
    if (it.type === "note" || it.type === "notetype") {
      const slugs = it.snapshot?.slugs ?? [];
      const parts = slugs
        .map((s) => readNoteBody(memberId, s))
        .filter((n): n is { title: string; body: string } => !!n)
        .map((n) => `# ${n.title}\n\n${n.body}`);
      const text = parts.join("\n\n---\n\n");
      return { type: it.type, id: it.id, text, weight: estimateTokens(text), encrypted: it.snapshot?.encrypted };
    }
    if (it.type === "book") {
      // A tracked book is the one item that ignores its frozen set: the whole
      // point is that it follows the reader, so the chapters are recomputed
      // here rather than read off the snapshot.
      const refs = it.snapshot?.tracksProgress
        ? resolveBookItem(memberId, it).includedRefs
        : (it.snapshot?.refs ?? []);
      const rep = (it.snapshot?.representation ?? "summary") as "summary" | "full";
      const chs = readChapters(memberId, Number(it.id), refs, rep);
      const text = [renderBook(memberId, Number(it.id), rep, chs), focusText(memberId, Number(it.id), it.focus)]
        .filter(Boolean).join("\n\n---\n\n");
      return { type: "book", id: it.id, text, weight: estimateTokens(text) };
    }
    if (it.type === "fiche") {
      const text = [ficheText(memberId, String(it.id), it.include_fragments !== false), ficheFocusText(memberId, String(it.id), it.focus)]
        .filter(Boolean).join("\n\n---\n\n");
      return { type: "fiche", id: it.id, text, weight: estimateTokens(text) };
    }
    if (it.type === "file") {
      // binaries carry no text (they ride along via resolveSpecAttachments)
      const text = (it.snapshot?.na ? "" : fileText(memberId, String(it.id), may)) || withheldNote(memberId, [String(it.id)], may);
      return { type: "file", id: it.id, text, weight: estimateTokens(text) };
    }
    if (it.type === "folder") {
      const ids = it.snapshot?.textIds ?? [];
      const text = [...ids.map((fid) => fileText(memberId, fid, may)), withheldNote(memberId, [...ids, ...(it.snapshot?.binaryIds ?? [])], may)]
        .filter(Boolean).join("\n\n---\n\n");
      return { type: "folder", id: it.id, text, weight: estimateTokens(text) };
    }
    // conversation: summary when long (fresh, or stale + the tail since), the
    // transcript when short or when the item pins `representation: "full"`.
    // Only for someone who is in it — asked again here, not only when the
    // item was saved: a member can leave a conversation after loading it.
    if (!isParticipant(String(it.id), memberId)) return { type: "conversation", id: it.id, text: "", weight: 0 };
    const ctx = conversationContext(String(it.id), it.representation === "full", may);
    return { type: "conversation", id: it.id, text: ctx.text, weight: ctx.weight };
  });
  const total = items.reduce((s, i) => s + i.weight, 0);
  const f = total / CTX_BUDGET;
  const tier = f >= 1 ? "warn" : f >= 0.55 ? "caution" : f >= 0.18 ? "inkSoft" : "light";
  return { items, total, budget: CTX_BUDGET, over: total > CTX_BUDGET, tier };
}

// ── Binary attachments (img/pdf) from the FROZEN snapshots ───────────────────
// Files are the only context type that can carry binaries. Text rides in the
// system prompt (resolveSpecToText); images/PDFs become real content blocks on
// the user turn (claude.ts). Deduped by file id across the whole spec.
export function resolveSpecAttachments(memberId: string, spec: ContextSpec, may?: (authorId: string) => boolean): FileAttachment[] {
  const seen = new Set<string>();
  const out: FileAttachment[] = [];
  for (const it of spec.items) {
    if (it.type !== "file" && it.type !== "folder") continue;
    for (const fid of it.snapshot?.binaryIds ?? []) {
      if (seen.has(fid)) continue;
      seen.add(fid);
      const att = fileBinary(memberId, fid, may);
      if (att) out.push(att);
    }
  }
  return out;
}

/** Binary attachments for a conversation's stored spec. */
export function resolveAttachments(memberId: string, conversationId: string, may?: (authorId: string) => boolean): FileAttachment[] {
  return resolveSpecAttachments(memberId, getSpec(memberId, conversationId), may);
}
