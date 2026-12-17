/**
 * Carnet suggestions — what a conversation is worth keeping
 * (specs/carnet-suggestions.md, 9 October 2026).
 *
 * A member asks who plays Moira in Schitt's Creek. Nothing of that reaches
 * their garden unless they think to ask. So, after each reply of a
 * conversation they have alone with Maurice, a pass of its own — never on the
 * reply's path — names the works and people the exchange was about, and what
 * it said of each. Each is then resolved without a model: the member's garden
 * first, a provider for what the garden does not hold. The app shows them
 * behind the Carnet mark in the conversation's header.
 *
 * The rule is the life facts' one: Maurice proposes, the member decides.
 * Nothing is written in the garden until they keep a suggestion; keeping one
 * is the deliberate gesture that opens a fiche, and the note it files is on
 * the fiche — the member's side — never on the card.
 */

import fs from "node:fs";
import path from "node:path";
import db from "../db";
import { ancillaryComplete, ancillaryModel, type AncillaryRequest, type AncillaryResult } from "./ancillary";
import { aiAllowed, getConsent, providerInfo } from "./aiConsent";
import { recordSpend, verdict } from "./budget";
import { getModel } from "./models";
import { countParticipants, getConversation } from "./conversations";
import { getSpec } from "./composer/specs";
import { McpSession } from "./mcpClient";
import { publishToUser } from "./roomBus";
import { getUser, isGuest } from "./users";
import { companionBookId, getMaurice } from "./maurices";
import {
  autoCommit, fichePath, gardenFor, markOpened, parseFiche, writeFiche, type GardenRef, type ResourceCollection,
} from "../../data-api/services/gardenFiche";
import { listGardenEntries, type GardenEntry } from "../../data-api/services/gardenEntries";
import { readFace } from "../../data-api/services/gardenShelf";
import { resolveBookItem } from "./composer/weights";
import { indexGardenPaths } from "../../data-api/services/gardenIndex";
import { noteBlock, withNote } from "../../data-api/services/gardenNote";
import { appendResonance } from "../../data-api/services/gardenLinks";
import { t, userLocale } from "./i18n";
import { entriesOf, linkConversation } from "../../data-api/services/entryConversations";
import { bookKey } from "../../data-api/services/bookTitles";
import { isSharedWith } from "../../data-api/services/entryShares";
// The articles pipeline (gardenArticles, articleSummary, articleCleanup) is
// loaded where it is used, not here: through the cleanup it reaches
// highlights.ts, which fixes life.db's path when first loaded — and this file
// is loaded by every conversation route, long before.
const articles = () => import("../../data-api/services/gardenArticles");
// The library's side of the garden — the shelf, a book's fiche — likewise:
// the shelf reaches highlights.ts too.
const shelf = () => import("../../data-api/services/gardenShelf");
const bookFiches = () => import("../../data-api/services/gardenWrite");

// ── Shapes ───────────────────────────────────────────────────────────────────

/** What the pass may name: a garden collection each. */
export const SUGGESTION_KINDS = ["movies", "series", "books", "music", "podcasts", "games", "people"] as const;
export type SuggestionKind = (typeof SUGGESTION_KINDS)[number];

const MAX_PER_TURN = 3;
// Room for the three sentences asked for, in French, with their names and
// dates: at 500 a note for the entry was cut in the middle of a word.
const NOTE_MAX_CHARS = 900;
const MAX_CANDIDATES = 5;

export interface Candidate {
  id: string;
  title: string;
  year: number | null;
  subtitle: string;
  image: string;
  /** An album found for a song: the song's title as the album lists it. */
  track?: string;
}

export interface EntrySuggestion {
  id: string;
  member_id: string;
  conversation_id: string;
  message_id: string | null;
  /** A garden collection: one of SUGGESTION_KINDS, or the bound entry's own. */
  kind: string;
  key: string;
  title: string;
  year: number | null;
  subtitle: string | null;
  image: string | null;
  public: boolean;
  /** More than one possible identity: the member picks before keeping. */
  candidates: Candidate[];
  /** `<collection>/<locale>/<slug>` of the garden entry this is, when there is one. */
  existing: string | null;
  /** A book of the household's library with no fiche yet: keeping it opens
   *  one tied to that book (its key is `calibre:<id>`). */
  in_library: boolean;
  note: string;
  state: "proposed" | "kept" | "dismissed";
  kept_path: string | null;
  created_at: string;
  updated_at: string;
  decided_at: string | null;
  /** The last term searched for it, once the member asked for another look. */
  query: string | null;
  /** Every candidate id already shown: a new look does not bring them back. */
  seen: string[];
  /** What the member typed, for a row of a batch (`text:<batch>`): no
   *  conversation behind it. */
  said: string | null;
}

/** What the pass says of one subject, before anything is resolved. */
export interface Named {
  kind: string;
  title: string;
  year?: number | null;
  creator?: string;
  public?: boolean;
  /** A song named: it is kept under its album, `title` (when the pass knows it). */
  track?: string;
  note: string;
}

function hydrate(row: any): EntrySuggestion {
  let candidates: Candidate[] = [];
  let seen: string[] = [];
  try { candidates = row.candidates ? JSON.parse(row.candidates) : []; } catch {}
  try { seen = row.seen ? JSON.parse(row.seen) : []; } catch {}
  // Rows filed before the copies were folded (14 October 2026) fold on read.
  return {
    ...row, public: !!row.public, candidates: distinct(candidates), query: row.query ?? null, seen, said: row.said ?? null,
    in_library: !row.existing && String(row.key).startsWith(LIBRARY_KEY),
  };
}

// ── A batch: what the member typed, with no conversation ─────────────────────
//
// Carnet's « Que voulez-vous ajouter ? » (3 November 2026): the member types
// « le dernier Houellebecq » and gets the list a conversation would have
// offered, kept, searched again and dismissed the same way. Its rows have no
// conversation: their conversation_id is `text:<batch>`, a value no
// conversation can have, so that every query by conversation — the list, the
// counts, the uniqueness of a subject — reads a batch as it reads a
// conversation, and no conversation ever sees them.

const BATCH_PREFIX = "text:";

/** The batch a row's conversation_id stands for, or null for a conversation. */
export function batchOf(conversationId: string): string | null {
  return conversationId.startsWith(BATCH_PREFIX) ? conversationId.slice(BATCH_PREFIX.length) : null;
}

/** The conversation_id a batch's rows are filed under. */
export function batchKey(batch: string): string {
  return `${BATCH_PREFIX}${batch}`;
}

// ── A conversation held from an entry ───────────────────────────────────────

/** The caller's own entry under this ref, as `<collection>/<locale>/<slug>` —
 *  or null: malformed, not a kind that is kept here, or not in their garden. */
export function ownEntryRef(memberId: string, ref: string): string | null {
  // `@<owner>/<collection>/<locale>/<slug>`: an entry another member shared
  // with this one — the id Carnet's list gives it. Held as such, and read in
  // the owner's garden (composer/fiches.ts reaches the fiche the same way).
  const shared = ref.match(/^@([A-Za-z0-9][A-Za-z0-9._-]*)\/(.+)$/);
  if (shared) {
    const owner = db.query(`SELECT id FROM users WHERE username = ?`).get(shared[1]!) as { id: string } | null;
    if (!owner || owner.id === memberId) return owner ? ownEntryRef(memberId, shared[2]!) : null;
    const found = entryIn(owner.id, shared[2]!);
    if (!found || !sharedWithMember(owner.id, found, memberId)) return null;
    return `@${shared[1]}/${refOf(found)}`;
  }
  const entry = entryIn(memberId, ref);
  return entry ? refOf(entry) : null;
}

/**
 * The library book behind an entry held from Carnet, when the member has
 * started reading it: its Calibre id, for the conversation to load it on the
 * `progress` scope beside the fiche. Without it the conversation had the
 * fiche's title and nothing of where the reader was, though Carnet had
 * recorded it seconds before (15 November 2026, issue #41).
 *
 * Null when the fiche names no book, the member's library does not hold it,
 * or they have not reached a body chapter yet: a book not started loads
 * nothing on that scope anyway, and would only clutter the context. The
 * caller's own entries only — a shared entry's id is its owner's library's.
 */
export function startedBookOf(memberId: string, entryRef: string): number | null {
  if (entryRef.startsWith("@")) return null;
  const entry = entryIn(memberId, entryRef);
  const garden = gardenFor(memberId);
  if (!entry || entry.collection !== "books" || !garden) return null;
  const id = Number(readFace(garden, entry.fiche?.file)?.meta.calibre_id);
  if (!Number.isInteger(id) || id <= 0) return null;
  const book = resolveBookItem(memberId, { type: "book", id, scope: { mode: "progress" } });
  return !book.missing && (book.progressChapter ?? -1) >= 0 ? id : null;
}

/** The entry under `<collection>/<locale>/<slug>` in a member's garden. */
function entryIn(memberId: string, ref: string): GardenEntry | null {
  const [collection, locale, slug, ...rest] = ref.split("/");
  if (rest.length || !collection || !locale || !slug) return null;
  const garden = gardenFor(memberId);
  if (!garden) return null;
  return listGardenEntries(garden).find((e) => e.collection === collection && e.locale === locale && e.slug === slug) ?? null;
}

function sharedWithMember(ownerId: string, e: GardenEntry, memberId: string): boolean {
  return isSharedWith(memberId, { owner_id: ownerId, collection: e.collection, locale: e.locale, slug: e.slug });
}

/** What the Maurice app shows of the entry a conversation is held from: the
 *  card at the head of its thread, which opens the entry in Carnet — or, for
 *  an article, its page in the browser (`url`, with the publication and the
 *  excerpt the card shows). Shown to
 *  whoever reaches the entry: its owner (`ref` is then theirs), or a member it
 *  is shared with (`ref` is `@<owner>/…`, Carnet's id for it) — the friend in
 *  a conversation given from another household, say. Null for anyone else. */
