// A project's first screen (26 December 2026): the movements of the bank, the
// card and PayPal told by the statements in the project's folder, each with
// the document it answers to (documents/reconcile.ts).
//
// Read-only, and worked out anew each time from the texts already kept of the
// member's documents: nothing is written, no model is asked, nothing leaves.
// The page is complete in itself. It is given no token and may reach nothing;
// a document is opened by the app, told its id.
import { readFileSync } from "node:fs";
import db from "../db";
import { memberLocale } from "./domainBriefs";
import { openFile } from "./files";
import { bankPage, type Colours } from "./bankPage";
import { bankTexts } from "./bankTexts";
import { reconcile, unpaid, type Answer, type Paper } from "./documents/reconcile";
import { parseStatement, type Movement, type Statement } from "./documents/statements";
import { readUbl } from "./documents/ubl";

export const BANK_SCREEN = "bank";
const DAY = 86_400_000;

interface Read { id: string; name: string; kind: string; title: string; date: string | null; parties: string; text: string }
const inFolder = (folderId: string, where: string): Read[] => db.query(
  `WITH RECURSIVE b(id) AS (SELECT ?1 UNION SELECT f.id FROM folders f JOIN b ON f.parent_id = b.id WHERE f.trashed_at IS NULL AND f.missing_at IS NULL)
   SELECT f.id, f.name, r.kind, r.title, r.date, r.parties, r.text FROM files f JOIN file_readings r ON r.file_id = f.id AND r.version = f.version AND r.status = 'read'
    WHERE f.folder_id IN (SELECT id FROM b) AND f.trashed_at IS NULL AND f.missing_at IS NULL AND ${where} ORDER BY f.name, f.id`,
).all(folderId) as Read[];
const statementsIn = (folderId: string): Statement[] =>
  inFolder(folderId, "r.kind = 'bank_statement'").map((r) => parseStatement(r.text)).filter((s): s is Statement => !!s);

/** The screens a project has: this one, once its folder holds a statement known here. */
export function projectScreens(memberId: string, folderId: string | null): { id: string; title: string }[] {
  if (!folderId || !statementsIn(folderId).length) return [];
  return [{ id: BANK_SCREEN, title: bankTexts(memberLocale(memberId)).title }];
}

export interface Row { id: string; date: string; source: Movement["source"]; paypal: boolean; amount: number; party: string; note: string; pending: boolean; state: Answer["state"]; why: Answer["why"]; gap: number; papers: Shown[] }
export interface Shown { id: string; title: string; date: string | null; pdf: boolean }
export interface Bank {
  rows: Row[];
  unpaid: (Shown & { total: number; currency: string; due: string | null })[];
  sources: { kind: Statement["kind"]; from: string; to: string; count: number }[];
  /** Card statements whose lines do not make their total. */
  doubtful: { from: string; to: string }[];
}

/** PayPal's own list says who was behind a line the bank gives as PayPal. */
function throughPaypal(movements: Movement[]): Set<string> {
  const told = movements.filter((m) => m.source === "paypal"), done = new Set<string>();
  for (const m of movements) {
    if (m.source === "paypal" || !/paypal/i.test(m.party)) continue;
    const i = told.findIndex((p) => p.amount === m.amount && p.date <= m.date && Date.parse(m.date) - Date.parse(p.date) <= 6 * DAY);
    if (i >= 0) { m.party = told.splice(i, 1)[0]!.party; done.add(m.id); }
  }
  return done;
}

export function bankOf(memberId: string, folderId: string): Bank | null {
  const statements = statementsIn(folderId), every = new Map<string, Movement>();
  for (const s of statements) for (const l of s.lines) if (!every.has(l.id)) every.set(l.id, l);
  const paypal = throughPaypal([...every.values()]);
  const movements = [...every.values()].filter((m) => m.source !== "paypal").sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
  if (!movements.length) return null;
  const last = movements[0]!.date, first = movements.at(-1)!.date;
  const since = new Date(Date.parse(first) - 120 * DAY).toISOString().slice(0, 10);
  const papers = inFolder(folderId, "r.kind != 'bank_statement'").filter((r) => !r.date || r.date >= since).map((r): Paper => {
    // From the disk: the text kept of a long one is cut.
    const at = /\.xml$/i.test(r.name) ? openFile(memberId, r.id) : null;
    let ubl = null;
    try { ubl = at && readUbl(readFileSync(at.path, "utf8")); } catch {}
    return { id: r.id, name: r.name, title: r.title || r.name, kind: r.kind, date: ubl?.date ?? r.date, parties: r.parties ? r.parties.split(", ") : [], text: r.text, ubl };
  });
  const answers = reconcile(movements, papers, {
    cards: statements.filter((s) => s.kind === "card" && s.total !== null).map((s) => ({ total: s.total!, to: s.to })),
    own: [...statements.map((s) => s.holder), ...papers.map((p) => p.ubl?.customer ?? "")],
  });
  const byId = new Map(papers.map((p) => [p.id, p])), show = (p: Paper): Shown => ({ id: p.id, title: p.title, date: p.date, pdf: !!p.ubl });
  const kinds = [...new Set(statements.map((s) => s.kind))];
  return {
    rows: movements.map((m) => {
      const a = answers.get(m.id)!;
      return { id: m.id, date: m.date, source: m.source, paypal: paypal.has(m.id), amount: m.amount, party: m.party, note: m.note, pending: m.pending, state: a.state, why: a.why, gap: a.gap, papers: a.papers.map((id) => show(byId.get(id)!)) };
    }),
    unpaid: unpaid(papers, answers, first, last).map((u) => ({ ...show(u.paper), total: u.total, currency: u.currency, due: u.due })),
    sources: kinds.map((kind) => {
      const of = statements.filter((s) => s.kind === kind);
      return { kind, from: of.map((s) => s.from).sort()[0]!, to: of.map((s) => s.to).sort().at(-1)!, count: of.length };
    }),
    doubtful: statements.filter((s) => !s.adds_up).map((s) => ({ from: s.from, to: s.to })),
  };
}

export function bankScreen(memberId: string, folderId: string | null, colours: Colours): { html: string; policy: string } | null {
  const bank = folderId ? bankOf(memberId, folderId) : null;
  return bank && bankPage(bank, memberLocale(memberId), colours);
}
