// A Carnet entry on a room's table (Candide, 30 November 2026): an article, a
// film, a series, a book's fiche, a podcast, an album, a game… put there by a
// participant is drawn in the thread as a card — its cover, its title, its
// kind — and whoever taps it either opens it in their own Carnet, when they
// have it, or is asked to add it there.
//
// "Having it" is, in order: being the one who put it there; having it shared
// with you (entry_shares); for an article, having your own copy of the same
// page (same canonical address); otherwise an entry of your own of the same
// kind under the same name. Adding it is what sharing an entry in the
// household already does (data-api routes/garden-entries.ts): the entry is
// shared with the member, and an article is moreover given — they get their
// own copy, made in the background.

import db from "../../db";
import { gardenFor } from "../../../data-api/services/gardenFiche";
import { listGardenEntries, type GardenEntry } from "../../../data-api/services/gardenEntries";
import { shareEntry, EntryShareError } from "../../../data-api/services/entryShares";
import { findArticleFiche } from "../../../data-api/services/gardenArticles";
import { findArticleBySlug, giveSharedArticle } from "../../../data-api/services/articleSummary";
import { parseFicheId } from "./fiches";

/** What the thread's card shows of an entry, as its owner has it. */
export interface EntryFace {
  collection: string;
  locale: string;
  slug: string;
  /** Its cover, served to any member (`/api/garden-images/…`), or a web address. */
  image: string | null;
}

/** Where an entry is in the viewer's own Carnet: `ref` is Carnet's id for it
 *  (`@<owner>/…` for one shared with them), `web_path` its page in their
 *  garden when it has one. */
export interface InCarnet {
  ref: string;
  web_path: string | null;
}

type Owner = { id: string; username: string };

function ownerOf(id: string): Owner | null {
  return db.query(`SELECT id, username FROM users WHERE id = ?`).get(id) as Owner | null;
}

function entryIn(memberId: string, collection: string, locale: string, slug: string): GardenEntry | null {
  const garden = gardenFor(memberId);
  if (!garden) return null;
  return listGardenEntries(garden).find((e) => e.collection === collection && e.locale === locale && e.slug === slug) ?? null;
}

/** A cover under the owner's `images/resources/`, as any member may load it. */
function openImage(username: string, image: string | null): string | null {
  if (!image) return null;
  const prefix = `/images/${username}/resources/`;
  if (image.startsWith(prefix)) return `/api/garden-images/${username}/${image.slice(prefix.length)}`;
  return /^https?:\/\//.test(image) ? image : null;
}

/** The entry a table item is, when it is one (a `fiche` item), with its cover. */
export function entryFace(ownerId: string, item: { type: string; id: string | number }): EntryFace | null {
  if (item.type !== "fiche") return null;
  // The composer names a fiche by its file stem (`<slug>-fiche`); the entry's
  // slug, Carnet's and the shares', is the stem without it.
  const at = parseFicheId(String(item.id));
  const owner = ownerOf(ownerId);
  if (!at || !owner || !at.slug.endsWith("-fiche")) return null;
  const slug = at.slug.slice(0, -"-fiche".length);
  const entry = entryIn(ownerId, at.collection, at.locale, slug);
  return { collection: at.collection, locale: at.locale, slug, image: openImage(owner.username, entry?.image ?? null) };
}

const webPath = (e: GardenEntry | null) => e?.card?.web_path ?? e?.fiche?.web_path ?? null;

/** An entry of the member's own, as Carnet and their garden name it. */
export function ownEntryCarnet(memberId: string, collection: string, locale: string, slug: string): InCarnet {
  return { ref: `${collection}/${locale}/${slug}`, web_path: webPath(entryIn(memberId, collection, locale, slug)) };
}

/** Where the viewer has this entry in their own Carnet, or null. */
export function inCarnet(viewerId: string, ownerId: string, face: EntryFace): InCarnet | null {
  const { collection, locale, slug } = face;
  if (viewerId === ownerId) {
    return { ref: `${collection}/${locale}/${slug}`, web_path: webPath(entryIn(ownerId, collection, locale, slug)) };
  }
  const owner = ownerOf(ownerId);
  if (!owner) return null;
  const shared = db
    .query(`SELECT 1 FROM entry_shares WHERE owner_id = ? AND collection = ? AND locale = ? AND slug = ? AND member_id = ?`)
    .get(ownerId, collection, locale, slug, viewerId);
  if (shared) return { ref: `@${owner.username}/${collection}/${locale}/${slug}`, web_path: null };
  const mine = gardenFor(viewerId);
  if (!mine) return null;
  if (collection === "articles") {
    try {
      const theirs = findArticleBySlug(ownerId, slug, locale);
      const copy = findArticleFiche(mine, theirs.url, theirs.canonical_url);
      if (copy) return { ref: `articles/${copy.locale}/${copy.slug}`, web_path: webPath(entryIn(viewerId, "articles", copy.locale, copy.slug)) };
    } catch {
      // The owner's article is gone: nothing to match against.
    }
    return null;
  }
  const own = listGardenEntries(mine).find((e) => e.collection === collection && e.slug === slug);
  return own ? { ref: `${own.collection}/${own.locale}/${own.slug}`, web_path: webPath(own) } : null;
}

export type AddResult = { ok: true; carnet: InCarnet } | { ok: false; status: 403 | 404 | 409; error: string };

/** Add the entry to the viewer's Carnet, as sharing it in the household does. */
export function addToViewerCarnet(viewerId: string, ownerId: string, face: EntryFace, title: string): AddResult {
  const had = inCarnet(viewerId, ownerId, face);
  if (had) return { ok: false, status: 409, error: "already" };
  const owner = ownerOf(ownerId);
  if (!owner || !entryIn(ownerId, face.collection, face.locale, face.slug)) return { ok: false, status: 404, error: "Not found" };
  try {
    shareEntry({ owner_id: ownerId, collection: face.collection, locale: face.locale, slug: face.slug }, viewerId, title);
  } catch (e) {
    if (e instanceof EntryShareError) return { ok: false, status: e.status === 403 ? 403 : 404, error: e.message };
    throw e;
  }
  // An article is given: the member's own copy follows in a few seconds.
  if (face.collection === "articles") giveSharedArticle(owner, face.locale, face.slug, viewerId);
  return { ok: true, carnet: { ref: `@${owner.username}/${face.collection}/${face.locale}/${face.slug}`, web_path: null } };
}