export function heldEntry(viewerId: string, conversationId: string): {
  ref: string; collection: string; title: string; image: string | null; web_path: string | null;
  url: string | null; site: string | null; description: string | null;
} | null {
  const convo = getConversation(conversationId, viewerId);
  const held = convo?.entry_ref;
  if (!convo || !held) return null;
  const at = held.match(/^@([A-Za-z0-9][A-Za-z0-9._-]*)\/(.+)$/);
  const ownerRow = at
    ? (db.query(`SELECT id, username FROM users WHERE username = ?`).get(at[1]!) as { id: string; username: string } | null)
    : (db.query(`SELECT id, username FROM users WHERE id = ?`).get(convo.user_id) as { id: string; username: string } | null);
  if (!ownerRow) return null;
  const entry = entryIn(ownerRow.id, at ? at[2]! : held);
  const garden = entry ? gardenFor(ownerRow.id) : null;
  if (!entry || !garden) return null;
  const mine = ownerRow.id === viewerId;
  if (!mine && !sharedWithMember(ownerRow.id, entry, viewerId)) return null;
  return {
    ref: mine ? refOf(entry) : `@${ownerRow.username}/${refOf(entry)}`, collection: entry.collection, title: entry.title,
    image: openImage(garden, entry.image),
    web_path: mine ? entry.card?.web_path ?? entry.fiche?.web_path ?? null : null,
    ...sourceOf(garden, entry),
  };
}

/** Where an entry came from on the web, from its fiche's `meta`: the page an
 *  article was saved from, its publication, its excerpt. Nulls for an entry
 *  with no page of origin (a book, a note). */
function sourceOf(garden: GardenRef, entry: GardenEntry): { url: string | null; site: string | null; description: string | null } {
  const none = { url: null, site: null, description: null };
  if (!entry.fiche) return none;
  let meta: Record<string, unknown> = {};
  try {
    meta = (parseFiche(fs.readFileSync(path.join(garden.root, entry.fiche.file), "utf-8"))?.frontmatter.meta ?? {}) as Record<string, unknown>;
  } catch {
    return none;
  }
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const url = text(meta.url);
  if (!url || !/^https?:\/\//i.test(url)) return none;
  return { url, site: text(meta.publication), description: text(meta.excerpt) };
}

/**
 * Let go of the entry a conversation is held from (20 November 2026): the
 * member takes the entry's tile off the composer before saying anything. The
 * conversation becomes an ordinary one — nothing of it will be kept on the
 * fiche — and what holding it had put in its context goes too: the fiche,
 * and the book that came with it on the member's progress. Anything else the
 * member attached stays.
 *
 * Only the member's own conversation, and only while nothing was said: a
 * conversation that has gone on is already part of the entry's history.
 */
export function releaseEntry(memberId: string, conversationId: string): "released" | "not_found" | "started" {
  const convo = getConversation(conversationId, memberId);
  if (!convo || convo.user_id !== memberId) return "not_found";
  const ref = convo.entry_ref;
  if (!ref) return "released";
  if (db.query(`SELECT 1 FROM messages WHERE conversation_id = ? LIMIT 1`).get(conversationId)) return "started";
  const own = ref.startsWith("@") ? null : ref;
  const book = own ? startedBookOf(memberId, own) : null;
  const items = getSpec(memberId, conversationId).items;
  const kept = items.filter((it) => {
    if (it.type === "fiche" && String(it.id) === `${ref}-fiche`) return false;
    if (it.type === "book" && (it.scope?.mode === "progress" || (book != null && String(it.id) === String(book)))) return false;
    return true;
  });
  db.transaction(() => {
    db.run(`UPDATE conversations SET entry_ref = NULL WHERE id = ?`, [conversationId]);
    if (kept.length !== items.length) {
      const spec = { items: kept, resolved_at: new Date().toISOString() };
      db.run(`UPDATE composer_specs SET spec_json = ?, updated_at = datetime('now') WHERE conversation_id = ? AND account_id = ?`,
        [JSON.stringify(spec), conversationId, memberId]);
    }
  })();
  return "released";
}

/** The entry a conversation is held from, when it is and the entry is still there. */
export function boundEntry(memberId: string, conversationId: string): GardenEntry | null {
  const ref = getConversation(conversationId, memberId)?.entry_ref;
  const garden = ref ? gardenFor(memberId) : null;
  if (!ref || !garden) return null;
  const [collection, locale, slug] = ref.split("/");
  return listGardenEntries(garden).find((e) => e.collection === collection && e.locale === locale && e.slug === slug) ?? null;
}

const refOf = (e: GardenEntry) => `${e.collection}/${e.locale}/${e.slug}`;

// ── The pass ─────────────────────────────────────────────────────────────────

const SYSTEM = `You read one exchange between a person and their assistant, and decide whether it named anything worth an entry in that person's notebook.

An entry is a WORK or a PERSON, named in the exchange:
- movies, series, books, music (an album, or a song: it is kept under its album), podcasts, games
- people: someone public (an actor, an author) or someone the person knows, named by first and last name

Answer with JSON only: {"subjects": [...]}, at most ${MAX_PER_TURN}, most often none.

Each subject: {"kind": "movies|series|books|music|podcasts|games|people", "title": "...", "year": 2015, "creator": "...", "track": "...", "public": true, "note": "..."}
- "title": the work's usual title, or the person's full name. Never a first name alone.
- "year": the work's first release, when you are sure. Omit otherwise.
- "creator": the author, the artist, the director — when the exchange or common knowledge gives it. Omit for people.
- "track": for music only, when the exchange is about a song rather than an album: the song's title. "title" is then its album when you are sure of it, the song's title otherwise; "year" is omitted; the note names the song.
- "public": for people only. true for a public figure, false for someone from the person's own life.
- "note": one to three sentences, in the language THE PERSON wrote in — English if they wrote English, French if they wrote French — whatever the language of the examples below or of a name in the exchange; addressed to them: "you" in English; in French "tu" or "vous", as the assistant addresses them. Never "the person", "the user", "they".
  The note keeps what will be worth rereading in a year:
  - When the person brings something of their own to the subject — a work they read, watched or listened to, someone they met — and says what it stirred in them, the note says that first: why it struck them, what it brought back or made them think about, in their own terms and with the particulars they gave — their work, their practice, the people in their life they mentioned; then what the exchange made of it. Not a summary of the work: they know what it is about. For someone who wrote that a novel about a cook made them think of their grandmother's kitchen and of quitting their office job: "You read this novel thinking of your grandmother's kitchen and of wanting to leave your office job; …" (in French: "Tu as lu ce roman en pensant à la cuisine de ta grand-mère… ") — not "This novel tells the story of a cook".
  - When they asked for facts, the facts the reply gave, with the names and dates that make them worth rereading.
  Only what the exchange holds; add nothing of your own. Never "the exchange confirms", "the reply says", "the conversation" — the note is read without them.

What deserves an entry: what the exchange is ABOUT, and a person or work it gives a real fact on. Not every name passing through a list, not a company, a place, a product, a concept, a piece of software, a news event, a politician cited in passing.
The person asking about their own code, health, mail, money, schedule or plans: nothing.
A subject listed under "Already suggested" comes back only if this exchange says something new about it.
When in doubt, {"subjects": []}.`;

let completeWith: (req: AncillaryRequest) => Promise<AncillaryResult> = ancillaryComplete;
/** Tests replace the model. */
export function setSuggestionModel(fn: ((req: AncillaryRequest) => Promise<AncillaryResult>) | null): void {
  completeWith = fn ?? ancillaryComplete;
}

/** A note within its length, ending where a sentence does: one that runs
 *  over loses its last sentence, never the end of a word. */
export function clipNote(note: string, max = NOTE_MAX_CHARS): string {
  const text = note.trim();
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const stops = [...head.matchAll(/[.!?…](?=\s|$)/g)];
  const last = stops.at(-1);
  if (last && last.index! >= max / 2) return head.slice(0, last.index! + 1);
  return `${head.slice(0, head.lastIndexOf(" ")).replace(/[\s,;:]+$/, "")}…`;
}

/** The first JSON object in a model's answer — fenced, prefixed, or bare. */
export function parseNamed(text: string, alsoKind: string | null = null, noteRequired = true): Named[] {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return [];
  let parsed: any;
  try { parsed = JSON.parse(text.slice(start, end + 1)); } catch { return []; }
  const list = Array.isArray(parsed?.subjects) ? parsed.subjects : [];
  const out: Named[] = [];
  for (const s of list) {
    const kind = String(s?.kind ?? "");
    const title = String(s?.title ?? "").replace(/\s+/g, " ").trim();
    const note = clipNote(String(s?.note ?? ""));
    if (!((SUGGESTION_KINDS as readonly string[]).includes(kind) || kind === alsoKind) || !title || (noteRequired && !note)) continue;
    // A first name alone is nobody in particular.
    if (kind === "people" && title.split(" ").length < 2) continue;
    const year = Number.isInteger(s?.year) && s.year > 1000 && s.year < 2200 ? (s.year as number) : null;
    out.push({
      kind, title, year, note,
      creator: typeof s?.creator === "string" ? s.creator.trim() : "",
      public: kind === "people" ? s?.public !== false : true,
      ...(kind === "music" && typeof s?.track === "string" && s.track.trim()
        ? { track: s.track.replace(/\s+/g, " ").trim(), year: null }
        : {}),
    });
    if (out.length === MAX_PER_TURN) break;
  }
  return out;
}

async function nameSubjects(
  memberId: string, conversationId: string, question: string, reply: string, bound: GardenEntry | null,
): Promise<Named[]> {
  const already = (db
    .query(`SELECT title FROM entry_suggestions WHERE conversation_id = ? ORDER BY created_at`)
    .all(conversationId) as Array<{ title: string }>).map((r) => r.title);
  // Held from an entry of their notebook: what the exchange came to for that
  // entry is kept apart — the conversation's summary, in its fiche, asked for
  // from there (data-api/services/entryConversations.ts) — so it is not named
  // here (19 October 2026: the note "for this entry" said the same thing
  // shorter, one reply at a time). What else it touched still is.
  const about = bound
    ? `This exchange is held from the person's notebook entry "${bound.title}" (kind: ${bound.collection}). ` +
      `Do NOT name that entry itself: what the exchange says about it is kept elsewhere. ` +
      `Name only the other works and people it gives something on.\n\n`
    : "";
  const prompt =
    about +
    (already.length ? `Already suggested: ${already.join("; ")}\n\n` : "") +
    `THE PERSON:\n${question.slice(0, 2000)}\n\nTHE ASSISTANT:\n${reply.slice(0, 6000)}` +
    // Read last: with reasoning off, a small model otherwise takes the
    // language of the instructions' one example (26 October 2026: an English
    // exchange about Totoro got a French note).
    `\n\nWrite each "note" in the language of THE PERSON's message above.`;
  const result = await completeWith({
    memberId,
    invocation: "entry_suggest",
    system: SYSTEM,
    prompt,
    maxTokens: 1200,
    temperature: 0,
    reasoning: "none",
  });
  recordSpend(result.usage, memberId, null, "suggestions");
  return parseNamed(result.text);
}

// ── Resolution ───────────────────────────────────────────────────────────────

/** Accents, case, punctuation and a leading article aside. */
export function normalise(title: string): string {
  return title
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/^(the|a|an|le|la|les|l|un|une) /, "");
}

