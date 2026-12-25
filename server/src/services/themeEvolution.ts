import { join } from "path";
import db from "../db";
import { gardenFor } from "../../data-api/services/gardenFiche";
import { listGardenEntries } from "../../data-api/services/gardenEntries";
import { readingDays } from "../../data-api/services/bookmarks";
import { highlightedBooks } from "../../data-api/services/highlights";
import { bookIdentities } from "./composer/calibre";
import { listMailThreads } from "./domainMail";
import { memberLanguage, memberLocale } from "./domainBriefs";
import { call, mappable, openingOf, parseJsonObject } from "./domainMapping";
import { ancillaryModel } from "./ancillary";
import { aiAllowed } from "./aiConsent";
import { getModel } from "./models";
import { getUser } from "./users";
import { corpusCall } from "./mcpClient";

// How a member's themes moved, over their whole history (25 December 2026,
// issue #18). The themes a member adopts (services/maurices.ts) are places to
// work in, found one at a time among what is not filed yet; this is the view
// from above: everything placed, on two levels, and by quarter.
//
// The corpus does the arithmetic (tools/corpus/src/theme_map.py) and hands
// back ids; here are the dates, the names, and when to look again. A run
// starts from the previous groups, so a theme goes on being itself, with its
// name and its colour, for as long as its content does.
//
// Three natures are kept apart all along: what one asks (conversations), what
// one reads (articles, books) and what one receives (mail). Only the first
// makes the groups — the others are placed beside, near the conversations they
// resemble — unless a member has mail and hardly any conversation.

/** Between the oldest and the newest item: under this there is no evolution to
 *  show. Two years may prove better (Candide, 24 December 2026). */
export const MIN_SPAN_DAYS = 365;
/** Items of the nature that makes the groups, at least. */
export const MIN_ITEMS = 60;

export const FIRST_INTERVAL = 90;
export const MIN_INTERVAL = 30;
export const MAX_INTERVAL = 180;
/** Days of a period compared with the one before, and items it needs. */
const WINDOW_DAYS = 90;
const WINDOW_MIN = 20;
/** What arrived since the last run brings the next one forward (an import). */
const NEW_SHARE = 0.1;
const NEW_MIN = 50;
/** A group that kept less than this of its content is another one. */
const SAME = 0.5;
/** Groups named per model call. */
const BATCH = 8;
const COLORS = 13;
const DAY_MS = 86_400_000;

export type PlaceKind = "conversation" | "mail" | "article" | "book";

interface Item {
  kind: PlaceKind;
  /** what the corpus knows it by */
  key: string;
  id: string;
  at: string;
  weight: number;
  title: string;
}

interface Leaf {
  ids: string[];
  parent: number;
  from: string | null;
  kept: number | null;
  split_from: string | null;
}

export interface ThemeMap {
  items: number;
  leaves: Leaf[];
  parents: Array<{ from: string | null; leaves: number[] }>;
  gone: Array<{ id: string; into: number | null }>;
  beside: Array<{ id: string; leaf: number; votes: number }>;
  atlas: { model: string; regions: Array<Record<string, string>>; topics: Array<Record<string, unknown>>; at: Record<string, [number, number, number]> } | null;
}

export type Change =
  | { type: "new" | "ended"; id: string; name: string }
  | { type: "split" | "merged"; id: string; name: string; other: string; other_name: string };

interface NodeRow {
  id: string;
  parent_id: string | null;
  name: string;
  summary: string;
  color: number;
  named_by: string;
}

interface RunRow {
  id: number;
  at: string;
  items: number;
  moved: number | null;
  interval_days: number;
  next_at: string;
  changes_json: string;
  atlas_json: string | null;
  told_at: string | null;
}

let mapThemes = async (memberId: string, args: Record<string, unknown>): Promise<ThemeMap> => {
  const r = await corpusCall(memberId, "map_themes", args);
  if (r?.error || r?.raw) throw new Error(String(r.error ?? r.raw));
  return r as ThemeMap;
};
const realMap = mapThemes;
/** Tests stand in for the corpus. */
export function setThemeMap(f: typeof mapThemes | null): void {
  mapThemes = f ?? realMap;
}

