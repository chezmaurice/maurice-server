/**
 * Which document each movement answers to.
 *
 * No model has a say. A movement is `matched` on a reference with the amount,
 * or on the amount with the same party and a near date. Anything weaker is
 * `proposed`, for someone to confirm, with what is missing said (`why`);
 * otherwise the document is `missing`. A document answers for one payment
 * only, so that the same invoice paid twice shows.
 */
import type { Movement } from "./statements";
import type { Ubl } from "./ubl";

export interface Paper {
  id: string; name: string; title: string; kind: string; date: string | null;
  parties: string[]; text: string;
  ubl: Ubl | null;
}
export type Why =
  | "reference" | "party" | "sum" | "credited"          // matched
  | "gap" | "amount_only" | "reference_used"              // proposed
  | "tax" | "loan" | "own" | "wages" | "card" | "refund"  // none expected
  | "no_statement" | "";
export interface Answer {
  state: "matched" | "proposed" | "missing" | "none";
  why: Why;
  papers: string[];
  /** Paid minus what the documents say, in cents, when they differ. */
  gap: number;
}

const DAY = 86_400_000;
const days = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / DAY);
const flat = (s: string) => s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toUpperCase();
const digits = (s: string) => s.replace(/\D/g, "");

/** Words that tell nobody apart: legal forms, trades, places a card prints. */
const COMMON = new Set(("EUROPE EUROPEAN PAYMENTS PAYMENT SARL SUCC SUCCURSALE SERVICES SERVICE SOFTWARE SOLUTIONS BELGIUM BELGIE BELGIQUE BELG FRANCE IRELAND LIMITED COMPANY GROUP GMBH " +
  "INTERNATIONAL STICHTING ONLINE STORE STRIPE CITY SUBSCRIPTION SUBSCR FEATURES LABELS BRUSSELS BRUXELLES BRUXELLE BRUSSEL PARIS DUBLIN AMSTERDAM LONDON FRANCISCO SINGAPORE WILMINGTON " +
  "TORONTO MOUNTAIN VIEW CORK BANQUE BANK SOCIETE ELECTRONICS TECHNOLOGY TECHNOLOGIES FRAIS COMPTE GESTION LIES " +
  "THE AND FOR LES DES DUE DEN VAN SAN SUB PRO COM NET ORG WWW INC LLC LTD SAS SRL SPRL BVBA PBC USA EUR USD PAR SUR AVEC DATE PAGE RUE AVENUE").split(" "));
/** One house under two names. */
const SAME: Record<string, string> = { CLAUDE: "ANTHROPIC", CHATGPT: "OPENAI", BELGACOM: "PROXIMUS" };
export const words = (s: string): string[] => {
  const f = flat(s), dotted = [...f.matchAll(/\b([A-Z0-9]+)\.([A-Z]{2,3})\b/g)].map((m) => m[1]! + m[2]!);
  return [...new Set([...f.split(/[^A-Z0-9]+/), ...dotted].filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !COMMON.has(w)).map((w) => SAME[w] ?? w))];
};

const ABROAD: Record<string, string> = { $: "USD", "€": "EUR", "£": "GBP" };
interface Known { p: Paper; flat: string; digits: string; joined: string; who: Set<string>; ibans: string; amounts: Set<number>; total: number | null; currency: string; dates: string[]; date: string | null; credit: boolean; number: string }

/** Every amount written with its cents. */
function amountsIn(text: string): Set<number> {
  const out = new Set<number>();
  for (const m of text.matchAll(/(?<![\d.,])(\d{1,3}(?:[.,\u00a0\u202f ]\d{3})+|\d{1,7})[.,](\d{2})(?![\d%]|[.,]\d)/g)) out.add(Number(m[1]!.replace(/\D/g, "")) * 100 + Number(m[2]));
  for (const m of text.matchAll(/[$€£]\s?(\d{1,6})\.(\d)(?![\d.])/g)) out.add(Number(m[1]) * 100 + Number(m[2]) * 10);
  return out;
}
/** What the document says is to be paid, when it is plain; several invoices in a file add up. */
function totalIn(text: string): number | null {
  const said = (what: string) => [...new Set([...text.matchAll(new RegExp(`(?:${what})[^\\d\\n]{0,14}([\\d.,\\u00a0\\u202f ]*\\d[.,]\\d{1,2})(?!\\d)`, "gi"))]
    .map((m) => [...amountsIn((/[$€£]\s?$/.exec(m[0].slice(0, -m[1]!.length))?.[0] ?? "") + m[1]!.trim())][0]).filter((n): n is number => !!n))];
  const each = said("facture total|total à payer");
  if (each.length) return each.reduce((s, n) => s + n, 0);
  return said("total due|amount due|to be paid|total \\(ttc\\)")[0] ?? (Math.max(0, ...said("\\btotal\\b")) || null);
}
/** The day, and the one it is when the month was written first. */
function daysOf(date: string | null): string[] {
  if (!date) return [];
  const [y, m, d] = date.split("-");
  return m !== d && Number(d) <= 12 ? [date, `${y}-${d}-${m}`] : [date];
}
const numberOf = (text: string): string =>
  (/(?:invoice (?:number|no\.?)|numéro de (?:la )?facture|factuurnr\.[^:\d]*|référence de facture|facture n[°o])\s*:?\s*([A-Z0-9][A-Z0-9/.\-‑]{3,}(?: \d{3,5}\b)?)/i.exec(text)?.[1] ?? "").replace(/[‑ ]/g, "-").toUpperCase();

