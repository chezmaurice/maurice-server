// A link's card (Candide, 30 November 2026): an address pasted in a message,
// or a page shared from Safari, shows under the message as a card — the site,
// the cover, the title — the way Messages and WhatsApp draw one, and the
// message keeps its text. Tapped, the card opens the article in the member's
// own Carnet when they have it there, and otherwise offers to add it.
//
// The household's server reads the address, not each phone: once, for
// everyone in the room, and the card is kept with the message, so it reads the
// same later and the members' phones never contact the site. The cover is
// fetched too and kept here, shrunk (`/api/link-images/<name>`).
//
// A page Safari rendered comes with its HTML: kept beside the card, it is what
// an addition to Carnet from the card saves, so an article read past a paywall
// keeps its text. Whoever adds it gets that text — as a member given an
// article in the household does.

import { createHash } from "crypto";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import sharp from "sharp";
import db, { dataDir } from "../db";
import {
  BROWSER_UA, safeFetch, extractArticleFromHtml, canonicalizeUrl, metaRefreshTarget,
} from "../../data-api/services/articleExtract";
import { gardenFor } from "../../data-api/services/gardenFiche";
import { findArticleFiche, saveArticleFiche, ArticleSaveError } from "../../data-api/services/gardenArticles";
import { scheduleArticleSummary } from "../../data-api/services/articleSummary";
import { ownEntryCarnet, type InCarnet } from "./composer/tableEntries";

/** What the card shows. `image` is served by this household, or null. */
export interface LinkCard {
  url: string;
  title: string;
  site: string;
  description: string;
  image: string | null;
}

/** Cards a message may carry at most. */
export const MAX_LINKS_PER_MESSAGE = 4;
/** A card read this long ago is read again the next time it is asked for. */
const FRESH_MS = 7 * 24 * 3600 * 1000;
/** A page that could not be read is tried again after this. */
const RETRY_MS = 3600 * 1000;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_HTML_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_WIDTH = 720;

export const linkImagesDir = join(dataDir, "link-images");
mkdirSync(linkImagesDir, { recursive: true });

type Row = {
  url_key: string; url: string; canonical: string; title: string; site: string; description: string;
  image: string | null; html: string | null; read: number; fetched_at: string;
};

export class LinkError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 | 422 | 502) { super(message); }
}

/** An address a card can be made of: http(s), nothing else. */
export function linkAddress(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s || s.length > 2048) return null;
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

function host(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; }
}

function cardOf(r: Row): LinkCard {
  return {
    url: r.url,
    title: r.title,
    site: r.site || host(r.url),
    description: r.description,
    image: r.image ? `/api/link-images/${r.image}` : null,
  };
}

function rowFor(key: string): Row | null {
  return db.query(`SELECT * FROM link_previews WHERE url_key = ?`).get(key) as Row | null;
}

function fresh(r: Row): boolean {
  const age = Date.now() - Date.parse(r.fetched_at.replace(" ", "T") + "Z");
  return age < (r.read ? FRESH_MS : RETRY_MS);
}