// ── What there is to place ───────────────────────────────────────────────────

/** SQLite's UTC stamps, ISO ones and bare days, all as a day. */
const day = (at: string) => at.slice(0, 10);
const isDay = (at: string) => /^\d{4}-\d{2}-\d{2}$/.test(at);
const plain = (t: string) => t.toLowerCase().normalize("NFD").replace(/[^a-z0-9]/g, "").slice(0, 22);

function conversationItems(memberId: string): Item[] {
  const rows = db
    .query(
      `SELECT c.id, COALESCE(c.title, '') AS title, MIN(m.created_at) AS at, COUNT(m.id) AS n
       FROM conversations c JOIN messages m ON m.conversation_id = c.id AND m.role = 'user'
       WHERE c.user_id = ? AND c.opened_by = 'member'
         AND (SELECT COUNT(*) FROM conversation_participants p WHERE p.conversation_id = c.id) <= 1
       GROUP BY c.id`,
    )
    .all(memberId) as Array<{ id: string; title: string; at: string; n: number }>;
  return rows.map((r) => ({
    kind: "conversation", key: r.id, id: r.id, at: day(r.at), title: r.title,
    // Attention, not length: the sixtieth message says little more than the fiftieth.
    weight: Math.round(Math.log2(1 + Math.min(r.n, 60)) * 100) / 100,
  }));
}

function mailItems(memberId: string): Item[] {
  return listMailThreads(memberId).map((t) => ({ kind: "mail", key: t.file, id: t.path, at: day(t.dates[0]!), title: t.title, weight: 1 }));
}

/** Articles and books of the garden, and the library's books this member
 *  opened or highlighted — a household's library is not a member's reading. */
function readingItems(memberId: string): Item[] {
  const out: Item[] = [];
  const garden = gardenFor(memberId);
  for (const e of garden ? listGardenEntries(garden) : []) {
    if (e.collection !== "articles" && e.collection !== "books") continue;
    const at = day(String(e.date || e.updated_at || ""));
    if (!isDay(at)) continue;
    out.push({
      kind: e.collection === "books" ? "book" : "article",
      key: join(garden!.root, e.collection, e.locale, e.slug),
      id: `${e.collection}/${e.locale}/${e.slug}`,
      at, title: e.title || e.slug, weight: 1,
    });
  }
  const first = new Map<number, string>();
  try {
    for (const h of highlightedBooks(memberId)) first.set(h.book_id, day(h.first));
    for (const d of readingDays(memberId)) if (!first.has(d.book_id) || d.day < first.get(d.book_id)!) first.set(d.book_id, d.day);
  } catch {
    // a household without a library has no reader's database
  }
  const known = new Set(out.filter((i) => i.kind === "book").map((i) => plain(i.title)));
  for (const [id, b] of bookIdentities(memberId, [...first.keys()])) {
    if (known.has(plain(b.title))) continue;
    out.push({ kind: "book", key: b.uuid, id: `library/${id}`, at: first.get(id)!, title: b.title, weight: 1 });
  }
  return out;
}

export interface History {
  /** enough to show an evolution */
  enough: boolean;
  first: string | null;
  last: string | null;
  span_days: number;
  counts: Record<PlaceKind, number>;
  needs: { span_days: number; items: number };
}

function historyOf(items: Item[]): History & { base: "conversation" | "mail" | null } {
  const counts: Record<PlaceKind, number> = { conversation: 0, mail: 0, article: 0, book: 0 };
  let first: string | null = null;
  let last: string | null = null;
  for (const i of items) {
    counts[i.kind]++;
    if (first === null || i.at < first) first = i.at;
    if (last === null || i.at > last) last = i.at;
  }
  const span = first && last ? Math.round((Date.parse(last) - Date.parse(first)) / DAY_MS) : 0;
  const base = counts.conversation >= MIN_ITEMS ? "conversation" : counts.mail >= MIN_ITEMS ? "mail" : null;
  return { enough: base !== null && span >= MIN_SPAN_DAYS, first, last, span_days: span, counts, needs: { span_days: MIN_SPAN_DAYS, items: MIN_ITEMS }, base };
}

