// ── What comes back from a corpus search, narrowed ──────────────────────────
//
// A search used to hand the model its raw answer: ten hits, every field the
// index carries, whatever the scores. Measured on one real turn, that was
// 3 233 tokens for a single search — 1 468 of passage and 1 766 of bookkeeping
// — and three searches in one turn came to some 15 500 tokens against an
// 5 655-token prompt. The model was spending four fifths of its reading on
// what it had gone to fetch, much of it the same document four times over.
//
// Four cuts, in this order, each one measured rather than guessed:
//
//   1. the turn's own conversation is dropped. It came back as its own top two
//      hits, and the model already has every word of it;
//   2. hits are grouped by the thing they come from, best passage kept. Six of
//      ten hits were another passage of a document already in the list;
//   3. what is left is held to a floor, and to a distance from the best score.
//      There is no threshold in the corpus itself: ask it about the Galápagos
//      and it answers with the ten least distant things it has, which on that
//      turn ended at "Claude model ID format for opus";
//   4. the fields the model cannot use — the file hash, the chunk id, the
//      member id, the indexing date, the embedding model — are dropped.
//
// The raw rows are kept for the source cards, which need the cover paths and
// the identifiers: the client's view of a search and the model's are narrowed
// differently, and that is on purpose.

/** Below this, a hit is not an answer but the least distant thing in an index
 *  that does not hold the question.
 *
 *  Measured, not guessed — `server/scripts/corpus-floor.ts` replays sixteen
 *  questions against Candide's index through the gateway, eight the corpus
 *  holds an answer to and eight it does not, each against both layers, and
 *  every pair is labelled on the title of its best hit rather than on the
 *  question. On Qwen3-Embedding 8B at 1024 dimensions (Scaleway, since 17
 *  November 2026):
 *
 *    a real answer  0.581 … 0.759   (lowest: the garden's "Trains" note,
 *                                    asked what a Belgian rail pass costs)
 *    nothing to say 0.352 … 0.526   (highest: a flashcards conversation,
 *                                    asked what marketplace error 0020 means)
 *
 *  Two rows sit in between and were read as noise: asked how the fleet's
 *  backup works, the garden answers 0.548 with the domains note and the
 *  conversations 0.566 with an unrelated one. The floor sits above them.
 *
 *  On Qwen3-Embedding 0.6B (September 2026) the same bench gave 0.540 … 0.782
 *  against 0.389 … 0.516, and the floor was 0.53; 0.35 before that let a
 *  question the index knew nothing about (Scoodle and Plantyn, 21 September
 *  2026) come back with five sources. It is the measurement that matters, not
 *  the number: re-run the script after an embedding-model change — the scale
 *  moves with the model — and after the index grows enough to be a different
 *  thing.
 *
 *  The conversation layer scores systematically higher than the garden, noise
 *  included, which is why a floor per layer was considered. It buys nothing:
 *  one floor above both separates them already. */
const SCORE_FLOOR = 0.55;

/** And no further than this below the best hit: a search that found something
 *  good should not also carry what it merely brushed against. */
const SCORE_SPREAD = 0.15;

/** How many sources a search hands the model, once they are distinct. Ten is a
 *  search engine's number; a conversation needs the few that answer. */
const MAX_HITS = 5;

/** How much of a passage travels. Long enough to be quoted from, short enough
 *  that five of them are not a chapter. */
const PASSAGE_CHARS = 700;

export interface NarrowOptions {
  /** The conversation taking the turn, whose own passages are dropped. */
  conversationId?: string;
  maxHits?: number;
  /** A search of the people (`collection: people`) — a lookup, scored on
   *  another scale; see PEOPLE_FLOOR. */
  people?: boolean;
}

/** The people layer is a lookup, not a question: a first name or a role
 *  against a fiche scores lower than a question against a passage, and the
 *  general floor threw the answer away — Thomas's fiche at 0.487, the
 *  accountant's at 0.410, dropped under 0.53 (27 September 2026; the model
 *  said there was no fiche and went to the mailbox).
 *
 *  On Qwen3-Embedding 8B (17 November 2026, the owner's fiches) the two
 *  families overlap, and no floor separates them: a name finds its person at
 *  0.42 to 0.53 (Julien 0.419, Colette 0.420, Thomas 0.508, the accountant
 *  0.530), while a role nobody holds still brings someone at 0.36 to 0.47 (a
 *  dentist 0.364, a plumber 0.409, a car mechanic 0.471). The floor keeps
 *  every name; what keeps a namesake or a stranger from being taken for the
 *  answer is the spread — close to the best only — and the fiche's summary
 *  each hit carries, from which the model tells them apart. Roles rank worse
 *  than on the 0.6B: Basile's violin teacher comes second (0.467) behind
 *  someone who is not. */
const PEOPLE_FLOOR = 0.40;
const PEOPLE_SPREAD = 0.06;

/** The scale moves with the embedding model, and a household's index says
 *  which one made it (`embedding_model` on every hit). The numbers above are
 *  Qwen3-Embedding 8B's; they stay the default for a model not listed here.
 *
 *  `bge-multilingual-gemma2` is what the hosted households index with, and it
 *  scores far lower: under 0.55 every real answer was thrown away there, and a
 *  model that does not insist said "nothing in your notes" with the right note
 *  in hand (17 December 2026, the demonstration household: "Where are we with
 *  the kitchen renovation?" found the note at 0.374). Measured that day on
 *  its 38 notes, sixteen questions they answer and sixteen they do not, the
 *  garden layer only:
 *
 *    a real answer  0.328 … 0.521   (lowest: gift ideas, a book's fiche)
 *    nothing to say 0.089 … 0.333   (highest: next week's weather in Lisbon,
 *                                    against the Lisbon notes; then a
 *                                    bathroom renovation against the
 *                                    kitchen's, 0.282)
 *
 *  The floor sits at the lowest real answer: the one row above it is a note
 *  about the right city, which the model can read and set aside. The
 *  conversation layer and the people layer were not measured on this model;
 *  the people floor is the general one scaled by the same ratio. Re-run
 *  `server/scripts/corpus-floor.ts` on a hosted index when one can be read. */