async function fetchPage(url: string): Promise<{ url: string; html: string }> {
  let current = url;
  for (let hop = 0; ; hop++) {
    const resp = await safeFetch(current, {
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
        "Accept-Language": "fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7",
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!resp.ok) throw new Error(`the site answered ${resp.status}`);
    const type = (resp.headers.get("content-type") ?? "").toLowerCase();
    if (type && !/html|xml/.test(type)) throw new Error(`not a web page (${type.split(";")[0]})`);
    if (Number(resp.headers.get("content-length") ?? 0) > MAX_HTML_BYTES) throw new Error("page too large");
    const html = await resp.text();
    if (html.length > MAX_HTML_BYTES) throw new Error("page too large");
    const refresh = hop < 2 ? metaRefreshTarget(html, current) : "";
    if (!refresh || refresh === current) return { url: current, html };
    current = refresh;
  }
}

/** The cover, fetched and shrunk into this household's folder; its file name, or null. */
async function keepImage(raw: string, base: string): Promise<string | null> {
  let src: string;
  try { src = new URL(raw, base).toString(); } catch { return null; }
  if (!/^https?:/.test(src)) return null;
  const name = createHash("sha256").update(src).digest("hex").slice(0, 32) + ".jpg";
  if (existsSync(join(linkImagesDir, name))) return name;
  try {
    const resp = await safeFetch(src, {
      headers: { "User-Agent": BROWSER_UA, Accept: "image/*" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!resp.ok || !(resp.headers.get("content-type") ?? "").toLowerCase().startsWith("image/")) return null;
    if (Number(resp.headers.get("content-length") ?? 0) > MAX_IMAGE_BYTES) return null;
    const bytes = Buffer.from(await resp.arrayBuffer());
    if (bytes.length > MAX_IMAGE_BYTES) return null;
    const jpeg = await sharp(bytes, { limitInputPixels: 40_000_000 })
      .rotate()
      .resize({ width: IMAGE_WIDTH, withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: 80 })
      .toBuffer();
    writeFileSync(join(linkImagesDir, name), jpeg);
    return name;
  } catch {
    return null;
  }
}

async function read(url: string, key: string, html: string | null): Promise<Row> {
  let page: { url: string; html: string } | null = html ? { url, html } : null;
  if (!page) {
    try { page = await fetchPage(url); } catch { page = null; }
  }
  let row: Row;
  if (page) {
    let meta: ReturnType<typeof extractArticleFromHtml> | null = null;
    try { meta = extractArticleFromHtml(page.url, page.html); } catch { meta = null; }
    const image = meta?.image ? await keepImage(meta.image, page.url) : null;
    row = {
      url_key: key, url, canonical: meta?.canonical_url ? canonicalizeUrl(new URL(meta.canonical_url, page.url).toString()) : "",
      title: (meta?.title ?? "").slice(0, 300), site: (meta?.site_name || host(page.url)).slice(0, 120),
      description: (meta?.description ?? "").slice(0, 400), image,
      html, read: meta ? 1 : 0, fetched_at: "",
    };
  } else {
    row = { url_key: key, url, canonical: "", title: "", site: host(url), description: "", image: null, html: null, read: 0, fetched_at: "" };
  }
  // A Safari page already kept is not lost to a later plain fetch.
  db.run(
    `INSERT INTO link_previews (url_key, url, canonical, title, site, description, image, html, read, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(url_key) DO UPDATE SET
       url = excluded.url, canonical = excluded.canonical, title = excluded.title, site = excluded.site,
       description = excluded.description, image = excluded.image,
       html = COALESCE(excluded.html, link_previews.html), read = excluded.read, fetched_at = excluded.fetched_at`,
    [row.url_key, row.url, row.canonical, row.title, row.site, row.description, row.image, row.html, row.read],
  );
  return rowFor(key)!;
}

const pending = new Map<string, Promise<Row>>();

/**
 * The card for an address: from what this household already read, or read
 * now. Never throws for a page that cannot be read — its card is then the
 * site's name alone, as Messages does. `html` is the page Safari rendered.
 */
export async function linkCard(raw: string, html?: string | null): Promise<LinkCard> {
  const url = linkAddress(raw);
  if (!url) throw new LinkError("not a web address", 400);
  if (html && html.length > MAX_HTML_BYTES) throw new LinkError("page too large", 400);
  const key = canonicalizeUrl(url);
  const known = rowFor(key);
  if (known && fresh(known) && (!html || known.html)) return cardOf(known);
  if (!html) {
    const running = pending.get(key);
    if (running) return cardOf(await running);
  }
  const job = read(url, key, html || null);
  if (!html) pending.set(key, job);
  try {
    return cardOf(await job);
  } finally {
    if (pending.get(key) === job) pending.delete(key);
  }
}

/**
 * The cards a message is sent with: the addresses the app asked for, each in
 * the message's own text, read in a few seconds at most — a card that takes
 * longer is left out rather than hold the message back.
 */
export async function cardsForMessage(asked: unknown, content: string): Promise<LinkCard[]> {
  if (!Array.isArray(asked)) return [];
  const urls = [...new Set(asked.map(linkAddress).filter((u): u is string => !!u))]
    .filter((u) => content.includes(u) || content.includes(u.replace(/\/$/, "")))
    .slice(0, MAX_LINKS_PER_MESSAGE);
  const cards = await Promise.all(urls.map((u) =>
    Promise.race([
      linkCard(u).catch(() => null),
      new Promise<null>((done) => setTimeout(() => done(null), 6000)),
    ])));
  return cards.filter((c): c is LinkCard => !!c);
}

/** Where the member has this article in their own Carnet, or null. */
export function linkInCarnet(memberId: string, raw: string): InCarnet | null {
  const url = linkAddress(raw);
  if (!url) throw new LinkError("not a web address", 400);
  const garden = gardenFor(memberId);
  if (!garden) return null;
  const known = rowFor(canonicalizeUrl(url));
  const found = findArticleFiche(garden, ...[url, known?.canonical ? `https://${known.canonical}` : ""].filter(Boolean));
  return found ? ownEntryCarnet(memberId, "articles", found.locale, found.slug) : null;
}

/** Save the article to the member's Carnet — from the page Safari rendered, when one was shared. */
export async function addLinkToCarnet(memberId: string, raw: string): Promise<InCarnet> {
  const url = linkAddress(raw);
  if (!url) throw new LinkError("not a web address", 400);
  if (linkInCarnet(memberId, url)) throw new LinkError("already", 409);
  const known = rowFor(canonicalizeUrl(url));
  try {
    const saved = await saveArticleFiche(memberId, {
      url,
      html: known?.html ?? undefined,
      title: known?.title || undefined,
      source_client: "maurice-link",
    });
    if (!saved.duplicate && !saved.needs_capture) scheduleArticleSummary(memberId, saved);
    return ownEntryCarnet(memberId, "articles", saved.locale, saved.slug);
  } catch (e) {
    if (e instanceof ArticleSaveError) throw new LinkError(e.message, e.status === 404 ? 404 : 422);
    throw e;
  }
}
