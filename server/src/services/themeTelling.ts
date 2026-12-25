import db from "../db";
import { getUser } from "./users";
import { memberLanguage, memberLocale } from "./domainBriefs";
import { call, parseJsonObject } from "./domainMapping";
import { openConversation, openingGuard } from "./openedConversations";
import { evolutionView, lastRun, type Change } from "./themeEvolution";

// What Maurice says when a member's themes moved (25 December 2026, issue
// #18): one conversation he opens, with one or two things seen and one real
// question — he sees the movement, the member alone knows what it means.
//
// It only announces. Everything it says is in the view, which the last line
// leads to: proposals were taken out of such conversations in October because
// they lived nowhere else. Nothing moved, nothing is said; and the guard of
// openedConversations.ts holds (never a child or a guest, fifteen days apart).
//
// The facts are counted here; the model only puts them into words, and a
// message that says a number it was not given is not sent.

export interface Fact {
  /** The same thing is not said twice in a row. */
  key: string;
  text: string;
}

/** Quarters that count as "now" and as "before". */
const NOW = 2;
const GROWN_MIN = 8;
const GROWN_TIMES = 2.5;
const QUIET_PEAK = 20;
const QUIET_SHARE = 0.05;
const READ_MIN = 4;
/** Hours of the member's day (the household's clock) when a message may come. */
const FROM_HOUR = 9;
const TO_HOUR = 20;
/** A look older than this is no longer news. */
const STALE_DAYS = 30;
const DAY_MS = 86_400_000;

const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);

/** What the view shows that is worth a word, the strongest first. */
export function factsOf(view: any): Fact[] {
  if (view.state !== "ready") return [];
  const facts: Fact[] = [];
  for (const c of view.changes as Change[]) {
    if (c.type === "new") facts.push({ key: `new:${c.id}`, text: `A subject appeared: "${c.name}".` });
    if (c.type === "split") facts.push({ key: `split:${c.id}`, text: `"${c.name}" became a subject of its own; it used to be part of "${c.other_name}".` });
    if (c.type === "merged") facts.push({ key: `merged:${c.id}`, text: `"${c.name}" and "${c.other_name}" are now one subject.` });
  }
  const mail = view.lead === "mail";
  const subs = (view.themes as any[]).flatMap((t) => t.subs).map((s) => ({ ...s, n: (mail ? s.received : s.conversations) as number[] }));
  const quarters = view.quarters as Array<{ year: number; quarter: number }>;
  const Q = quarters.length;
  if (Q < 5) return facts;
  const what = mail ? "mail threads" : "conversations";
  const cut = Q - NOW;
  const totalNow = sum(subs.map((s) => sum(s.n.slice(cut)))) || 1;
  const totalBefore = sum(subs.map((s) => sum(s.n.slice(Math.max(0, cut - 4), cut)))) || 1;
  const since = quarters[cut]!;
  const month = `${["January", "April", "July", "October"][since.quarter - 1]} ${since.year}`;

  const grown = subs
    .map((s) => ({ s, now: sum(s.n.slice(cut)), before: sum(s.n.slice(Math.max(0, cut - 4), cut)) }))
    .map((g) => ({ ...g, times: g.now / totalNow / ((g.before + 1) / totalBefore) }))
    .filter((g) => g.now >= GROWN_MIN && g.times >= GROWN_TIMES)
    .sort((a, b) => b.times * Math.log2(b.now) - a.times * Math.log2(a.now))[0];
  if (grown) facts.push({ key: `grown:${grown.s.id}`, text: `Takes much more room than before: "${grown.s.name}". ${grown.now} ${what} since ${month}, against ${grown.before} in the whole year before that.` });

  const reads = sum(subs.map((s) => sum(s.read.slice(cut)))) || 1;
  const read = subs
    .map((s) => ({ s, read: sum(s.read.slice(cut)) as number, now: sum(s.n.slice(cut)) }))
    .map((r) => ({ ...r, times: r.read / reads / ((r.now + 1) / totalNow) }))
    .filter((r) => r.read >= READ_MIN && r.times >= GROWN_TIMES)
    .sort((a, b) => b.times - a.times)[0];
  if (read) facts.push({ key: `read:${read.s.id}`, text: `Read about more than talked about: "${read.s.name}". Since ${month}, ${read.read} articles or books saved, and ${read.now} ${what}.` });

  const quiet = subs
    .map((s) => {
      const best = Math.max(...Array.from({ length: Math.max(1, cut - 3) }, (_, i) => sum(s.n.slice(i, Math.min(i + 4, cut)))));
      let last = cut - 1;
      while (last > 0 && !s.n[last]) last--;
      return { s, best, now: sum(s.n.slice(cut)), last };
    })
    .filter((q) => q.best >= QUIET_PEAK && q.now <= QUIET_SHARE * q.best)
    // The most recent to fall silent: one that did years ago is no news.
    .sort((a, b) => b.last - a.last || b.best - a.best)[0];
  if (quiet) {
    const l = quarters[quiet.last]!;
    facts.push({ key: `quiet:${quiet.s.id}`, text: `Gone quiet: "${quiet.s.name}". Up to ${quiet.best} ${what} in one year, the last of that time in quarter ${l.quarter} of ${l.year}, and ${quiet.now || "none"} since ${month}.` });
  }
  return facts;
}