function know(paper: Paper): Known {
  // Some PDFs write their hyphens as a character of nothing.
  const p = { ...paper, text: paper.text.replace(/\u0000/g, "-") }, u = p.ubl, body = u ? `${u.number} ${u.reference} ${u.supplier} ${u.about}` : p.text, said = `${p.title} ${p.parties.join(" ")} ${u ? u.supplier : p.text.slice(0, 1_500)}`;
  return {
    p, flat: flat(body), digits: digits(body), joined: flat(body).replace(/[^A-Z0-9]/g, ""), who: new Set(words(said)),
    ibans: u ? u.iban : flat(p.text).replace(/\s/g, ""), amounts: u ? new Set([u.total, u.payable].filter((n) => n > 0)) : amountsIn(p.text),
    total: u ? u.total : totalIn(p.text), currency: u ? u.currency : ABROAD[/[$€£]/.exec(p.text)?.[0] ?? "€"]!,
    date: u ? u.date : p.date, dates: u ? [u.date] : daysOf(p.date), credit: u ? u.credit : p.kind === "credit_note", number: u ? u.number.toUpperCase() : numberOf(p.text),
  };
}

/** What a movement's note gives to look for: a structured reference, an invoice or order number, the start of a payment's. */
export function references(m: Movement): string[] {
  const out = new Set<string>(), structured = /\+{3}([\d/ ]+)\+{3}/.exec(m.note);
  if (structured) out.add(digits(structured[1]!));
  for (const w of flat(m.note).split(/[^A-Z0-9-]+/)) if (w.length >= 6 && (w.match(/\d/g)?.length ?? 0) >= 2 && !/^[A-Z]{3,9}20\d\d$/.test(w) && !(m.iban && w.includes(m.iban))) out.add(w);
  return [...out];
}

const TAX = /\b(FOD|SPF|TVA-BTW|CNH-SS|BV-PRP)\b/;
const near = (gap: number, m: Movement) => gap >= -7 && gap <= (m.source === "account" ? 60 : 21);

export interface Settling { /** Totals of the card statements at hand, in cents. */ cards: { total: number; to: string }[]; /** The members' and the company's own names. */ own: string[] }