const SCALES: Record<string, { floor: number; spread: number; peopleFloor: number; peopleSpread: number }> = {
  "bge-multilingual-gemma2": { floor: 0.32, spread: 0.15, peopleFloor: 0.23, peopleSpread: 0.06 },
};
const DEFAULT_SCALE = { floor: SCORE_FLOOR, spread: SCORE_SPREAD, peopleFloor: PEOPLE_FLOOR, peopleSpread: PEOPLE_SPREAD };

/** The scale of the model that made these hits: the first one that names it. */
function scaleOf(rows: any[]): typeof DEFAULT_SCALE {
  for (const r of rows) {
    const m = typeof r?.embedding_model === "string" ? r.embedding_model.trim().toLowerCase() : "";
    if (m) return SCALES[m] ?? DEFAULT_SCALE;
  }
  return DEFAULT_SCALE;
}

export interface NarrowedCorpus {
  /** What the model reads: the JSON it is handed in the tool result. */
  text: string;
  /** The hits that survived, raw, for the source cards. */
  rows: any[];
  /** How many distinct sources matched before the cap. */
  total: number;
}

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");

function first(row: any, keys: string[]): string {
  for (const k of keys) {
    const v = str(row?.[k]);
    if (v) return v;
  }
  return "";
}

/** What a hit is a passage *of*: a conversation has no file, a file has no
 *  conversation id, and a hit with neither stands alone. */
function sourceKey(row: any): string {
  return str(row?.conversation_id) || str(row?.file_path) || str(row?.chunk_id);
}

/** The row as the model should read it: what it came from, when, who, and the
 *  passage. Nothing it cannot act on. */
function forModel(row: any): Record<string, unknown> {
  const kind = str(row?.source_type) || "note";
  // A conversation is named by its own title even when the row also carries a
  // `title` from somewhere else: what the passage is *of* is the thread.
  const names = kind === "conversation"
    ? ["conversation_title", "title", "book_title"]
    : ["title", "book_title", "conversation_title"];
  const out: Record<string, unknown> = {
    source: first(row, names) || "(sans titre)",
    kind,
  };
  const when = first(row, ["date", "year", "published_at", "date_read"]).slice(0, 10);
  if (when) out.when = when;
  const who = first(row, ["author", "publication", "host", "director"]);
  if (who) out.who = who;
  // A book passage names its chapter, so an answer can say where it is
  // ("0012-3_ Phi" reads as chapter 3, "Phi").
  const chapter = kind === "book" ? str(row?.chapter) : "";
  if (chapter) out.chapter = chapter;
  const text = str(row?.text).replace(/\s+/g, " ");
  out.passage = text.length > PASSAGE_CHARS ? text.slice(0, PASSAGE_CHARS).trimEnd() + "…" : text;
  if (typeof row?.score === "number") out.score = Math.round(row.score * 100) / 100;
  return out;
}

/**
 * Narrow a `corpus__search` payload. Returns the raw payload's own text when
 * the shape is not the one we know: a changed tool should degrade to what it
 * said, never to a wrong summary of it.
 */
export function narrowCorpusResults(data: unknown, raw: string, opts: NarrowOptions = {}): NarrowedCorpus {
  const all = (data as any)?.results;
  if (!Array.isArray(all)) return { text: raw, rows: [], total: 0 };

  const own = opts.conversationId ?? "";
  const kept = new Map<string, any>();
  for (const row of all) {
    // 1. Not this conversation: the model is already holding it.
    if (own && str(row?.conversation_id) === own) continue;
    // 2. One entry per source, and the corpus sorts by score, so the first
    //    passage of a source is its best.
    const key = sourceKey(row);
    if (key && kept.has(key)) continue;
    kept.set(key || `#${kept.size}`, row);
  }

  // 3. A floor, and a distance from the best.
  let rows = [...kept.values()];
  const best = rows.reduce((m, r) => Math.max(m, Number(r?.score ?? 0)), 0);
  const scale = scaleOf(rows);
  const cut = opts.people ? Math.max(scale.peopleFloor, best - scale.peopleSpread) : Math.max(scale.floor, best - scale.spread);
  // And when that leaves nothing, nothing is the answer. This used to keep the
  // best hit regardless — "an empty list the model cannot read" — which is
  // exactly backwards: the model reads an empty list fine, it is the one false
  // source that it then has to explain away, and that the member sees drawn as
  // a card under the reply. `note` below says it in words.
  rows = rows.filter((r) => Number(r?.score ?? 0) >= cut);

  const total = rows.length;
  rows = rows.slice(0, opts.maxHits ?? MAX_HITS);

  // 4. And only the fields that mean something to a reader.
  const payload = {
    results: rows.map(forModel),
    ...(total > rows.length ? { more_found: total - rows.length } : {}),
    ...(rows.length === 0 ? { note: "nothing in the corpus answers this" } : {}),
  };
  return { text: JSON.stringify(payload), rows, total };
}