/** Two words at least, either order — the rule the people index applies. */
function sameName(a: string, b: string): boolean {
  const ta = normalise(a).split(" ").filter(Boolean).sort();
  const tb = normalise(b).split(" ").filter(Boolean).sort();
  return ta.length >= 2 && ta.length === tb.length && ta.every((t, i) => t === tb[i]);
}

function entryYear(garden: GardenRef, e: GardenEntry): number | null {
  const file = e.fiche?.file ?? e.card?.file;
  if (!file) return null;
  try {
    const fm = parseFiche(fs.readFileSync(path.join(garden.root, file), "utf-8"))?.frontmatter ?? {};
    const y = Number(fm.meta?.year ?? fm.year);
    return Number.isInteger(y) ? y : null;
  } catch { return null; }
}

/** The member's own entry on this subject, if they have one. */
export function findInGarden(garden: GardenRef, named: Named): GardenEntry | null {
  const entries = listGardenEntries(garden).filter((e) => e.collection === named.kind);
  const hits = named.kind === "people"
    ? entries.filter((e) => sameName(e.title, named.title))
    // A book is named with its subtitle or without: « The Gene » either way.
    : named.kind === "books"
      ? entries.filter((e) => bookKey(e.title) === bookKey(named.title))
      : entries.filter((e) => normalise(e.title) === normalise(named.title));
  if (hits.length <= 1 || !named.year) return hits[0] ?? null;
  // Two entries under one title (a film and its remake): the year decides.
  return hits.find((e) => entryYear(garden, e) === named.year) ?? hits[0]!;
}

/** The garden's authenticated image path as the open twin an AsyncImage can load. */
function openImage(garden: GardenRef, image: string | null): string | null {
  if (!image) return null;
  const prefix = `/images/${garden.username}/resources/`;
  if (!image.startsWith(prefix)) return /^https?:\/\//.test(image) ? image : null;
  const rest = image.slice(prefix.length);
  if (!fs.existsSync(path.join(garden.root, "images", "resources", rest))) return null;
  return `/api/garden-images/${garden.username}/${rest}`;
}

const SEARCH_TOOL: Record<string, string> = {
  movies: "search_movie", series: "search_series", books: "search_book", music: "search_album",
  podcasts: "search_podcast", games: "search_game", people: "search_person",
};

/** The argument `open_fiche` pins the exact work with, per collection. */
const ID_ARG: Record<string, { name: string; integer: boolean } | undefined> = {
  movies: { name: "tmdb_id", integer: true },
  series: { name: "tmdb_id", integer: true },
  books: { name: "google_books_id", integer: false },
  podcasts: { name: "podcastindex_id", integer: true },
  games: { name: "igdb_id", integer: true },
  music: { name: "musicbrainz_id", integer: false },
  // The person picked is the one filed: a name alone would be searched again,
  // and answer whoever comes first under it.
  people: { name: "wikidata_id", integer: false },
};

type GardenCall = (memberId: string, tool: string, args: Record<string, unknown>) => Promise<any>;

async function gatewayCall(memberId: string, tool: string, args: Record<string, unknown>): Promise<any> {
  const session = await McpSession.open(memberId);
  const { text, isError } = await session.callTool(`garden__${tool}`, args);
  if (isError) throw new Error(text || `${tool} failed`);
  // A tool that raised answers in plain words, not JSON: `Error: HTTP Error 503…`.
  if (text.startsWith("Error: ")) throw new Error(text.slice("Error: ".length));
  const parsed = JSON.parse(text);
  if (parsed?.error) throw new Error(String(parsed.error));
  return parsed;
}

let gardenCall: GardenCall = gatewayCall;
/** Tests replace the garden tool. */
export function setGardenCall(fn: GardenCall | null): void {
  gardenCall = fn ?? gatewayCall;
}

async function searchProvider(memberId: string, named: Named, locale: string): Promise<Candidate[]> {
  // A song is found through its recordings, and answers the albums it is on.
  if (named.kind === "music" && named.track) {
    const found = await searchCall(memberId, "music", { track: named.track, ...(named.creator ? { artist: named.creator } : {}) }, MAX_CANDIDATES);
    // The album the pass named, when it is among them, first. Not the song's own
    // title standing in for an album it did not know: that is the single's.
    const album = normalise(named.title);
    if (album === normalise(named.track)) return found;
    return [...found.filter((c) => normalise(c.title) === album), ...found.filter((c) => normalise(c.title) !== album)];
  }
  const args: Record<string, unknown> = named.kind === "people"
    ? { name: named.title, limit: MAX_CANDIDATES }
    : { title: named.title, limit: MAX_CANDIDATES };
  if (named.year && ["movies", "series", "games", "music"].includes(named.kind)) args.year = named.year;
  if (named.creator && named.kind === "books") { args.author = named.creator; args.locale = locale; }
  if (named.creator && named.kind === "music") args.artist = named.creator;
  // Podcast Index takes one term: "The Daily" alone is a page of sports
  // dailies, "The Daily The New York Times" is the show.
  if (named.creator && named.kind === "podcasts") {
    const found = await searchCall(memberId, named.kind, { ...args, title: `${named.title} ${named.creator}` }, MAX_CANDIDATES);
    if (found.length) return found;
  }
  return searchCall(memberId, named.kind, args, MAX_CANDIDATES);
}

/** A free term, as the member typed it or Maurice rephrased it: no year, no
 *  author — the term says what it says. */
async function searchTerm(memberId: string, kind: string, term: string, locale: string, limit: number): Promise<Candidate[]> {
  const args: Record<string, unknown> = kind === "people" ? { name: term, limit } : { title: term, limit };
  if (kind === "books") args.locale = locale;
  const found = await searchCall(memberId, kind, args, limit);
  // No album by that name: it may be a song's, which answers its albums.
  if (!found.length && kind === "music") return searchCall(memberId, kind, { track: term, limit }, limit);
  return found;
}

async function searchCall(memberId: string, kind: string, args: Record<string, unknown>, limit: number): Promise<Candidate[]> {
  const tool = SEARCH_TOOL[kind];
  if (!tool) return [];
  const card = await gardenCall(memberId, tool, args);
  const rows = Array.isArray(card?.results) ? card.results : [];
  return rows.slice(0, limit).map((r: any) => ({
    id: String(r?.id ?? ""),
    title: String(r?.title ?? ""),
    year: Number.isInteger(Number(r?.year)) && Number(r?.year) > 0 ? Number(r.year) : null,
    subtitle: String(r?.subtitle ?? ""),
    image: String(r?.image ?? ""),
    ...(r?.track ? { track: String(r.track) } : {}),
  })).filter((c: Candidate) => c.id && c.title);
}

const PROVIDER: Record<string, string> = {
  movies: "TMDB", series: "TMDB", books: "Google Books", podcasts: "Podcast Index", games: "IGDB", music: "MusicBrainz",
};

/**
 * Pin a fiche filed under its title alone — its provider had no key, or was
 * down, the day it was made — to the work it names, and have the garden fetch
 * that work's metadata into it. Only when the provider's first answer is
 * surely the one: a stranger's cover is worse than none. Answers null once
 * pinned, or why it could not be, in words for the member.
 */
export async function pinFiche(
  memberId: string, ref: { collection: string; locale: string; slug: string }, title: string, year: number | null,
): Promise<string | null> {
  const idArg = ID_ARG[ref.collection];
  const provider = PROVIDER[ref.collection];
  if (!idArg || !provider) return null;
  const named: Named = { kind: ref.collection, title, year, note: "" };
  let found: Candidate[];
  try {
    found = distinct(await searchProvider(memberId, named, ref.locale));
  } catch (err) {
    const message = (err as Error).message;
    // Every provider without a key says so the same way, naming the dashboard.
    return /Other API keys/.test(message)
      ? `${provider} has no key in this household: an administrator adds one in the dashboard, under Other API keys.`
      : `${provider} could not be reached (${message}).`;
  }
  if (!found.length) return `${provider} knows nothing called “${title}”.`;
  if (!confident(named, found)) return `${provider} cannot tell for sure which “${title}” this is: ask Maurice to pick it.`;
  const id = found[0]!.id;
  try {
    await gardenCall(memberId, "update_fiche", {
      resource_collection: ref.collection, resource_id: ref.slug, locale: ref.locale,
      [idArg.name]: idArg.integer ? Number(id) : id,
    });
  } catch (err) {
    return `${provider} could not be read (${(err as Error).message}).`;
  }
  return null;
}

/**
 * One row per work: a catalogue lists the copies of a feed or the reprints of
 * a book under the same title and maker, which read as a list of identical
 * lines (three "The Daily · The New York Times"). The first stands for all.
 */
const workKey = (c: Candidate) => `${normalise(c.title)}|${normalise(c.subtitle)}|${c.year ?? ""}`;