export function reconcile(movements: Movement[], papers: Paper[], around: Settling): Map<string, Answer> {
  const out = new Map<string, Answer>(), known = papers.map(know), used = new Map<string, string>();
  const own = new Set(around.own.flatMap(words));
  // A word most documents bear is the customer's, not the supplier's.
  const often = new Map<string, number>();
  for (const k of known) for (const w of k.who) often.set(w, (often.get(w) ?? 0) + 1);
  const telling = (s: string) => words(s).filter((w) => !own.has(w) && (often.get(w) ?? 0) <= Math.max(25, known.length * 0.25));
  const who = new Map(movements.map((m) => [m.id, telling(`${m.party} ${m.behind}`)]));
  const refs = new Map(movements.map((m) => [m.id, references(m)]));
  const paid = (m: Movement) => Math.abs(m.amount) - m.fee;
  const holds = (k: Known, m: Movement) => k.amounts.has(paid(m)) && k.currency === "EUR" || k.amounts.has(Math.abs(m.amount)) && k.currency === "EUR" || (!!m.foreign && k.currency === m.foreign.currency && k.amounts.has(m.foreign.amount));
  const party = (k: Known, m: Movement) => (m.iban.length > 12 && k.ibans.includes(m.iban)) || who.get(m.id)!.some((w) => k.who.has(w));
  const refers = (k: Known, ref: string) => /^\d+$/.test(ref) ? ref.length >= 6 && k.digits.includes(ref) : k.joined.includes(ref.replace(/-/g, "")) || k.flat.includes(ref);
  const answer = (m: Movement, state: Answer["state"], why: Why, ks: Known[], gap = 0) => {
    out.set(m.id, { state, why, papers: ks.map((k) => k.p.id), gap });
    if (state === "none") return;
    // The same invoice kept twice — a PDF and its electronic form, a receipt — goes with it.
    for (const k of ks) for (const t of known) if (t === k || (k.number && t.number === k.number && t.credit === k.credit)) used.set(t.p.id, m.id);
  };
  const payroll = new Set(papers.filter((p) => p.kind === "payroll_statement").flatMap((p) => words(p.parties.join(" "))));
  const paidTo = new Set(movements.filter((m) => m.amount < 0).flatMap((m) => who.get(m.id)!));
  const free = (k: Known) => !used.has(k.p.id);
  const open = () => movements.filter((m) => !out.has(m.id));

  // What no invoice is expected for.
  for (const m of movements) {
    const name = flat(m.party);
    if (/CARTE DE CREDIT/.test(flat(m.type))) {
      const s = around.cards.some((c) => c.total === m.amount && Math.abs(days(c.to, m.date)) <= 25);
      out.set(m.id, { state: s ? "none" : "missing", why: s ? "card" : "no_statement", papers: [], gap: 0 });
    } else if (/REMBOURSEMENT CREDIT/.test(flat(m.type))) out.set(m.id, { state: "none", why: "loan", papers: [], gap: 0 });
    else if (words(m.party).some((w) => own.has(w))) out.set(m.id, { state: "none", why: "own", papers: [], gap: 0 });
    else if (m.amount > 0 && (m.source !== "account" || who.get(m.id)!.some((w) => paidTo.has(w)))) out.set(m.id, { state: "none", why: "refund", papers: [], gap: 0 });
  }

  // By reference, the most telling first, with the amount.
  const byRef = (m: Movement) => {
    const sets = refs.get(m.id)!.map((r) => known.filter((k) => !k.credit && refers(k, r) && (!k.date || (days(k.date, m.date) >= -10 && days(k.date, m.date) <= 200)))).filter((s) => s.length && s.length <= 8);
    return sets.sort((a, b) => a.length - b.length);
  };
  const oldest = (a: Known, b: Known) => (a.date ?? "9").localeCompare(b.date ?? "9") || Number(!!b.p.ubl) - Number(!!a.p.ubl);
  for (const m of open()) for (const s of byRef(m)) {
    const k = s.filter((k) => free(k) && holds(k, m) && (k.total === null || k.total === paid(m) || k.total === m.foreign?.amount || k.total === Math.abs(m.amount))).sort(oldest)[0];
    if (k) { answer(m, "matched", "reference", [k]); break; }
  }
  for (const m of open()) for (const s of byRef(m)) {
    const f = distinct(s.filter((k) => free(k) && k.total !== null)), sum = f.reduce((n, k) => n + k.total!, 0);
    if (f.length && sum === paid(m)) { answer(m, "matched", "sum", f); break; }
    // An invoice paid less what was credited on this supplier's account.
    if (f.length === 1) {
      const c = known.filter((k) => k.credit && free(k) && k.total !== null && (k.p.ubl?.supplier ?? "") !== "" && k.p.ubl?.supplier === f[0]!.p.ubl?.supplier && k.date !== null && k.date <= m.date);
      const pay = (k: Known) => k.p.ubl?.payable ?? k.total!;
      if (c.length && f[0]!.total! - c.reduce((n, k) => n + pay(k), 0) === paid(m)) { answer(m, "matched", "credited", [f[0]!, ...c]); break; }
    }
  }

  // By party and amount, the nearest dates first.
  const far = (k: Known, m: Movement) => Math.min(Infinity, ...k.dates.map((d) => days(d, m.date)).filter((n) => near(n, m)).map(Math.abs));
  const pairs = (ok: (k: Known, m: Movement) => boolean) => open().flatMap((m) => known.filter((k) => free(k) && !k.credit && ok(k, m) && far(k, m) < Infinity).map((k) => ({ m, k, far: far(k, m), low: Number(k.total !== null && k.total !== paid(m) && k.total !== m.foreign?.amount) })))
    .sort((a, b) => a.low - b.low || a.far - b.far || a.m.date.localeCompare(b.m.date) || a.m.id.localeCompare(b.m.id) || a.k.p.id.localeCompare(b.k.p.id));
  for (const { m, k } of pairs((k, m) => party(k, m) && holds(k, m))) if (!out.has(m.id) && free(k)) answer(m, "matched", "party", [k]);
  // One invoice paid in two goes on the same day, to the same party.
  for (const m of open()) {
    if (out.has(m.id)) continue;
    const o = open().find((x) => x !== m && x.date === m.date && x.party === m.party && x.amount < 0 && m.amount < 0 && known.some((k) => free(k) && k.total === paid(x) + paid(m) && party(k, m)));
    const k = o && known.find((k) => free(k) && k.total === paid(o) + paid(m) && party(k, m) && far(k, m) < Infinity);
    if (o && k) { answer(m, "matched", "sum", [k]); answer(o, "matched", "sum", [k]); }
  }

  // Not sure enough: for someone to say.
  for (const m of open()) for (const s of byRef(m)) {
    const f = distinct(s.filter((k) => free(k) && k.total !== null && k.currency === "EUR" && k.p.kind === "invoice")), gap = paid(m) - f.reduce((n, k) => n + k.total!, 0);
    if (f.length && f.length <= 4 && Math.abs(gap) <= paid(m) / 2) { answer(m, "proposed", "gap", f, gap); break; }
  }
  // A cent apart, one way or the other: a rounding by one of the two.
  for (const { m, k } of pairs((k, m) => party(k, m) && k.currency === "EUR" && [1, 2].some((c) => k.amounts.has(paid(m) + c) || k.amounts.has(paid(m) - c)))) if (!out.has(m.id) && free(k)) answer(m, "matched", "party", [k]);
  // All that is still owed to someone, paid in one go.
  for (const m of open()) {
    const owed = distinct(known.filter((k) => free(k) && !k.credit && k.total !== null && k.currency === "EUR" && k.date !== null && k.date <= m.date && days(k.date, m.date) <= 400 && k.p.kind === "invoice" && party(k, m)));
    const short = movements.reduce((n, x) => n + (out.get(x.id)?.why === "gap" && out.get(x.id)!.gap < 0 && x.iban === m.iban && x.date <= m.date ? -out.get(x.id)!.gap : 0), 0);
    const sum = owed.reduce((n, k) => n + k.total!, 0) + short;
    if (m.iban && owed.length > 1 && owed.length <= 12 && Math.abs(sum - paid(m)) <= Math.max(100, sum / 200)) answer(m, "proposed", "gap", owed, paid(m) - sum);
  }
  // The amount alone, when nothing else has it: an uncommon one, days apart at most.
  const same = new Map<number, number>();
  for (const m of movements) same.set(m.amount, (same.get(m.amount) ?? 0) + 1);
  for (const { m, k } of pairs((k, m) => k.total !== null && holds(k, m) && (k.total === paid(m) || k.total === m.foreign?.amount) && far(k, m) <= 14)) {
    if (!out.has(m.id) && free(k) && same.get(m.amount)! === 1 && known.filter((x) => free(x) && x.number !== k.number && x.total === k.total).length === 0) answer(m, "proposed", "amount_only", [k]);
  }
  const person = (m: Movement) => flat(m.party).split(/[^A-Z]+/).filter((w) => w.length >= 3);
  for (const m of open()) {
    if (m.iban && m.amount < 0 && person(m).length >= 2 && person(m).every((w) => payroll.has(w))) { out.set(m.id, { state: "none", why: "wages", papers: [], gap: 0 }); continue; }
    const again = byRef(m).flat().find((k) => used.has(k.p.id) && holds(k, m));
    out.set(m.id, again ? { state: "missing", why: "reference_used", papers: [], gap: 0 } : TAX.test(flat(m.party)) ? { state: "none", why: "tax", papers: [], gap: 0 } : { state: "missing", why: "", papers: [], gap: 0 });
  }
  return out;
}

/** One of each invoice, when it is kept in several forms. */
function distinct(ks: Known[]): Known[] {
  const seen = new Set<string>();
  return ks.filter((k) => { const n = k.number || k.p.id; if (seen.has(n)) return false; seen.add(n); return true; });
}

/** The invoices no movement answers for, once each. */
export function unpaid(papers: Paper[], answers: Map<string, Answer>, from: string, to: string): { paper: Paper; total: number; currency: string; due: string | null }[] {
  const known = papers.map(know), taken = new Set([...answers.values()].flatMap((a) => a.papers));
  const numbers = new Set(known.filter((k) => taken.has(k.p.id) && k.number).map((k) => k.number));
  return distinct(known.filter((k) => !taken.has(k.p.id) && !numbers.has(k.number) && !k.credit && k.p.kind === "invoice" && k.total && k.number && k.date && k.date >= from && k.date <= to))
    .map((k) => ({ paper: k.p, total: k.total!, currency: k.currency, due: k.p.ubl?.due ?? null })).sort((a, b) => (b.paper.date ?? "").localeCompare(a.paper.date ?? ""));
}