// ── When to look again ───────────────────────────────────────────────────────

/** How much the attention moved between the last ninety days and the ninety
 *  before: the share of it that changed themes, less what chance alone moves
 *  between two samples of that size. 0 = nothing beyond chance; null = too
 *  little in either period to tell. Dates are those of the things themselves,
 *  so an import of old conversations is not a movement. */
export function movement(items: Array<{ at: string; theme: string }>, today: Date): number | null {
  const from = (days: number) => new Date(today.getTime() - days * DAY_MS).toISOString().slice(0, 10);
  const [b, a] = [from(WINDOW_DAYS), from(2 * WINDOW_DAYS)];
  const now = new Map<string, number>();
  const then = new Map<string, number>();
  let n = 0;
  let m = 0;
  for (const i of items) {
    if (i.at > b) { now.set(i.theme, (now.get(i.theme) ?? 0) + 1); n++; }
    else if (i.at > a) { then.set(i.theme, (then.get(i.theme) ?? 0) + 1); m++; }
  }
  if (n < WINDOW_MIN || m < WINDOW_MIN) return null;
  let moved = 0;
  let chance = 0;
  for (const t of new Set([...now.keys(), ...then.keys()])) {
    const p = (now.get(t) ?? 0) / n;
    const q = (then.get(t) ?? 0) / m;
    const all = ((now.get(t) ?? 0) + (then.get(t) ?? 0)) / (n + m);
    moved += Math.abs(p - q) / 2;
    // The mean absolute difference of two draws of the same share.
    chance += Math.sqrt((2 / Math.PI) * all * (1 - all) * (1 / n + 1 / m)) / 2;
  }
  return Math.round(Math.max(0, moved - chance) * 1000) / 1000;
}

/** Interests that move are looked at sooner, stable ones later. */
export function nextInterval(previous: number, moved: number | null): number {
  const next = moved === null ? previous : moved >= 0.12 ? previous / 2 : moved < 0.04 ? previous * 1.5 : previous;
  return Math.round(Math.max(MIN_INTERVAL, Math.min(MAX_INTERVAL, next)));
}

export function lastRun(memberId: string): RunRow | null {
  return db.query(`SELECT * FROM theme_runs WHERE member_id = ? ORDER BY id DESC LIMIT 1`).get(memberId) as RunRow | null;
}

function unplaced(memberId: string, items: Item[]): number {
  const have = new Set((db.query(`SELECT kind || ':' || item_id AS k FROM theme_places WHERE member_id = ?`).all(memberId) as Array<{ k: string }>).map((r) => r.k));
  return items.filter((i) => !have.has(`${i.kind}:${i.id}`)).length;
}

export type Due = "first" | "interval" | "arrivals" | null;

function dueFor(memberId: string, items: Item[], now: Date): Due {
  const run = lastRun(memberId);
  if (!run) return "first";
  if (run.next_at <= now.toISOString()) return "interval";
  if (Date.parse(run.at) + DAY_MS > now.getTime()) return null;
  return unplaced(memberId, items) >= Math.max(NEW_MIN, NEW_SHARE * run.items) ? "arrivals" : null;
}

// ── Names ────────────────────────────────────────────────────────────────────

const system = (name: string, language: string) =>
  `You name what ${name} has been interested in, from an automatic grouping of their conversations, so that they recognise it at a glance. Be plain and concrete, never clever, and never judge the person. Answer in ${language}. Return one JSON object and nothing else.`;

interface Label { name: string; text: string }

function parseLabels(text: string, n: number): Array<Label | null> {
  const list = parseJsonObject(text)?.groups;
  const out: Array<Label | null> = Array(n).fill(null);
  for (const g of Array.isArray(list) ? list : []) {
    const i = Number(g?.number) - 1;
    if (!(i in out) || typeof g.name !== "string" || !g.name.trim()) continue;
    out[i] = { name: g.name.trim().slice(0, 60), text: typeof g.text === "string" ? g.text.trim().slice(0, 300) : "" };
  }
  return out;
}

