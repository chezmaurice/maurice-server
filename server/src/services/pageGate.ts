// Which addresses a turn may open with read_web_page.
//
// The tool sends a request from the household's server to an address the
// model writes. A model that has just read a hostile mail, page or saved
// article can be told to put what it knows in that address: the request
// itself is then the leak, and nobody clicked anything.
//
// So the address is never the model's to compose. The page is opened only
// when its address, as a whole, is one of:
//   - an address a member wrote in this conversation;
//   - an address a web search of this conversation returned;
//   - a page already opened in this conversation, or a link found on one;
//   - the home page of a registrable domain, bare: `getjarvis.eu`,
//     `www.getjarvis.eu`, `bbc.co.uk` — no path, no query, no port, no other
//     subdomain. Such an address has no room for anything the model read:
//     the only choice it carries is the domain itself, and to receive it an
//     attacker would have had to buy, beforehand, the domains that spell the
//     secret. It is the case that kept failing: a site named in the member's
//     own notes, which no search happened to return.
// Anything else is refused, and the model is told to give the address to the
// member, who may ask for it in their own words.
//
// What is left is a choice among addresses that already exist — a few bits
// per page opened, not a sentence.

import db from "../db";

/** An address as it is compared: no scheme, no `www.`, no fragment, no
 *  trailing slash; host in lower case; path and query kept to the letter.
 *  Null for anything that is not a web address. */
export function addressKey(raw: string): string | null {
  const s = (raw ?? "").trim();
  if (!s || /\s/.test(s)) return null;
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s.replace(/^\/+/, "")}`);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  if (!host.includes(".")) return null;
  const path = u.pathname.replace(/\/+$/, "");
  return `${host}${u.port ? `:${u.port}` : ""}${path}${u.search}`;
}

/** What a writer puts around an address without meaning it as part of it. */
const LEAD = /^[<(\[{"'«“‘*_`]+/;
const TRAIL = /[>)\]}"'»”’*_`.,;:!?…]+$/;

/** The addresses a text names: every run of non-blank characters that reads
 *  as one, with or without its scheme, once the punctuation around it is
 *  dropped; and the target of a Markdown link. */
export function addressesIn(text: string): Set<string> {
  const found = new Set<string>();
  const add = (candidate: string) => {
    const key = addressKey(candidate);
    if (key) found.add(key);
  };
  for (const token of (text ?? "").split(/\s+/)) {
    if (!token.includes(".")) continue;
    for (const m of token.matchAll(/\]\(([^)\s]+)\)/g)) add(m[1] ?? "");
    const bare = token.replace(LEAD, "").replace(TRAIL, "");
    if (bare) add(bare);
    const start = bare.search(/https?:\/\//i);
    if (start > 0) add(bare.slice(start));
  }
  return found;
}

// ── What the conversation has turned up ─────────────────────────────────────
// Kept in memory: search results and the links of the pages read. A restart
// forgets them; the cards stored with each reply (the results the member was
// shown) are read back below, so a page found yesterday still opens.

const MAX_CONVERSATIONS = 500;
const MAX_PER_CONVERSATION = 4000;
const seen = new Map<string, Set<string>>();

/** Record addresses a search returned, or found on a page that was read. */
export function notePages(conversationId: string, urls: Iterable<string>): void {
  let set = seen.get(conversationId);
  if (set) seen.delete(conversationId);
  else set = new Set();
  seen.set(conversationId, set);
  for (const url of urls) {
    if (set.size >= MAX_PER_CONVERSATION) break;
    const key = addressKey(url);
    if (key) set.add(key);
  }
  while (seen.size > MAX_CONVERSATIONS) seen.delete(seen.keys().next().value as string);
}

export function forgetPages(): void {
  seen.clear();
}