const LINK: Record<string, string> = {
  fr: "Voir comment tes thèmes ont évolué", en: "See how your themes evolved", de: "Sehen, wie sich deine Themen entwickelt haben",
  es: "Ver cómo han evolucionado tus temas", it: "Vedere come si sono evoluti i tuoi temi", nl: "Bekijken hoe je thema’s zich ontwikkelden",
  pt: "Ver como os teus temas evoluíram",
};
const TITLE: Record<string, string> = {
  fr: "Ce qui bouge dans tes thèmes", en: "What is moving in your themes", de: "Was sich in deinen Themen bewegt", es: "Lo que se mueve en tus temas",
  it: "Che cosa si muove nei tuoi temi", nl: "Wat er beweegt in je thema’s", pt: "O que se move nos teus temas",
};

/** Is this message fit to be sent? Its numbers are those it was given, it
 *  asks one question (two at most), and it is short. */
export function fit(text: string, facts: Fact[]): boolean {
  const words = text.split(/\s+/).filter(Boolean).length;
  const given = new Set(facts.flatMap((f) => f.text.match(/\d+/g) ?? []).map(Number));
  const invented = (text.match(/\d+/g) ?? []).some((n) => !given.has(Number(n)));
  const questions = (text.match(/\?/g) ?? []).length;
  return words >= 25 && words <= 140 && !invented && questions >= 1 && questions <= 2 && !/https?:|\]\(/.test(text);
}

/** The facts, in Maurice's words. */
export async function word(memberId: string, facts: Fact[]): Promise<string | "capped" | "unfit"> {
  const who = getUser(memberId)?.display_name || "the member";
  const system = `You are Maurice, a discreet and warm personal assistant. You write to ${who}, unprompted, about what you noticed in what they have been interested in. Answer in ${memberLanguage(memberId)}, addressing them as "you" (the familiar form where the language has one — "tu" in French). Return one JSON object and nothing else.`;
  const prompt = [
    `What you noticed:\n${facts.map((f) => `- ${f.text}`).join("\n")}`,
    `Write the message, 40 to 90 words, in two or three short paragraphs:\n- only what is above: suppose nothing about their life or feelings, add no number and no date of your own;\n- no compliment, no advice, no list, no solemn greeting, no link;\n- keep the names of the subjects as they are written;\n- do not say what you feel about it, nor that you do not know;\n- end with one plain, concrete question about one of these subjects, that they would like to answer: has it ended, has something begun? You see the movement, they alone know the reason.`,
    `Return {"message": "…"}.`,
  ].join("\n\n");
  for (let pass = 0; pass < 2; pass++) {
    const r = await call(memberId, "domain_mapping", system, prompt, 0.4 + 0.2 * pass);
    if ("capped" in r) return "capped";
    if ("failed" in r) continue;
    const text = String(parseJsonObject(r.text)?.message ?? "").trim();
    if (fit(text, facts)) return text;
  }
  return "unfit";
}

export type Told = "sent" | "nothing" | "not_now" | "unfit" | "capped";

/** Say what the last look showed, once. */
export async function tell(memberId: string, now = new Date()): Promise<Told> {
  const run = lastRun(memberId);
  if (!run || run.told_at || now.getTime() - Date.parse(run.at) > STALE_DAYS * DAY_MS) return "nothing";
  if (!openingGuard(memberId, now).ok) return "not_now";
  const settle = (facts: Fact[]) => db.run(`UPDATE theme_runs SET told_at = ?, told_json = ? WHERE id = ?`, [now.toISOString(), JSON.stringify(facts.map((f) => f.key)), run.id]);

  const said = new Set((db.query(`SELECT told_json FROM theme_runs WHERE member_id = ? AND told_json IS NOT NULL ORDER BY id DESC LIMIT 3`).all(memberId) as Array<{ told_json: string }>).flatMap((r) => JSON.parse(r.told_json) as string[]));
  const facts = factsOf(evolutionView(memberId)).filter((f) => !said.has(f.key)).slice(0, 2);
  if (!facts.length) { settle([]); return "nothing"; }

  const text = await word(memberId, facts);
  if (text === "capped" || text === "unfit") return text;
  const lang = memberLocale(memberId);
  const opened = await openConversation({ memberId, title: TITLE[lang] ?? TITLE.en!, text: `${text}\n\n[${LINK[lang] ?? LINK.en}](maurice://themes)` });
  if (!opened.ok) return "not_now";
  settle(facts);
  return "sent";
}

/** One try a day for each member, in the hours one may be written to. */
const tried = new Map<string, string>();

export async function tellEveryone(memberIds: string[], now = new Date()): Promise<void> {
  if (now.getHours() < FROM_HOUR || now.getHours() >= TO_HOUR) return;
  const today = now.toDateString();
  for (const id of memberIds) {
    if (tried.get(id) === today) continue;
    const run = lastRun(id);
    if (!run || run.told_at) continue;
    tried.set(id, today);
    const r = await tell(id, now);
    if (r !== "not_now") console.log(`[themes] told ${id}: ${r}`);
    if (r === "capped") break;
  }
}