export function distinct(candidates: Candidate[]): Candidate[] {
  const seen = new Set<string>();
  return candidates.filter((c) => {
    const key = workKey(c);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The candidates as offered: one per work, and only the first when it is
 *  surely the one named. */
function settle(named: Named, found: Candidate[]): Candidate[] {
  const list = distinct(found);
  return confident(named, list) ? [list[0]!] : list;
}

/**
 * Is the first candidate the subject, without asking? Its title is the one
 * named, and nothing else in the list could be it too: the year agrees when
 * one was named, and no other candidate carries the same title otherwise.
 */
export function confident(named: Named, candidates: Candidate[]): boolean {
  const top = candidates[0];
  if (!top) return false;
  // A song: the album named is among those it is on, or the artist named sings it.
  if (named.track) {
    const album = normalise(named.title);
    if (album !== normalise(named.track) && normalise(top.title) === album) return true;
    const artist = named.creator ? normalise(named.creator) : "";
    return !!artist && normalise(top.subtitle).includes(artist);
  }
  const same = (c: Candidate) => named.kind === "people" ? sameName(c.title, named.title) : normalise(c.title) === normalise(named.title);
  if (!same(top)) return false;
  if (named.year && top.year) return Math.abs(named.year - top.year) <= 1;
  // The maker named agrees: the copies of a feed or the editions of a book
  // that follow it under the same title are the same work.
  const maker = named.creator ? normalise(named.creator) : "";
  if (maker && top.subtitle && normalise(top.subtitle).includes(maker)) return true;
  return candidates.filter(same).length === 1;
}

/** The key of a library book no fiche holds yet: `calibre:<id>`. */
const LIBRARY_KEY = "calibre:";

interface Resolved {
  key: string;
  title: string;
  year: number | null;
  subtitle: string | null;
  image: string | null;
  existing: string | null;
  candidates: Candidate[];
}

async function resolve(
  memberId: string, garden: GardenRef, named: Named, locale: string, bound: GardenEntry | null,
): Promise<Resolved> {
  // 0. The entry the conversation is held from, named by its own title.
  const isBound = bound && bound.collection === named.kind &&
    (named.kind === "people" ? sameName(bound.title, named.title) : normalise(bound.title) === normalise(named.title));
  // 1. The member's garden. A hit asks no provider anything.
  const entry = isBound ? bound : findInGarden(garden, named);
  if (entry) {
    const ref = `${entry.collection}/${entry.locale}/${entry.slug}`;
    return {
      key: ref, title: entry.title, year: entryYear(garden, entry), subtitle: named.creator || null,
      image: openImage(garden, entry.image), existing: ref, candidates: [],
    };
  }
  // 1b. A book of the household's library: the member has it, whether or not
  //     a fiche says so yet. No provider either.
  if (named.kind === "books") {
    const held = await libraryBook(garden, named);
    if (held) return held;
  }
  const plain: Resolved = {
    key: `title:${normalise(named.title)}`, title: named.title, year: named.year ?? null,
    subtitle: named.creator || null, image: null, existing: null, candidates: [],
  };
  // 3. Someone from the member's own life: no lookup. A homonym on Wikidata
  //    is worse than a fiche with a name and nothing else.
  if (named.kind === "people" && !named.public) return plain;
  // 2. The provider.
  let candidates: Candidate[] = [];
  try {
    candidates = await searchProvider(memberId, named, locale);
  } catch (err) {
    // No key, a provider down: the suggestion stands on its title alone.
    console.warn(`[suggest] ${named.kind} lookup failed (${(err as Error).message})`);
    return plain;
  }
  if (!candidates.length) return plain;
  candidates = distinct(candidates);
  if (confident(named, candidates)) {
    const top = candidates[0]!;
    return {
      key: `id:${top.id}`, title: top.title, year: top.year, subtitle: top.subtitle || named.creator || null,
      image: top.image || null, existing: null, candidates: [top],
    };
  }
  return { ...plain, image: candidates[0]!.image || null, candidates };
}

/**
 * The library's book a conversation names, when its title and author name
 * one book only: the fiche already tied to it (under whatever title), or the
 * book itself, kept as a fiche tied to it.
 */
async function libraryBook(garden: GardenRef, named: Named): Promise<Resolved | null> {
  const { bookFor, loadLibrary, matchBook, readFace } = await shelf();
  const lib = loadLibrary();
  const { book } = matchBook(lib, named.title, named.creator);
  if (!book) return null;
  const author = book.authors.join(", ") || named.creator || null;
  const entry = listGardenEntries(garden).find(
    (e) => e.collection === "books" && bookFor(lib, e.title, readFace(garden, e.fiche?.file))?.id === book.id,
  );
  if (entry) {
    const ref = refOf(entry);
    return {
      key: ref, title: entry.title, year: entryYear(garden, entry), subtitle: author,
      image: openImage(garden, entry.image), existing: ref, candidates: [],
    };
  }
  const id = `${LIBRARY_KEY}${book.id}`;
  return {
    key: id, title: book.title, year: named.year ?? null, subtitle: author, image: null, existing: null,
    candidates: [{ id, title: book.title, year: named.year ?? null, subtitle: author ?? "", image: "" }],
  };
}

// ── The store ────────────────────────────────────────────────────────────────

function decidedElsewhere(memberId: string, kind: string, key: string, state: "dismissed" | "kept"): boolean {
  return !!db
    .query(`SELECT 1 FROM entry_suggestions WHERE member_id = ? AND kind = ? AND key = ? AND state = ? LIMIT 1`)
    .get(memberId, kind, key, state);
}

/**
 * File what the pass named. Returns true when the conversation's list changed.
 * - Dismissed anywhere by this member: never again.
 * - Already in this conversation: the note moves on; a kept row comes back
 *   as a note to add, since the pass only names it again for something new.
 */
function record(
  memberId: string, conversationId: string, messageId: string | null, named: Named, r: Resolved, said: string | null = null,
): boolean {
  // A refusal is of a subject. A note turned down on an entry they already
  // have says nothing about the next note on it. Typed by the member, it is
  // asked for: an earlier refusal does not hide it.
  if (!said && !r.existing && decidedElsewhere(memberId, named.kind, r.key, "dismissed")) return false;
  const here = db
    .query(`SELECT id, state, note FROM entry_suggestions WHERE conversation_id = ? AND kind = ? AND key = ?`)
    .get(conversationId, named.kind, r.key) as { id: string; state: string; note: string } | null;
  if (here) {
    if (here.note === named.note) return false;
    // A kept entry is in the garden now: the row turns into a note for it.
    const existing = db.query(`SELECT kept_path, existing FROM entry_suggestions WHERE id = ?`).get(here.id) as any;
    db.run(
      `UPDATE entry_suggestions SET note = ?, message_id = ?, state = 'proposed', existing = ?, decided_at = NULL, updated_at = datetime('now') WHERE id = ?`,
      [named.note, messageId, existing?.kept_path ?? existing?.existing ?? null, here.id],
    );
    return true;
  }
  db.run(
    `INSERT INTO entry_suggestions (id, member_id, conversation_id, message_id, kind, key, title, year, subtitle, image, public, candidates, existing, note, said)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      crypto.randomUUID(), memberId, conversationId, messageId, named.kind, r.key, r.title, r.year, r.subtitle, r.image,
      named.public === false ? 0 : 1, r.candidates.length ? JSON.stringify(r.candidates) : null, r.existing, named.note, said,
    ],
  );
  return true;
}

export function suggestionsFor(memberId: string, conversationId: string): EntrySuggestion[] {
  return (db
    .query(
      `SELECT * FROM entry_suggestions WHERE member_id = ? AND conversation_id = ? AND state != 'dismissed'
       ORDER BY CASE state WHEN 'proposed' THEN 0 ELSE 1 END, updated_at DESC, rowid DESC`,
    )
    .all(memberId, conversationId) as any[]).map(hydrate);
}

function countIn(memberId: string, conversationId: string, state: "proposed" | "kept"): number {
  const row = db
    .query(`SELECT COUNT(*) AS n FROM entry_suggestions WHERE member_id = ? AND conversation_id = ? AND state = ?`)
    .get(memberId, conversationId, state) as { n: number };
  return row.n;
}

export function pendingCount(memberId: string, conversationId: string): number {
  return countIn(memberId, conversationId, "proposed");
}

export function keptCount(memberId: string, conversationId: string): number {
  return countIn(memberId, conversationId, "kept");
}

/** Tell the member's devices the conversation's list moved: how many wait,
 *  how many were kept — what the header's mark draws. */
function announce(memberId: string, conversationId: string): void {
  // A batch has no header to draw a mark in: its client holds the list.
  if (batchOf(conversationId)) return;
  publishToUser(memberId, {
    type: "suggestions",
    conversationId,
    count: pendingCount(memberId, conversationId),
    kept: keptCount(memberId, conversationId),
  });
}

function own(memberId: string, id: string): EntrySuggestion | null {
  const row = db.query(`SELECT * FROM entry_suggestions WHERE id = ? AND member_id = ?`).get(id, memberId);
  return row ? hydrate(row) : null;
}

// ── After a turn ─────────────────────────────────────────────────────────────

/** Who gets suggestions: a member, alone with Maurice, in a conversation of
 *  their own making, with a garden to keep things in. */
export function eligible(memberId: string, conversationId: string): boolean {
  if (isGuest(memberId) || getUser(memberId)?.is_child) return false;
  if (countParticipants(conversationId) > 1) return false;
  const convo = getConversation(conversationId, memberId);
  if (!convo || convo.opened_by === "maurice") return false;
  const garden = gardenFor(memberId);
  return !!garden && fs.existsSync(garden.root);
}

/** The side of the garden a new fiche is filed on: the member's language,
 *  of the two the garden has. */
function gardenLocale(memberId: string): string {
  return userLocale(memberId) === "fr" ? "fr" : "en";
}

/** The whole pass for one turn. Exported for tests; the route calls the
 *  fire-and-forget wrapper below. Returns how many rows changed. */
export async function suggestForTurn(
  memberId: string, conversationId: string, messageId: string | null, question: string, reply: string,
): Promise<number> {
  if (!question.trim() || !reply.trim() || !eligible(memberId, conversationId)) return 0;
  await fileCompanionBook(memberId, conversationId);
  const bound = boundEntry(memberId, conversationId);
  const named = await nameSubjects(memberId, conversationId, question, reply, bound);
  if (!named.length) return 0;
  const garden = gardenFor(memberId)!;
  const locale = gardenLocale(memberId);
  // What the conversation is about — the entry it is held from, the fiches
  // loaded as its context — gets no note from here: its result is the
  // conversation's summary on that fiche.
  const about = aboutRefs(memberId, conversationId, bound);
  let changed = 0;
  for (const n of named) {
    const r = await resolve(memberId, garden, n, locale, bound);
    if (r.existing && about.has(r.existing)) continue;
    if (record(memberId, conversationId, messageId, n, r)) changed++;
  }
  if (changed) announce(memberId, conversationId);
  return changed;
}

/**
 * A reading companion's conversation is about its book: the book gets its
 * fiche, tied to it, the first time — and the conversation is held from it,
 * so that the book is never offered from there, and what was said of it is
 * filed on that fiche, as for a conversation opened from Carnet's page.
 */
async function fileCompanionBook(memberId: string, conversationId: string): Promise<void> {
  const convo = getConversation(conversationId, memberId);
  if (!convo?.maurice_id || convo.entry_ref) return;
  const companion = getMaurice(convo.maurice_id);
  const bookId = companion ? Number(companionBookId(companion)) : NaN;
  if (!Number.isInteger(bookId)) return;
  const garden = gardenFor(memberId);
  if (!garden) return;
  try {
    const { entryForBook } = await bookFiches();
    const r = await entryForBook(memberId, garden, bookId, gardenLocale(memberId));
    const ref = `${r.collection}/${r.locale}/${r.slug}`;
    db.run(`UPDATE conversations SET entry_ref = ? WHERE id = ? AND entry_ref IS NULL`, [ref, conversationId]);
    linkConversation(memberId, conversationId, ref);
  } catch (err) {
    console.warn(`[suggest] the companion's book could not be filed (${(err as Error).message})`);
  }
}

/** The entries a conversation is about: the one it is held from, and those
 *  whose fiche the member loaded in its composer. */
function aboutRefs(memberId: string, conversationId: string, bound: GardenEntry | null): Set<string> {
  const refs = new Set<string>([...(bound ? [refOf(bound)] : []), ...entriesOf(memberId, conversationId)]);
  const rows = db
    .query(
      `SELECT json_extract(j.value, '$.id') AS id
       FROM composer_specs s, json_each(s.spec_json, '$.items') j
       WHERE s.conversation_id = ? AND s.account_id = ? AND json_extract(j.value, '$.type') = 'fiche'`,
    )
    .all(conversationId, memberId) as Array<{ id: string | null }>;
  for (const r of rows) if (r.id) refs.add(String(r.id).replace(/-fiche$/, ""));
  return refs;
}

// ── What the member typed ───────────────────────────────────────────────────

/** How long a typed request may be: a title, a name, a line — not a text. */
export const TEXT_MAX_CHARS = 500;

const NAME_SYSTEM = `A person typed, in their notebook, something they want to add to it: a work or a person. Name what they mean.

An entry is a WORK or a PERSON:
- movies, series, books, music (an album, or a song: it is kept under its album), podcasts, games
- people: someone public (an actor, an author) or someone the person knows, named by first and last name

Answer with JSON only: {"subjects": [...]}, at most ${MAX_PER_TURN}, the likeliest first.

Each subject: {"kind": "movies|series|books|music|podcasts|games|people", "title": "...", "year": 2015, "creator": "...", "track": "...", "public": true}
- "title": the work's usual title, or the person's full name. When they describe a work rather than title it — "the latest Houellebecq", "the film with the shark" — the title of the work it is, when you are sure. A season or an episode of a series is the series.
- "year": the work's first release, when you are sure. Omit otherwise.
- "creator": the author, the artist, the director — when the text or common knowledge gives it. Omit for people.
- "track": for music only, when they mean a song rather than an album: the song's title; "title" is then its album when you are sure of it, the song's title otherwise.
- "public": for people only. true for a public figure, false for someone from the person's own life.
One subject when the text says which work or person it is. Two or three only when it could equally be several (a novel and its film), never to pad the list.
Nothing that is not a work or a person — a place, a product, a task, a question: {"subjects": []}.`;

export interface TextRefusal {
  status: 400 | 402 | 403 | 413;
  code: "empty_text" | "text_too_long" | "not_eligible" | "ai_consent_required" | "budget";
  error: string;
}

/**
 * Why this member's typed request cannot run now, or null. The same gates as
 * a turn's pass: a member, not a guest nor a child, with a garden; a provider
 * they agreed to send their words to (ancillaryComplete refuses it too); and
 * the household's caps — weighed before a turn's reply, whose pass follows
 * it; here there is no reply, so they are weighed before the pass itself.
 */
export function textRefusal(memberId: string, text: string): TextRefusal | null {
  const typed = text.trim();
  if (!typed) return { status: 400, code: "empty_text", error: "text is required" };
  if (typed.length > TEXT_MAX_CHARS) {
    return { status: 413, code: "text_too_long", error: `text is too long (${TEXT_MAX_CHARS} characters at most)` };
  }
  const garden = gardenFor(memberId);
  if (isGuest(memberId) || getUser(memberId)?.is_child || !garden || !fs.existsSync(garden.root)) {
    return { status: 403, code: "not_eligible", error: "not available for this member" };
  }
  const modelId = ancillaryModel("entry_suggest");
  const model = getModel(modelId);
  // A model the household's list does not hold has no provider to ask about.
  if (!model) return { status: 403, code: "not_eligible", error: "no model available for this" };
  const provider = model.provider;
  if (model.tier !== "local" && !aiAllowed(memberId, provider)) {
    return {
      status: 403, code: "ai_consent_required",
      error: t(userLocale(memberId), getConsent(memberId) ? "chat.ai_consent_required" : "chat.ai_consent_unanswered", providerInfo(provider).name),
    };
  }
  // The refusal's prose is the chat's own: no member's spending in it.
  const v = verdict(provider, modelId, 0, memberId);
  if (!v.ok) return { status: 402, code: "budget", error: v.reason ?? "budget reached" };
  return null;
}

/** Typed requests per member: each is a model call and up to three lookups. */
const TEXT_WINDOW_MS = 10 * 60_000;
const TEXT_PER_WINDOW = 20;
const textRequests = new Map<string, number[]>();

/** Count one typed request for the member: the seconds to wait before the
 *  next is allowed when they are past the limit, null when it may run. */
export function textRateLimit(memberId: string, now = Date.now()): number | null {
  const recent = (textRequests.get(memberId) ?? []).filter((at) => now - at < TEXT_WINDOW_MS);
  if (recent.length >= TEXT_PER_WINDOW) {
    textRequests.set(memberId, recent);
    return Math.max(1, Math.ceil((recent[0]! + TEXT_WINDOW_MS - now) / 1000));
  }
  recent.push(now);
  textRequests.set(memberId, recent);
  return null;
}

/** Tests start from no request counted. */
export function forgetTextRequests(): void {
  textRequests.clear();
}

/**
 * The pass on what the member typed, with no conversation: named by the
 * ancillary model, looked for in their garden first, then in the catalogues,
 * and filed as the rows of a new batch. Gate it with textRefusal first.
 * `locale` is the catalogues' language for a book (`fr` or `en`); the fiche
 * a keep opens is filed on the garden's side, as for a conversation.
 */
export async function suggestFromText(
  memberId: string, text: string, locale?: string | null,
): Promise<{ batch: string; named: number }> {
  const typed = text.replace(/\s+/g, " ").trim().slice(0, TEXT_MAX_CHARS);
  const batch = crypto.randomUUID();
  const result = await completeWith({
    memberId,
    invocation: "entry_suggest",
    system: NAME_SYSTEM,
    prompt: `THE PERSON TYPED:\n${typed}`,
    maxTokens: 600,
    temperature: 0,
    reasoning: "none",
  });
  recordSpend(result.usage, memberId, null, "suggestions");
  // Nothing was said of them: the rows carry no note.
  const named = parseNamed(result.text, null, false).map((n) => ({ ...n, note: "" }));
  if (!named.length) return { batch, named: 0 };
  const garden = gardenFor(memberId)!;
  const searchLocale = locale === "fr" || locale === "en" ? locale : gardenLocale(memberId);
  // The member waits for this one: the lookups run side by side.
  const resolved = await Promise.all(named.map((n) => resolve(memberId, garden, n, searchLocale, null)));
  const key = batchKey(batch);
  // Filed last to first: the list reads the newest row first, and the
  // likeliest subject is the model's first.
  for (let i = named.length - 1; i >= 0; i--) record(memberId, key, null, named[i]!, resolved[i]!, typed);
  return { batch, named: named.length };
}

// ── An article shared in the conversation ───────────────────────────────────
//
// The Maurice app's share sheet lays an article in a conversation as an
// ```article block: the member wants to understand something the article
// speaks of, not to read it — and may forget it after. So nothing is filed;
// but the article is offered at once behind the Carnet mark, and one gesture
// makes it an entry of their garden (19 October 2026).

/** The shared article an ```article block holds: its header lines, then its text. */
export function sharedArticleIn(content: string): { title: string; site: string; author: string; date: string; url: string; text: string } | null {
  const m = content.match(/^(`{3,})article\n([\s\S]*?)\n\1$/m);
  if (!m) return null;
  const [head, ...rest] = m[2]!.replace(/^\n+/, "").split("\n\n");
  const fields: Record<string, string> = {};
  for (const line of (head ?? "").split("\n")) {
    const at = line.indexOf(":");
    if (at > 0) fields[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  if (!fields.url || !/^https?:\/\//.test(fields.url)) return null;
  return {
    title: fields.title || fields.url, site: fields.site ?? "", author: fields.author ?? "",
    date: fields.date ?? "", url: fields.url, text: rest.join("\n\n").trim(),
  };
}

/**
 * Offer the article a message carries as an entry of the member's garden —
 * or, when it is one already, as the entry this conversation is about.
 * Returns whether the conversation's list changed.
 */
export async function offerSharedArticle(
  memberId: string, conversationId: string, messageId: string, content: string,
): Promise<boolean> {
  const article = sharedArticleIn(content);
  if (!article || !eligible(memberId, conversationId)) return false;
  const garden = gardenFor(memberId)!;
  const found = (await articles()).findArticleFiche(garden, article.url);
  const named: Named = { kind: "articles", title: article.title, year: null, note: "", creator: article.site, public: true };
  const changed = record(memberId, conversationId, messageId, named, {
    key: `url:${article.url}`, title: found?.title || article.title, year: null, subtitle: article.site || null,
    image: null, existing: found ? `articles/${found.locale}/${found.slug}` : null, candidates: [],
  });
  if (changed) announce(memberId, conversationId);
  return changed;
}

/**
 * Offer the entries whose fiche the member loaded in the composer: loading a
 * fiche is not yet talking about it, so it is offered behind the Carnet mark —
 * "Link" — and the member says. An offer for a fiche taken out of the context
 * before it was decided goes with it. Returns whether the list changed.
 */
export function offerContextEntries(memberId: string, conversationId: string): boolean {
  if (!eligible(memberId, conversationId)) return false;
  const garden = gardenFor(memberId)!;
  const inContext = new Set(
    (db
      .query(
        `SELECT json_extract(j.value, '$.id') AS id
         FROM composer_specs s, json_each(s.spec_json, '$.items') j
         WHERE s.conversation_id = ? AND s.account_id = ? AND json_extract(j.value, '$.type') = 'fiche'`,
      )
      .all(conversationId, memberId) as Array<{ id: string | null }>)
      .map((r) => String(r.id ?? "").replace(/-fiche$/, ""))
      .filter(Boolean),
  );
  const about = new Set(entriesOf(memberId, conversationId));
  const entries = listGardenEntries(garden);
  let changed = false;

  // Withdrawn: offers of this kind (a note-less row on an entry, keyed by its
  // ref) whose fiche is no longer in the context.
  const offered = db
    .query(
      `SELECT id, existing FROM entry_suggestions
       WHERE member_id = ? AND conversation_id = ? AND state = 'proposed' AND note = '' AND key = existing`,
    )
    .all(memberId, conversationId) as Array<{ id: string; existing: string }>;
  for (const o of offered) {
    if (inContext.has(o.existing)) continue;
    db.run(`DELETE FROM entry_suggestions WHERE id = ?`, [o.id]);
    changed = true;
  }

  for (const ref of inContext) {
    if (about.has(ref)) continue;
    const e = entries.find((x) => refOf(x) === ref);
    if (!e) continue;
    const named: Named = { kind: e.collection, title: e.title, year: null, note: "", public: true };
    if (record(memberId, conversationId, null, named, {
      key: ref, title: e.title, year: entryYear(garden, e), subtitle: null,
      image: openImage(garden, e.image), existing: ref, candidates: [],
    })) changed = true;
  }
  if (changed) announce(memberId, conversationId);
  return changed;
}

/** The text of a shared article, as a page the save can read: what the app
 *  took from the rendered page — past a paywall — rather than a fetch the
 *  site may refuse. */
function articleHtml(a: NonNullable<ReturnType<typeof sharedArticleIn>>): string {
  const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const meta = [
    `<meta property="og:title" content="${esc(a.title)}">`,
    a.site ? `<meta property="og:site_name" content="${esc(a.site)}">` : "",
    a.author ? `<meta name="author" content="${esc(a.author)}">` : "",
    a.date ? `<meta property="article:published_time" content="${esc(a.date)}">` : "",
    `<link rel="canonical" href="${esc(a.url)}">`,
  ].join("");
  const body = a.text.split(/\n{2,}/).map((p) => `<p>${esc(p.trim())}</p>`).join("\n");
  return `<!doctype html><html><head><title>${esc(a.title)}</title>${meta}</head><body><article><h1>${esc(a.title)}</h1>\n${body}</article></body></html>`;
}

type SavedArticle = Awaited<ReturnType<Awaited<ReturnType<typeof articles>>["saveArticleFiche"]>>;
const cleanThenSummarise = async (memberId: string, saved: SavedArticle): Promise<void> => {
  const { cleanAndStore } = await import("../../data-api/services/articleCleanup");
  const { scheduleArticleSummary } = await import("../../data-api/services/articleSummary");
  scheduleArticleSummary(memberId, saved, { first: () => cleanAndStore(memberId, saved) });
};
let afterArticleSave = cleanThenSummarise;
/** Tests leave the cleanup and the summary out: both call a model. */
export function setAfterArticleSave(fn: ((memberId: string, saved: SavedArticle) => Promise<void>) | null): void {
  afterArticleSave = fn ?? cleanThenSummarise;
}

/**
 * Keep an entry the conversation is about: an article shared in it, saved into
 * the garden first when it is not there yet, or an entry whose fiche is in its
 * context. The conversation is linked to it — its fiche gets the link to the
 * conversation, and later what it came to.
 */
async function keepAsAbout(memberId: string, s: EntrySuggestion): Promise<EntrySuggestion> {
  const garden = gardenFor(memberId);
  if (!garden) throw new SuggestionError("No notes for this member", 404);
  let ref = s.existing;
  if (!ref) {
    const message = s.message_id
      ? (db.query(`SELECT content FROM messages WHERE id = ?`).get(s.message_id) as { content: string } | null)
      : null;
    const article = message ? sharedArticleIn(message.content) : null;
    if (!article) throw new SuggestionError("the shared article is no longer in the conversation", 409);
    let saved;
    try {
      saved = await (await articles()).saveArticleFiche(memberId, {
        url: article.url, title: article.title, locale: gardenLocale(memberId), source_client: "maurice-share",
        ...(article.text ? { html: articleHtml(article) } : {}),
      });
    } catch (err) {
      throw new SuggestionError(`The article could not be saved: ${(err as Error).message}`, 502);
    }
    ref = `articles/${saved.locale}/${saved.slug}`;
    // As the share sheet's save does: cleaned, then summarised, after.
    if (!saved.duplicate && !saved.needs_capture) await afterArticleSave(memberId, saved);
  }
  // The conversation is about it from now on. The first entry so linked is
  // also the one the app shows it is about, when it was held from none.
  db.run(`UPDATE conversations SET entry_ref = ? WHERE id = ? AND entry_ref IS NULL`, [ref, s.conversation_id]);
  try {
    linkConversation(memberId, s.conversation_id, ref);
  } catch (err) {
    console.warn(`[suggest] link on the entry's fiche failed (${(err as Error).message})`);
  }
  db.run(
    `UPDATE entry_suggestions SET state = 'kept', kept_path = ?, existing = ?, decided_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
    [ref, ref, s.id],
  );
  announce(memberId, s.conversation_id);
  return own(memberId, s.id)!;
}

/** Never on the reply's path, never throwing into it. */
export function suggestInBackground(
  memberId: string, conversationId: string, messageId: string | null, question: string, reply: string,
): void {
  const pass = suggestForTurn(memberId, conversationId, messageId, question, reply)
    .then((n) => { if (n) console.log(`[suggest] ${n} for conversation ${conversationId}`); })
    .catch((err) => console.warn(`[suggest] pass failed (${(err as Error).message})`))
    .finally(() => { if (inFlight.get(conversationId) === pass) inFlight.delete(conversationId); });
  inFlight.set(conversationId, pass);
}

/** The pass running for a conversation, if one is. Carnet keeps no socket: it
 *  asks for the list once the reply is in, and waits here for the pass that
 *  reply started rather than polling. */
const inFlight = new Map<string, Promise<void>>();

/** Resolve when the conversation's pass is done, or after `ms` at most. */
export async function settled(conversationId: string, ms = 20_000): Promise<void> {
  const pass = inFlight.get(conversationId);
  if (!pass) return;
  await Promise.race([pass, new Promise<void>((r) => setTimeout(r, ms))]);
}

// ── The member's decision ────────────────────────────────────────────────────

export class SuggestionError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

/** One dated block under `## Commentaire` of a fiche — any collection, people
 *  included, which the shelf's own `addNote` does not write on. */
function noteOnFiche(memberId: string, garden: GardenRef, ref: string, text: string): void {
  const [collection, locale, slug] = ref.split("/") as [ResourceCollection, string, string];
  const file = fichePath(garden, collection, locale, slug);
  if (!fs.existsSync(file)) {
    // An entry that only has a card: its member's side starts here.
    const entry = listGardenEntries(garden).find((e) => e.collection === collection && e.locale === locale && e.slug === slug);
    if (!entry) throw new SuggestionError(`No such entry: ${ref}`, 404);
    writeFiche(file, {
      title: entry.title, resource_collection: collection, resource_id: slug,
      date: new Date().toISOString().slice(0, 10), tags: [], locale, meta: { title: entry.title },
    }, "");
  }
  const parsed = parseFiche(fs.readFileSync(file, "utf-8"));
  if (!parsed) throw new SuggestionError(`Could not parse: ${ref}`, 422);
  // Nothing said (a row of a batch): the fiche is opened, and nothing written on it.
  const block = text.trim() ? noteBlock(new Date().toISOString().slice(0, 10), { text }) : "";
  const body = !block || parsed.body.includes(block) ? parsed.body : withNote(parsed.body, block);
  // Kept by the member's own hand: read, and theirs.
  markOpened(parsed.frontmatter);
  if (collection === "people" && !parsed.frontmatter.status) parsed.frontmatter.status = "confirmed";
  writeFiche(file, parsed.frontmatter, body);
  autoCommit(garden, [file], `Note on ${collection}/${slug}`);
  indexGardenPaths(memberId, [file]);
}

/** The note as it lands on the fiche: what was said, and where it was said. */
export function noteText(s: EntrySuggestion, conversationTitle: string | null, locale: string): string {
  // No conversation behind a batch's row: nothing to link back to.
  if (batchOf(s.conversation_id)) return s.note.trim();
  return `${s.note.trim()} ${provenance(s.conversation_id, conversationTitle, locale)}`;
}

/**
 * Where a kept note came from: a link to the conversation, so the result on
 * the fiche can be traced back to how it was arrived at. The conversation is
 * rarely worth keeping; this is what is kept of it. `maurice://conversations/
 * <id>` is what both apps open.
 */
export function provenance(conversationId: string, conversationTitle: string | null, locale: string): string {
  const from = locale === "fr" ? "Conversation avec Maurice" : "Conversation with Maurice";
  // Brackets in a title would close the link's label.
  const title = (conversationTitle ?? "").replace(/[\[\]]/g, "").replace(/\s+/g, " ").trim();
  return `*([${from}${title ? ` : « ${title} »` : ""}](maurice://conversations/${conversationId}))*`;
}

/**
 * Keep it: the fiche is opened when the garden has none, and the note filed
 * on it. `candidateId` is the member's pick when the row had several.
 */
export async function keepSuggestion(
  memberId: string, id: string, candidateId?: string | null, episodeIds: string[] = [],
): Promise<EntrySuggestion> {
  const s = own(memberId, id);
  if (!s) throw new SuggestionError("not found", 404);
  if (s.state === "kept") return s;
  // No note to file: an article shared here, or an entry whose fiche is in
  // the context — keeping it is saying the conversation is about it.
  // A batch's row has neither: keeping it opens the fiche, and that is all.
  if (!s.note && !batchOf(s.conversation_id)) return keepAsAbout(memberId, s);
  const garden = gardenFor(memberId);
  if (!garden) throw new SuggestionError("No notes for this member", 404);
  const episodes = [...new Set(episodeIds.map(String).filter(Boolean))];
  if (episodes.length && s.kind !== "podcasts") throw new SuggestionError("only a podcast has episodes", 400);

  const locale = gardenLocale(memberId);
  const open = async (args: Record<string, unknown>): Promise<any> => {
    let card: any;
    try {
      card = await gardenCall(memberId, "open_fiche", args);
    } catch (err) {
      throw new SuggestionError(`The fiche could not be opened: ${(err as Error).message}`, 502);
    }
    if (!card?.resource_id) throw new SuggestionError("The fiche could not be opened", 502);
    return card;
  };

  let picked: Candidate | undefined;
  if (!s.existing) {
    picked = candidateId ? s.candidates.find((c) => c.id === candidateId) : s.candidates.length === 1 ? s.candidates[0] : undefined;
    if (candidateId && !picked) throw new SuggestionError("unknown candidate", 400);
    if (!picked && s.candidates.length > 1) throw new SuggestionError("a candidate must be picked", 409);
  }

  // Where the note goes: the entry, or — for a podcast — each episode picked,
  // every one its own fiche, `<show>--<episode>`.
  const refs: Array<{ ref: string; title: string; image: string | null }> = [];
  if (episodes.length) {
    const feed = picked?.id ?? (await feedOf(memberId, garden, s));
    if (!feed) throw new SuggestionError("the show's feed is not known", 409);
    const listed = episodeCache.get(`${s.id}:${feed}`)?.episodes ?? [];
    for (const episode of episodes) {
      const card = await open({
        resource_collection: s.kind, title: picked?.title ?? s.title, locale,
        podcastindex_id: Number(feed), podcast_episode_id: Number(episode),
      });
      refs.push({
        ref: `${s.kind}/${card.locale ?? locale}/${card.resource_id}`,
        title: String(card.title ?? s.title),
        image: listed.find((e) => e.id === episode)?.image || null,
      });
    }
  } else if (s.existing) {
    refs.push({ ref: s.existing, title: s.title, image: null });
  } else if (picked?.id.startsWith(LIBRARY_KEY)) {
    // A book of the library: its fiche is tied to it, as a first note on the
    // book would make it.
    const { entryForBook } = await bookFiches();
    const r = await entryForBook(memberId, garden, Number(picked.id.slice(LIBRARY_KEY.length)), locale);
    refs.push({ ref: `${r.collection}/${r.locale}/${r.slug}`, title: picked.title, image: null });
  } else {
    const args: Record<string, unknown> = { resource_collection: s.kind, title: picked?.title ?? s.title, locale };
    if (s.year) args.year = picked?.year ?? s.year;
    if (s.kind === "books" && s.subtitle) args.author = picked?.subtitle || s.subtitle;
    const idArg = ID_ARG[s.kind];
    if (picked && idArg) args[idArg.name] = idArg.integer ? Number(picked.id) : picked.id;
    // Nothing to look up: someone from the member's life, or a subject no
    // provider knew. The fiche is a name and what was said.
    if (!picked) args.skip_metadata = true;
    const card = await open(args);
    // A person's candidates carry no picture; their fiche fetched the portrait.
    const portrait = s.kind === "people" && typeof card.image === "string" && card.image ? card.image : null;
    refs.push({ ref: `${s.kind}/${card.locale ?? locale}/${card.resource_id}`, title: picked?.title ?? s.title, image: picked?.image || portrait });
  }

  const convo = getConversation(s.conversation_id, memberId);
  const bound = boundEntry(memberId, s.conversation_id);
  for (const { ref, title } of refs) {
    noteOnFiche(memberId, garden, ref, noteText(s, convo?.title ?? null, locale));

    // Kept from a conversation held on another entry: the two are linked, by a
    // résonance on that entry — a [[wiki-link]] to this one, under what was said.
    if (bound && refOf(bound) !== ref) {
      const [, , slug] = ref.split("/") as [string, string, string];
      try {
        appendResonance(memberId, garden, {
          to: { collection: bound.collection, locale: bound.locale, slug: bound.slug },
          comment: `${s.note.trim()} ${provenance(s.conversation_id, convo?.title ?? null, locale)}`,
          source: { label: title, basename: `${slug}-fiche` },
        });
      } catch (err) {
        // The entry is kept; a link that could not be written is not worth losing it.
        console.warn(`[suggest] résonance on ${refOf(bound)} failed (${(err as Error).message})`);
      }
    }
  }

  // The row reads as the first entry kept, and says how many others came with it.
  const first = refs[0]!;
  const title = refs.length > 1 ? `${first.title} (+${refs.length - 1})` : first.title;
  db.run(
    `UPDATE entry_suggestions SET state = 'kept', kept_path = ?, existing = ?, title = ?, year = ?, image = COALESCE(?, image),
            candidates = NULL, decided_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
    [first.ref, first.ref, title, episodes.length ? null : picked?.year ?? s.year, first.image, id],
  );
  // From now on the garden answers for this subject, under its path: the row
  // takes that key, so a later mention finds it instead of making a twin.
  try { db.run(`UPDATE entry_suggestions SET key = ? WHERE id = ?`, [first.ref, id]); } catch {}
  announce(memberId, s.conversation_id);
  return own(memberId, id)!;
}

/** Not this one — here or in any conversation to come. */
export function dismissSuggestion(memberId: string, id: string): EntrySuggestion | null {
  const s = own(memberId, id);
  if (!s) return null;
  if (s.state !== "kept") {
    db.run(`UPDATE entry_suggestions SET state = 'dismissed', decided_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`, [id]);
    announce(memberId, s.conversation_id);
  }
  return own(memberId, id);
}

// ── A podcast's episodes ─────────────────────────────────────────────────────
//
// What was listened to is most often one episode, not the show (14 October
// 2026): the drawer lists the show's recent episodes as a podcast app does —
// art, day, title, what it is about, length — with the one the conversation
// was about picked in advance, and keeping it opens that episode's fiche.

export interface Episode {
  id: string;
  title: string;
  /** When it came out, ISO-8601. */
  date: string | null;
  description: string;
  image: string;
  /** Seconds. */
  duration: number | null;
}

export interface EpisodeList {
  feed: string;
  episodes: Episode[];
  /** The episode the conversation was about, as Maurice reads it. */
  suggested: string | null;
}

const MAX_EPISODES = 50;
/** One read per row and show: the list and Maurice's pick hold for the drawer's
 *  reopenings, and a restart costs one more. */
const episodeCache = new Map<string, EpisodeList>();

/** The show's Podcast Index feed: the one candidate, else the garden entry's
 *  own — its fiche keeps the id; a card does not, and is looked up by title. */
async function feedOf(memberId: string, garden: GardenRef, s: EntrySuggestion): Promise<string | null> {
  if (!s.existing) return s.candidates.length === 1 ? s.candidates[0]!.id : null;
  const [collection, locale, slug] = s.existing.split("/");
  const entry = listGardenEntries(garden).find((e) => e.collection === collection && e.locale === locale && e.slug === slug);
  for (const file of [entry?.fiche?.file, entry?.card?.file]) {
    if (!file) continue;
    try {
      const fm = parseFiche(fs.readFileSync(path.join(garden.root, file), "utf-8"))?.frontmatter as any;
      const id = fm?.meta?.podcastindex_id ?? fm?.podcastindex_id;
      if (id) return String(id);
    } catch {}
  }
  const title = entry?.title ?? s.title;
  const found = await searchCall(memberId, "podcasts", { title, limit: MAX_CANDIDATES }, MAX_CANDIDATES).catch(() => []);
  return found.find((c) => normalise(c.title) === normalise(title))?.id ?? null;
}

const PICK_EPISODE = `A person told their assistant about a podcast episode. Below are what was said, and the show's recent episodes.

Which episode was it? Answer with JSON only: {"episode": "<id>"} — or {"episode": null} when nothing said points to one of them. Titles change after release: judge on what the episode is about as much as on its title.`;

async function pickEpisode(memberId: string, s: EntrySuggestion, episodes: Episode[]): Promise<string | null> {
  if (!episodes.length) return null;
  const list = episodes
    .map((e) => `- id ${e.id} · ${e.date?.slice(0, 10) ?? "?"} · ${e.title} — ${e.description.slice(0, 240)}`)
    .join("\n");
  const prompt = `What was said of it: ${s.note}\n\nTHE PERSON SAID:\n${questionOf(s).slice(0, 2000)}\n\nEPISODES:\n${list}`;
  try {
    const result = await completeWith({
      memberId,
      invocation: "entry_suggest_episode", system: PICK_EPISODE, prompt, maxTokens: 100, temperature: 0, reasoning: "none",
    });
    recordSpend(result.usage, memberId, null, "suggestions");
    const start = result.text.indexOf("{");
    const end = result.text.lastIndexOf("}");
    const id = start >= 0 && end > start ? JSON.parse(result.text.slice(start, end + 1))?.episode : null;
    return id != null && episodes.some((e) => e.id === String(id)) ? String(id) : null;
  } catch (err) {
    console.warn(`[suggest] episode pick failed (${(err as Error).message})`);
    return null;
  }
}

/** The show's recent episodes, newest first, and the one Maurice would pick.
 *  `feed` is one of the row's candidates; without it, the show is the one
 *  the row already settled on. */
export async function episodesFor(memberId: string, id: string, feed?: string | null): Promise<EpisodeList> {
  const s = own(memberId, id);
  if (!s) throw new SuggestionError("not found", 404);
  if (s.kind !== "podcasts") throw new SuggestionError("only a podcast has episodes", 400);
  const garden = gardenFor(memberId);
  if (!garden) throw new SuggestionError("No notes for this member", 404);
  if (feed && !s.candidates.some((c) => c.id === feed)) throw new SuggestionError("unknown candidate", 400);
  const show = feed ?? (await feedOf(memberId, garden, s));
  if (!show) throw new SuggestionError("the show's feed is not known", 409);

  const key = `${s.id}:${show}`;
  const cached = episodeCache.get(key);
  if (cached) return cached;
  let card: any;
  try {
    card = await gardenCall(memberId, "search_podcast_episodes", { podcastindex_id: Number(show), limit: MAX_EPISODES });
  } catch (err) {
    throw new SuggestionError(`The episodes could not be read: ${(err as Error).message}`, 502);
  }
  const episodes: Episode[] = (Array.isArray(card?.episodes) ? card.episodes : [])
    .filter((e: any) => e?.id && e?.title)
    .map((e: any) => ({
      id: String(e.id),
      title: String(e.title),
      date: Number(e.datePublished) > 0 ? new Date(Number(e.datePublished) * 1000).toISOString() : null,
      description: String(e.description ?? ""),
      image: String(e.image ?? ""),
      duration: Number(e.duration) > 0 ? Number(e.duration) : null,
    }));
  const list = { feed: show, episodes, suggested: await pickEpisode(memberId, s, episodes) };
  // A drawer's worth at a time; the oldest go first.
  if (episodeCache.size >= 200) episodeCache.delete(episodeCache.keys().next().value!);
  episodeCache.set(key, list);
  return list;
}

/** Tests start from an empty cache. */
export function forgetEpisodes(): void {
  episodeCache.clear();
}

// ── Another look ─────────────────────────────────────────────────────────────

const REFINE = `A person's assistant named a work or a person from their conversation, and looked it up in a catalogue. The person says the results are not it.

Write the one search term most likely to find the right one in that catalogue: the usual title (in the catalogue's language, often the original one), followed by the maker's name when that tells it apart from works of the same title. The catalogue matches words: just the words, no "by", no "from", no punctuation, not a sentence, not the results already tried.

Answer with JSON only: {"query": "..."}`;

const CATALOGUE: Record<string, string> = {
  movies: "TMDB (films)", series: "TMDB (TV series)", books: "Google Books", music: "MusicBrainz (albums)",
  podcasts: "Podcast Index (podcast feeds)", games: "IGDB (video games)", people: "Wikidata (people)",
};

/** What the person asked in the turn the row came from. */
function questionOf(s: EntrySuggestion): string {
  if (batchOf(s.conversation_id)) return s.said ?? "";
  const row = (s.message_id
    ? db.query(
        `SELECT content FROM messages WHERE conversation_id = ? AND role = 'user'
           AND created_at <= (SELECT created_at FROM messages WHERE id = ?)
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      ).get(s.conversation_id, s.message_id)
    : null) as { content: string } | null;
  return row?.content ?? "";
}

/** Maurice's own second try at a term, from what was said and what was wrong. */
async function refineQuery(memberId: string, s: EntrySuggestion): Promise<string | null> {
  const tried = [s.title, s.query].filter(Boolean).map((q) => `"${q}"`).join(", ");
  const wrong = s.candidates.map((c) => `- ${c.title}${c.subtitle ? ` (${c.subtitle})` : ""}`).join("\n");
  const prompt =
    `Catalogue: ${CATALOGUE[s.kind] ?? s.kind}\n` +
    `Named: "${s.title}"${s.year ? `, ${s.year}` : ""}${s.subtitle ? `, by ${s.subtitle}` : ""}\n` +
    `Terms already tried: ${tried}\n` +
    (wrong ? `Results that are not it:\n${wrong}\n` : "") +
    `What was said of it: ${s.note}\n\nTHE PERSON SAID:\n${questionOf(s).slice(0, 2000)}`;
  try {
    const result = await completeWith({
      memberId,
      invocation: "entry_suggest_refine", system: REFINE, prompt, maxTokens: 200, temperature: 0, reasoning: "none",
    });
    recordSpend(result.usage, memberId, null, "suggestions");
    const start = result.text.indexOf("{");
    const end = result.text.lastIndexOf("}");
    const q = start >= 0 && end > start ? String(JSON.parse(result.text.slice(start, end + 1))?.query ?? "") : "";
    return q.replace(/\s+/g, " ").trim().slice(0, 200) || null;
  } catch (err) {
    console.warn(`[suggest] refine failed (${(err as Error).message})`);
    return null;
  }
}

/**
 * Not the right one: look again. With the member's own `query`, that term,
 * and every result it gives. Without one, Maurice rephrases the search from
 * what was said, and what was already shown is not shown again. The garden
 * is asked first, as for the pass. Returns the row and how many it found —
 * none leaves the row as it was.
 */
export async function searchAgain(
  memberId: string, id: string, query?: string | null,
): Promise<{ suggestion: EntrySuggestion; found: number }> {
  const s = own(memberId, id);
  if (!s) throw new SuggestionError("not found", 404);
  if (s.state !== "proposed") throw new SuggestionError("already decided", 409);
  const bound = boundEntry(memberId, s.conversation_id);
  if (bound && s.existing === refOf(bound)) throw new SuggestionError("this is the conversation's own entry", 409);
  if (s.kind === "people" && !s.public) throw new SuggestionError("someone from the member's life is not looked up", 409);
  const garden = gardenFor(memberId);
  if (!garden) throw new SuggestionError("No notes for this member", 404);

  const typed = query?.replace(/\s+/g, " ").trim().slice(0, 200) || null;
  // Asked to look again without a word: Maurice's term first, then what the
  // pass named with its maker, then the title alone. A catalogue reads its
  // term literally — "The Daily by The New York Times" finds nothing where
  // "The Daily The New York Times" finds the show — so one that comes back
  // empty is not the end of the look.
  // The fallbacks look for what was named, so only what bears its title
  // counts: "The Daily" alone also finds "Locked On 49ers – Daily Podcast".
  const refined = typed ? null : await refineQuery(memberId, s);
  const terms: Array<{ term: string; exact: boolean }> = typed
    ? [{ term: typed, exact: false }]
    : [
        ...(refined ? [{ term: refined, exact: false }] : []),
        { term: [s.title, s.subtitle].filter(Boolean).join(" "), exact: true },
        { term: s.title, exact: true },
      ].filter((t, i, all) => t.term && all.findIndex((u) => u.term === t.term) === i);
  const seen = new Set([...s.seen, ...s.candidates.map((c) => c.id)]);
  const named: Named = { kind: s.kind, title: s.title, year: s.year, creator: s.subtitle ?? "", note: s.note };
  const sameTitle = (c: Candidate) =>
    s.kind === "people" ? sameName(c.title, s.title)
      // An album found for the song the suggestion is named after.
      : normalise(c.title) === normalise(s.title) || (!!c.track && normalise(c.track) === normalise(s.title));

  for (const { term, exact } of terms) {
    // Their own entry under that name: nothing to look up.
    const entry = findInGarden(garden, { kind: s.kind, title: term, note: s.note });
    if (entry && refOf(entry) !== s.existing) {
      db.run(
        `UPDATE entry_suggestions SET existing = ?, title = ?, year = ?, image = ?, candidates = NULL, query = ?, seen = ?,
                updated_at = datetime('now') WHERE id = ?`,
        [refOf(entry), entry.title, entryYear(garden, entry), openImage(garden, entry.image), term, JSON.stringify([...seen]), id],
      );
      return { suggestion: own(memberId, id)!, found: 1 };
    }

    let found: Candidate[];
    try {
      found = await searchTerm(memberId, s.kind, term, gardenLocale(memberId), MAX_CANDIDATES * 3);
    } catch (err) {
      throw new SuggestionError(`The search failed: ${(err as Error).message}`, 502);
    }
    // Their own term shows all it finds; another look, only what is new.
    if (!typed) found = found.filter((c) => !seen.has(c.id));
    if (exact) found = found.filter(sameTitle);
    const fetched = found;
    found = settle(named, found).slice(0, MAX_CANDIDATES);
    if (!found.length) continue;
    // What is shown is seen, and so are its copies, folded into it.
    const shown = new Set(found.map(workKey));
    for (const c of fetched) if (shown.has(workKey(c))) seen.add(c.id);
    db.run(
      `UPDATE entry_suggestions SET candidates = ?, existing = NULL, image = ?, query = ?, seen = ?,
              updated_at = datetime('now') WHERE id = ?`,
      [JSON.stringify(found), found[0]!.image || null, term, JSON.stringify([...seen]), id],
    );
    return { suggestion: own(memberId, id)!, found: found.length };
  }
  // Nothing: the term is kept, for the field to show what was tried.
  db.run(`UPDATE entry_suggestions SET query = ?, updated_at = datetime('now') WHERE id = ?`, [terms[0]?.term ?? null, id]);
  return { suggestion: own(memberId, id)!, found: 0 };
}

/** The entry the conversation is held from, as a ref — what a row is compared
 *  with to say "this is the entry you are on" or "this will be linked to it". */
export function boundRef(memberId: string, conversationId: string): string | null {
  const bound = boundEntry(memberId, conversationId);
  return bound ? refOf(bound) : null;
}

/** Where the kept entry reads in the member's garden, for a client to open. */
export function keptWebPath(memberId: string, s: EntrySuggestion): string | null {
  const ref = s.kept_path ?? s.existing;
  const garden = gardenFor(memberId);
  if (!ref || !garden) return null;
  const [collection, locale, slug] = ref.split("/");
  const entry = listGardenEntries(garden).find((e) => e.collection === collection && e.locale === locale && e.slug === slug);
  // Already the full path, `/g/<member>/…` included.
  return entry?.fiche?.web_path ?? entry?.card?.web_path ?? null;
}