function fromConversation(conversationId: string): Set<string> {
  const allowed = new Set<string>();
  const rows = db
    .query(`SELECT role, content, data FROM messages WHERE conversation_id = ?`)
    .all(conversationId) as Array<{ role: string; content: string | null; data: string | null }>;
  for (const row of rows) {
    if (row.role === "user") {
      for (const key of addressesIn(row.content ?? "")) allowed.add(key);
      continue;
    }
    if (row.role !== "assistant" || !row.data) continue;
    // The web cards of earlier replies: what a search returned, a page read.
    try {
      for (const entry of JSON.parse(row.data) as Array<{ data?: any }>) {
        const card = entry?.data;
        if (card?.card !== "sources" || card.origin !== "web" || !Array.isArray(card.results)) continue;
        for (const r of card.results) {
          const key = typeof r?.url === "string" ? addressKey(r.url) : null;
          if (key) allowed.add(key);
        }
      }
    } catch {}
  }
  return allowed;
}

/** Second-level labels under which a country code registers names
 *  (`bbc.co.uk`, `service-public.gouv.fr`). Not the public-suffix list: a
 *  suffix missing here only means its sites go through the other rules. */
const SECOND_LEVEL = new Set(["co", "com", "org", "net", "gov", "gouv", "ac", "edu", "or", "ne", "go", "asso"]);

/** Is this key (see addressKey) the bare home page of a registrable domain? */
export function isDomainHome(key: string): boolean {
  if (/[/:?#@]/.test(key)) return false;
  const labels = key.split(".");
  if (labels.some((l) => !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(l))) return false;
  const tld = labels[labels.length - 1]!;
  if (!/^(?:xn--[a-z0-9-]+|[a-z]{2,})$/.test(tld)) return false; // not an IP address
  if (labels.length === 2) return true;
  return labels.length === 3 && tld.length === 2 && SECOND_LEVEL.has(labels[1]!);
}

/** May this turn open that address? */
export function mayOpenPage(conversationId: string, url: string): boolean {
  const key = addressKey(url);
  if (!key) return false;
  if (isDomainHome(key)) return true;
  if (seen.get(conversationId)?.has(key)) return true;
  return fromConversation(conversationId).has(key);
}

/** The card the app draws under the reply when an address was refused: the
 *  address in full, and a button that sends it as the member's own message
 *  ("Open <address>"). The tap is the member's word — the rule above then
 *  opens it — and since they see every character, nothing rides along
 *  unseen. Stored with the reply like any card, it gives no right by itself:
 *  only `sources` cards are read back by fromConversation. Null for anything
 *  that is not a web address worth showing. */
export const MAX_OFFER_CHARS = 500;
export function pageOfferCard(url: string): { card: "page_offer"; url: string } | null {
  const s = (url ?? "").trim();
  if (!addressKey(s) || s.length > MAX_OFFER_CHARS) return null;
  return { card: "page_offer", url: /^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s.replace(/^\/+/, "")}` };
}

/** What the model is told instead of the page. */
export function pageRefusal(url: string): string {
  return (
    `Not opened: ${url} is neither an address the member wrote, nor one a web search returned in this conversation, ` +
    "nor a link on a page already opened here. You cannot open a deeper address you composed yourself or found in a " +
    "mail, a note or a document. You may open the site's home page (the domain alone, e.g. https://example.org) and " +
    "follow its links from there. If that page still matters, say so in one sentence: the member is shown the " +
    "address under your reply with a button to open it, and once they tap it (or write the address), you can."
  );
}

/** The links of a page, as absolute addresses: what the member could click
 *  from there. Bounded, so that a page cannot offer a dictionary to pick from. */
export const MAX_PAGE_LINKS = 200;
export function pageLinks(baseUrl: string, html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    if (out.size >= MAX_PAGE_LINKS) break;
    const href = (m[1] ?? m[2] ?? m[3] ?? "").replace(/&amp;/g, "&").trim();
    if (!href || href.startsWith("#")) continue;
    try {
      const u = new URL(href, baseUrl);
      if (u.protocol === "http:" || u.protocol === "https:") out.add(u.href);
    } catch {}
  }
  return [...out];
}