const ASK = `Return {"groups": [{"number": 1, "name": "…", "text": "…"}]} with every group:\n- "name": what it is about, 1 to 4 words, no colon, specific enough to tell it from the others;\n- "text": one short sentence on what it contains, without naming the person.`;

class NamingStopped extends Error {}

/** Name `asked` groups; `describe` is what the model is shown of one. A group
 *  the model skipped is asked about once more. */
async function nameAll(memberId: string, asked: string[], taken: string[], cost: { eur: number }, words: { group: string; per: number }): Promise<Label[]> {
  const who = getUser(memberId)?.display_name || "the member";
  const out: Array<Label | null> = Array(asked.length).fill(null);
  for (let pass = 0; pass < 2; pass++) {
    const left = out.flatMap((l, i) => (l ? [] : [i]));
    for (let at = 0; at < left.length; at += words.per) {
      const some = left.slice(at, at + words.per);
      const used = [...taken, ...out.flatMap((l) => (l ? [l.name] : []))].slice(-90);
      const prompt = [
        `Here are ${some.length} ${words.group}.`,
        ...some.map((i, k) => `Group ${k + 1}:\n${asked[i]}`),
        used.length ? `Names already taken, not to be used again: ${used.join("; ")}.` : "",
        ASK,
      ].filter(Boolean).join("\n\n");
      const r = await call(memberId, "domain_mapping", system(who, memberLanguage(memberId)), prompt, 0.2, 6000);
      if ("capped" in r) throw new NamingStopped(r.capped);
      cost.eur += r.cost;
      if ("failed" in r) { console.warn(`[themes] naming failed: ${r.failed}`); continue; }
      parseLabels(r.text, some.length).forEach((l, k) => { if (l) out[some[k]!] = l; });
    }
  }
  if (out.some((l) => !l)) throw new NamingStopped("the model left groups without a name");
  return out as Label[];
}

/** The items nearest a group's centre, then a few spread over the rest. */
function sample(ids: string[]): string[] {
  const near = ids.slice(0, 9);
  const rest = ids.slice(9);
  const step = Math.max(1, Math.floor(rest.length / 5));
  return [...near, ...rest.filter((_, i) => i % step === 0).slice(0, 5)];
}

// ── A run ────────────────────────────────────────────────────────────────────

export interface EvolveResult {
  outcome: "done" | "not_due" | "too_little" | "guarded" | "capped" | "failed";
  reason?: string;
  themes?: number;
  changes?: Change[];
  cost: number;
}

const running = new Map<string, Promise<EvolveResult>>();
export const isEvolving = (memberId: string) => running.has(memberId);

/** Place a member's history again if it is time (or `force`). Never throws; a
 *  run already going for that member is shared. */
export function evolve(memberId: string, opts: { force?: boolean; now?: Date } = {}): Promise<EvolveResult> {
  const going = running.get(memberId);
  if (going) return going;
  const p = doEvolve(memberId, opts)
    .catch((err): EvolveResult => ({ outcome: err instanceof NamingStopped ? "capped" : "failed", reason: (err as Error).message, cost: 0 }))
    .then((r) => {
      if (r.outcome === "failed" || r.outcome === "capped") console.warn(`[themes] ${memberId}: ${r.outcome} — ${r.reason}`);
      return r;
    })
    .finally(() => running.delete(memberId));
  running.set(memberId, p);
  return p;
}

