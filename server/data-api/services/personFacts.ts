/**
 * Who a person is — what their entry says of them beside a name.
 *
 * A person kept in the garden is an entry like a book or a film, and reads
 * like one: a portrait where a cover would be, and under the name a few plain
 * facts — what they do, where they are from, when they were born and died.
 * The facts are Wikidata's, written into the fiche's `meta` by the garden tool
 * when the fiche is opened on someone it knows (tools/garden/server.py,
 * `_person_meta_from_entity`). Someone from the member's own life has none:
 * their entry is a name and what was written on it.
 *
 * A fiche written before the facts were kept carries the Wikidata id alone.
 * It is brought up to date the first time the shelf lists it: `open_fiche` on
 * an existing person refreshes what is missing and fetches the portrait.
 */

import type { GardenRef } from "./gardenFiche";

/** Mirrors `_PERSON_FACTS` in the garden tool: the version of the facts a fiche holds. */
export const PERSON_FACTS = 1;

export interface PersonFacts {
  /** One line, as an encyclopedia opens: "German philosopher". */
  description: string | null;
  /** What they do, three at most, in the entry's language where it is known. */
  occupations: string[];
  /** "1949-07-18", "1949-07" or "1949" ("-0427" before our era) — as precise as is known. */
  born: string | null;
  died: string | null;
  /** The country they are a citizen of. */
  country: string | null;
  /** Where to read more. */
  wikipedia: string | null;
}

type Fields = Record<string, any>;

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
/** YAML reads a bare year as a number, and a full date as a Date. */
const day = (v: unknown): string | null => {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === "number" && Number.isInteger(v)) return String(v).padStart(4, "0");
  const s = text(v);
  return s && /^-?\d{4}(-\d{2}){0,2}$/.test(s) ? s : null;
};

/** What the entry says of the person: the fiche's facts, a card's `role` failing a description. */
export function personOf(card: Fields | null, meta: Fields | null): PersonFacts {
  const m = meta ?? {};
  const occupations = Array.isArray(m.occupations) ? m.occupations.map(text).filter((o): o is string => !!o).slice(0, 3) : [];
  const wikipedia = text(m.wikipedia);
  return {
    description: text(m.description) ?? text(card?.role),
    occupations,
    born: day(m.born),
    died: day(m.died),
    country: text(m.country),
    wikipedia: wikipedia && /^https:\/\/[a-z-]+\.wikipedia\.org\//.test(wikipedia) ? wikipedia : null,
  };
}

/** The line a row says a person by: what they do, or how they are described. */
export function personByline(person: PersonFacts): string | null {
  return person.occupations.slice(0, 2).join(", ") || person.description;
}

/** Is this a fiche the garden tool knows more about than it says? */
export function isStale(meta: Fields | null): boolean {
  return !!text(meta?.wikidata_id) && !(Number(meta?.facts ?? 0) >= PERSON_FACTS);
}

// ── Bringing old fiches up to date ──

type Refresher = (memberId: string, ref: { locale: string; slug: string }) => Promise<void>;

async function viaGardenTool(memberId: string, ref: { locale: string; slug: string }): Promise<void> {
  const { McpSession } = await import("../../src/services/mcpClient");
  const session = await McpSession.open(memberId);
  const { text: answer, isError } = await session.callTool("garden__open_fiche", {
    resource_collection: "people", resource_id: ref.slug, locale: ref.locale,
  });
  if (isError || answer.startsWith("Error: ")) throw new Error(answer || "open_fiche failed");
}

let refresher: Refresher = viaGardenTool;
/** Tests replace the garden tool. */
export function setPersonRefresher(fn: Refresher | null): void {
  refresher = fn ?? viaGardenTool;
}

/** Asked once per run of the server: a person Wikidata cannot be reached for is not asked for on every list. */
const asked = new Set<string>();
let queue: Promise<void> = Promise.resolve();

/**
 * Have the garden tool complete these fiches, one after the other, without
 * making the list wait: the facts are there the next time it is read.
 */
export function refreshPeople(memberId: string, garden: GardenRef, refs: { locale: string; slug: string }[]): void {
  for (const ref of refs) {
    const key = `${garden.username}/${ref.locale}/${ref.slug}`;
    if (asked.has(key)) continue;
    asked.add(key);
    queue = queue.then(() => refresher(memberId, ref)).catch((err) => {
      console.warn(`[people] ${key} could not be completed (${(err as Error).message})`);
    });
  }
}

/** The refreshes under way — tests wait for them. */
export function peopleRefreshed(): Promise<void> {
  return queue;
}