async function doEvolve(memberId: string, opts: { force?: boolean; now?: Date }): Promise<EvolveResult> {
  const now = opts.now ?? new Date();
  const who = mappable(memberId);
  if (!who.ok) return { outcome: "guarded", reason: who.reason, cost: 0 };
  const model = getModel(ancillaryModel("domain_mapping"));
  if (model?.tier !== "local" && !aiAllowed(memberId, model?.provider)) {
    return { outcome: "guarded", reason: "the member has not agreed to send their data to this model's provider", cost: 0 };
  }
  const items = [...conversationItems(memberId), ...mailItems(memberId), ...readingItems(memberId)];
  const history = historyOf(items);
  if (!history.enough) return { outcome: "too_little", cost: 0 };
  const due = dueFor(memberId, items, now);
  if (!due && !opts.force) return { outcome: "not_due", cost: 0 };

  // By what the corpus calls them; two files of one name are one item.
  const byKey = new Map(items.map((i) => [i.key, i]));
  const nodes = db.query(`SELECT id, parent_id, name, summary, color, named_by FROM theme_nodes WHERE member_id = ? AND ended_at IS NULL`).all(memberId) as NodeRow[];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const keyOf = new Map(items.map((i) => [`${i.kind}:${i.id}`, i.key]));
  const previous: Record<string, string[]> = {};
  for (const p of db.query(`SELECT kind, item_id, node_id FROM theme_places WHERE member_id = ? AND kind = ?`).all(memberId, history.base!) as Array<{ kind: string; item_id: string; node_id: string }>) {
    const key = keyOf.get(`${p.kind}:${p.item_id}`);
    if (key && byId.has(p.node_id)) (previous[p.node_id] ??= []).push(key);
  }
  const previousParents: Record<string, string[]> = {};
  for (const n of nodes) if (n.parent_id && previous[n.id]) (previousParents[n.parent_id] ??= []).push(n.id);

  const keys = (...kinds: PlaceKind[]) => items.filter((i) => kinds.includes(i.kind)).map((i) => i.key);
  const map = await mapThemes(memberId, {
    base: history.base === "mail" ? "mail" : "conversations",
    conversation_ids: keys("conversation"),
    mail_paths: keys("mail"),
    entry_stems: keys("article", "book").filter((k) => k.startsWith("/")),
    book_uuids: keys("book").filter((k) => !k.startsWith("/")),
    previous,
    previous_parents: previousParents,
  });
  if (!map.leaves.length || map.items < MIN_ITEMS) {
    return { outcome: "failed", reason: `the corpus placed ${map.items} of ${items.length} items`, cost: 0 };
  }

  // Which groups go on, and which need a name.
  const cost = { eur: 0 };
  const goesOn = map.leaves.map((l) => {
    const old = l.from ? byId.get(l.from) : undefined;
    // A name the member gave is never taken back.
    return old && ((l.kept ?? 0) >= SAME || old.named_by === "member") ? old : null;
  });
  const parentGoesOn = map.parents.map((p) => (p.from && byId.has(p.from) ? byId.get(p.from)! : null));
  const taken = [...goesOn, ...parentGoesOn].flatMap((n) => (n ? [n.name] : []));
  const describe = (l: Leaf) =>
    sample(l.ids.filter((k) => byKey.has(k)))
      .map((k) => {
        const i = byKey.get(k)!;
        const opening = i.kind === "conversation" ? openingOf(i.id).slice(0, 170) : "";
        return `- ${i.title || "(untitled)"} (${i.at.slice(0, 7)})${opening ? ` — "${opening}"` : ""}`;
      })
      .join("\n");
  const unnamed = map.leaves.flatMap((_, i) => (goesOn[i] ? [] : [i]));
  const labels = await nameAll(memberId, unnamed.map((i) => describe(map.leaves[i]!)), taken, cost, { group: "groups of conversations of one person, put together because they resemble each other", per: BATCH });
  const leafName = new Map<number, Label>(unnamed.map((i, k) => [i, labels[k]!]));
  const nameOf = (i: number): Label => leafName.get(i) ?? { name: goesOn[i]!.name, text: goesOn[i]!.summary };
  const newParents = map.parents.flatMap((_, i) => (parentGoesOn[i] ? [] : [i]));
  const parentLabels = await nameAll(
    memberId,
    newParents.map((q) => [...map.parents[q]!.leaves].sort((a, b) => map.leaves[b]!.ids.length - map.leaves[a]!.ids.length).map((i) => `- ${nameOf(i).name}`).join("\n")),
    [...taken, ...labels.map((l) => l.name)], cost,
    { group: "sets of subjects. Name each set by what covers its first, most important subjects, in 1 to 3 words", per: COLORS },
  );

  // Written in one go: a run is whole or it did not happen.
  const at = now.toISOString();
  const changes: Change[] = [];
  const previousRun = lastRun(memberId);
  const used = new Set(parentGoesOn.flatMap((p) => (p ? [p.color] : [])));
  const free = Array.from({ length: COLORS }, (_, c) => c).filter((c) => !used.has(c));
  const insertNode = db.query(`INSERT INTO theme_nodes (id, member_id, parent_id, name, summary, color, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const result = db.transaction((): { moved: number | null } => {
    const parentIds = map.parents.map((_, q) => {
      const old = parentGoesOn[q];
      if (old) return old.id;
      const l = parentLabels[newParents.indexOf(q)]!;
      const id = crypto.randomUUID();
      insertNode.run(id, memberId, null, l.name, l.text, free.shift() ?? q % COLORS, at);
      return id;
    });
    const leafIds = map.leaves.map((l, i) => {
      const parent = parentIds[l.parent]!;
      const old = goesOn[i];
      if (old) {
        db.run(`UPDATE theme_nodes SET parent_id = ? WHERE id = ?`, [parent, old.id]);
        return old.id;
      }
      const label = nameOf(i);
      const id = crypto.randomUUID();
      insertNode.run(id, memberId, parent, label.name, label.text, 0, at);
      const other = l.split_from ?? (l.from && byId.has(l.from) ? l.from : null);
      if (previousRun) changes.push(other && byId.has(other) ? { type: "split", id, name: label.name, other, other_name: byId.get(other)!.name } : { type: "new", id, name: label.name });
      return id;
    });
    const alive = new Set([...parentIds, ...leafIds]);
    for (const n of nodes) {
      if (alive.has(n.id)) continue;
      db.run(`UPDATE theme_nodes SET ended_at = ? WHERE id = ?`, [at, n.id]);
      if (!n.parent_id) continue;
      const into = map.gone.find((g) => g.id === n.id)?.into;
      changes.push(into != null
        ? { type: "merged", id: n.id, name: n.name, other: leafIds[into]!, other_name: nameOf(into).name }
        : { type: "ended", id: n.id, name: n.name });
    }
    db.run(`DELETE FROM theme_places WHERE member_id = ?`, [memberId]);
    const put = db.query(`INSERT OR REPLACE INTO theme_places (member_id, kind, item_id, node_id, at, weight, title, x, y, topic) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const dated: Array<{ at: string; theme: string }> = [];
    const place = (key: string, leaf: number) => {
      const i = byKey.get(key);
      if (!i) return;
      const lit = map.atlas?.at[key] ?? [null, null, null];
      // A conversation's title is its own, read when shown; the rest is
      // named here, what it was may be gone by then.
      put.run(memberId, i.kind, i.id, leafIds[leaf]!, i.at, i.weight, i.kind === "conversation" ? "" : i.title, ...(lit as [number, number, number]));
      if (i.kind === history.base) dated.push({ at: i.at, theme: parentIds[map.leaves[leaf]!.parent]! });
    };
    map.leaves.forEach((l, i) => l.ids.forEach((k) => place(k, i)));
    map.beside.forEach((b) => place(b.id, b.leaf));
    const moved = movement(dated, now);
    // What arrived early was not a movement: the rhythm stays what it was.
    const interval = !previousRun ? FIRST_INTERVAL : due === "interval" ? nextInterval(previousRun.interval_days, moved) : previousRun.interval_days;
    const atlas = map.atlas ? JSON.stringify({ model: map.atlas.model, regions: map.atlas.regions, topics: map.atlas.topics }) : null;
    db.run(`UPDATE theme_runs SET atlas_json = NULL WHERE member_id = ?`, [memberId]);
    db.run(
      `INSERT INTO theme_runs (member_id, at, items, moved, interval_days, next_at, changes_json, atlas_json, cost) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [memberId, at, map.items, moved, interval, new Date(now.getTime() + interval * DAY_MS).toISOString(), JSON.stringify(changes), atlas, cost.eur],
    );
    return { moved };
  })();
  console.log(
    `[themes] ${memberId}: ${map.items} items on ${map.leaves.length} sub-themes and ${map.parents.length} themes (${due ?? "forced"}), ` +
      `${unnamed.length + newParents.length} named, ${changes.length} change(s), moved ${result.moved ?? "?"}, €${cost.eur.toFixed(4)}`,
  );
  return { outcome: "done", themes: map.parents.length, changes, cost: cost.eur };
}

/** The night, for every member; one that fails does not stop the others. */
export async function evolveEveryone(memberIds: string[]): Promise<void> {
  for (const id of memberIds) {
    const r = await evolve(id);
    if (r.outcome === "capped") break;
  }
}

// ── The view ─────────────────────────────────────────────────────────────────

const quarterOf = (at: string) => Number(at.slice(0, 4)) * 4 + Math.floor((Number(at.slice(5, 7)) - 1) / 3);

interface PlaceRow { kind: PlaceKind; node_id: string; at: string; weight: number; x: number | null; y: number | null }

/** Places that still stand for something: a deleted conversation is gone from
 *  the view at once, not at the next run. */
const STANDING = `(p.kind != 'conversation' OR EXISTS (SELECT 1 FROM conversations c WHERE c.id = p.item_id AND c.user_id = p.member_id))`;

export function evolutionView(memberId: string) {
  const run = lastRun(memberId);
  const who = mappable(memberId);
  if (!run) {
    const { base: _, ...history } = who.ok
      ? historyOf([...conversationItems(memberId), ...mailItems(memberId), ...readingItems(memberId)])
      : historyOf([]);
    const state = !who.ok ? "unavailable" : !history.enough ? "too_little" : isEvolving(memberId) ? "running" : "pending";
    return { state, history };
  }
  const nodes = db.query(`SELECT id, parent_id, name, summary, color FROM theme_nodes WHERE member_id = ? AND ended_at IS NULL`).all(memberId) as NodeRow[];
  const places = db.query(`SELECT kind, node_id, at, weight, x, y FROM theme_places p WHERE member_id = ? AND ${STANDING}`).all(memberId) as PlaceRow[];
  if (!places.length) return { state: "too_little", history: historyOf([]) };
  let lo = Infinity;
  let hi = -Infinity;
  const counts: Record<PlaceKind, number> = { conversation: 0, mail: 0, article: 0, book: 0 };
  for (const p of places) counts[p.kind]++;
  const conversationsLead = counts.conversation >= MIN_ITEMS || counts.conversation >= counts.mail;
  const lead: PlaceKind = conversationsLead ? "conversation" : "mail";
  // The time shown is that of what makes the groups: a letter from years
  // before the first conversation does not open an empty stretch.
  for (const p of places) {
    if (p.kind !== lead) continue;
    const q = quarterOf(p.at);
    lo = Math.min(lo, q);
    hi = Math.max(hi, q);
  }
  if (lo === Infinity) lo = hi = quarterOf(run.at);
  hi = Math.max(hi, quarterOf(run.at));
  const n = hi - lo + 1;
  const at = (q: number) => Math.max(0, Math.min(n - 1, q - lo));
  const zeros = () => Array<number>(n).fill(0);
  const series = new Map(nodes.filter((x) => x.parent_id).map((x) => [x.id, { asked: zeros(), conversations: zeros(), read: zeros(), received: zeros() }]));
  const order = nodes.filter((x) => !x.parent_id);
  const total = new Map<string, number>();
  const parentOf = new Map(nodes.map((x) => [x.id, x.parent_id]));
  for (const p of places) {
    const s = series.get(p.node_id);
    if (!s) continue;
    // Older than the time shown: counted nowhere rather than in the wrong quarter.
    if (quarterOf(p.at) < lo) continue;
    const q = at(quarterOf(p.at));
    if (p.kind === "conversation") { s.asked[q]! += p.weight; s.conversations[q]!++; }
    else if (p.kind === "mail") s.received[q]!++;
    else s.read[q]!++;
    if (p.kind === lead) {
      const parent = parentOf.get(p.node_id);
      if (parent) total.set(parent, (total.get(parent) ?? 0) + p.weight);
    }
  }
  order.sort((a, b) => (total.get(b.id) ?? 0) - (total.get(a.id) ?? 0));
  const rank = new Map(order.map((x, i) => [x.id, i]));
  const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
  const themes = order.map((t) => ({
    id: t.id, name: t.name, text: t.summary, color: t.color,
    subs: nodes
      .filter((x) => x.parent_id === t.id)
      .map((x) => {
        const s = series.get(x.id)!;
        return { id: x.id, name: x.name, text: x.summary, asked: s.asked.map((v) => Math.round(v * 10) / 10), conversations: s.conversations, read: s.read, received: s.received };
      })
      .sort((a, b) => sum(b.asked) + sum(b.received) - sum(a.asked) - sum(a.received)),
  }));
  let map = null;
  if (run.atlas_json) {
    const atlas = JSON.parse(run.atlas_json) as { regions: Array<Record<string, string>>; topics: Array<Record<string, any>> };
    const lang = memberLocale(memberId) === "fr" ? "fr" : "en";
    const kinds: PlaceKind[] = ["conversation", "article", "book", "mail"];
    map = {
      regions: atlas.regions.map((r) => r[lang] ?? r.en),
      topics: atlas.topics.map((t) => ({ name: t[lang] ?? t.en, region: t.r, x: t.x, y: t.y })),
      // [x, y, quarter, theme, weight, kind]
      points: places.flatMap((p) => p.x === null || p.y === null || quarterOf(p.at) < lo ? [] : [[p.x, p.y, at(quarterOf(p.at)), rank.get(parentOf.get(p.node_id) ?? "") ?? 0, Math.round(p.weight * 10) / 10, kinds.indexOf(p.kind)]]),
    };
  }
  return {
    state: "ready",
    quarters: Array.from({ length: n }, (_, i) => ({ year: Math.floor((lo + i) / 4), quarter: ((lo + i) % 4) + 1 })),
    lead,
    counts,
    themes,
    map,
    changes: JSON.parse(run.changes_json) as Change[],
    run: { at: run.at, next_at: run.next_at },
  };
}

/** What a figure of the view rests on: the items of a theme, a sub-theme or a
 *  subject of the map, newest first, in one quarter when given. */
export function evolutionItems(memberId: string, by: { node?: string; topic?: number; year?: number; quarter?: number }, limit = 200) {
  const where: string[] = ["p.member_id = ?", STANDING];
  const args: Array<string | number> = [memberId];
  if (by.node) { where.push(`(p.node_id = ? OR p.node_id IN (SELECT id FROM theme_nodes WHERE parent_id = ?))`); args.push(by.node, by.node); }
  if (by.topic !== undefined) { where.push(`p.topic = ?`); args.push(by.topic); }
  if (by.year !== undefined && by.quarter !== undefined) {
    const m = (q: number) => String((q - 1) * 3 + 1).padStart(2, "0");
    where.push(`p.at >= ? AND p.at < ?`);
    args.push(`${by.year}-${m(by.quarter)}-01`, by.quarter === 4 ? `${by.year + 1}-01-01` : `${by.year}-${m(by.quarter + 1)}-01`);
  }
  const from = `FROM theme_places p LEFT JOIN conversations c ON p.kind = 'conversation' AND c.id = p.item_id WHERE ${where.join(" AND ")}`;
  const total = (db.query(`SELECT COUNT(*) AS n ${from}`).get(...args) as { n: number }).n;
  const items = db
    .query(`SELECT p.kind, p.item_id AS id, p.at, CASE WHEN p.kind = 'conversation' THEN COALESCE(c.title, '') ELSE p.title END AS title ${from} ORDER BY p.at DESC, p.item_id LIMIT ?`)
    .all(...args, limit);
  return { total, items };
}

/** The member's own name for a theme or a sub-theme: kept from then on. */
export function renameTheme(memberId: string, id: string, name: string): boolean {
  const clean = name.replace(/\s+/g, " ").trim().slice(0, 60);
  if (!clean) return false;
  return Number(db.run(`UPDATE theme_nodes SET name = ?, named_by = 'member' WHERE id = ? AND member_id = ? AND ended_at IS NULL`, [clean, id, memberId]).changes) > 0;
}
