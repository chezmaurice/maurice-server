/**
 * The movements told by the statements a member keeps: a bank's export, a
 * credit card's monthly statement, PayPal's activity.
 *
 * Read by the program, never by a model: a figure here is the statement's
 * own. A card statement whose lines do not add up to its total is told
 * (`adds_up`), not mended. Known so far: BNP Paribas Fortis (account CSV and
 * card PDF) and PayPal's CSV, in English.
 */
export interface Movement {
  /** Stable from one reading to the next: a line told by two exports is one. */
  id: string;
  source: "account" | "card" | "paypal";
  /** YYYY-MM-DD. */
  date: string;
  /** In cents, negative when paid. */
  amount: number;
  /** What was charged abroad, in cents of its currency, always positive. */
  foreign: { amount: number; currency: string } | null;
  /** The bank's own charge, counted in the amount. */
  fee: number;
  party: string; iban: string; note: string;
  /** Who is behind it, when the line does not name them: the bank, for what it charges. */
  behind: string;
  /** The bank's word for it ("Domiciliation"…). */
  type: string;
  pending: boolean;
}
export interface Statement {
  kind: Movement["source"];
  from: string; to: string;
  lines: Movement[];
  /** A card's: what the bank takes from the account, whose it is, and whether its lines make it. */
  total: number | null; holder: string; adds_up: boolean;
}

/** "-1.880,36", "1 234,50" or "1,234.50", in cents. */
export function cents(s: string): number | null {
  const t = s.replace(/[\s\u00a0\u202f'’]/g, "").replace("−", "-"), m = /^([-+]?)([\d.,]*\d)$/.exec(t);
  if (!m) return null;
  const d = /^(.*)[.,](\d{1,2})$/.exec(m[2]!), whole = (d ? d[1]! : m[2]!).replace(/[.,]/g, "");
  if (!/^\d{0,12}$/.test(whole)) return null;
  const n = Number(whole || 0) * 100 + Number((d?.[2] ?? "0").padEnd(2, "0"));
  return m[1] === "-" ? -n : n;
}
const isoDay = (s: string): string | null => {
  const m = /^(\d\d)\/(\d\d)\/(\d{4})$/.exec(s.trim());
  return m && Number(m[2]) <= 12 && Number(m[1]) <= 31 ? `${m[3]}-${m[2]}-${m[1]}` : null;
};

export function csv(text: string, sep: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  const s = text.replace(/^\ufeff/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quoted) { if (c !== '"') cell += c; else if (s[i + 1] === '"') { cell += c; i++; } else quoted = false; }
    else if (c === '"' && !cell) quoted = true;
    else if (c === sep) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && s[i + 1] === "\n") i++; row.push(cell); cell = ""; if (row.length > 1 || row[0]) rows.push(row); row = []; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
const records = (rows: string[][]) => rows.slice(1).map((r) => Object.fromEntries(rows[0]!.map((h, i) => [h.trim(), (r[i] ?? "").trim()])) as Record<string, string>);

const statement = (kind: Statement["kind"], lines: Movement[], more: Partial<Statement> = {}): Statement | null => {
  if (!lines.length) return null;
  const days = lines.map((l) => l.date).sort();
  return { kind, lines, from: days[0]!, to: days.at(-1)!, total: null, holder: "", adds_up: true, ...more };
};

function account(text: string): Statement | null {
  const lines = records(csv(text, ";")).flatMap((r): Movement[] => {
    const date = isoDay(r["Date d'exécution"] ?? ""), amount = cents(r["Montant"] ?? "");
    if (!date || amount === null || /refus/i.test(r["Statut"] ?? "")) return [];
    const details = r["Détails"] ?? "", seq = r["Nº de séquence"] ?? "";
    const abroad = /\b([A-Z]{3}) ([\d.]*\d,\d\d) COURS/.exec(details);
    const fee = [...details.matchAll(/FRAIS DE (?:TRAITEMENT|CHANGE) ?: ?([\d.,]+\d) EUR/g)].reduce((s, m) => s + (cents(m[1]!) ?? 0), 0);
    // A payment by card with no name keeps it in the details only.
    const party = r["Nom de la contrepartie"] || /CARTE DE D[EÉ]BIT NUMERO [\dX ]+ (.+?) (?:ETATS-UNIS|\d\d\/\d\d\/\d{4})/.exec(details)?.[1] || r["Type de transaction"] || "";
    const kept = /^\d{4}-\d+$/.test(seq) ? seq : [date, amount, r["Contrepartie"], r["Communication"], details].join("|");
    return [{
      id: `a:${r["Numéro de compte"]}:${kept}`, source: "account", date, amount, fee, party, iban: r["Contrepartie"] ?? "", note: r["Communication"] ?? "",
      foreign: abroad && abroad[1] !== "EUR" ? { amount: cents(abroad[2]!)!, currency: abroad[1]! } : null,
      behind: !r["Nom de la contrepartie"] && /^(frais|gestion)/i.test(r["Type de transaction"] ?? "") ? "BNP Paribas Fortis" : "",
      type: r["Type de transaction"] ?? "", pending: !/^\d{4}-\d+$/.test(seq),
    }];
  });
  return statement("account", lines);
}

function paypal(text: string): Statement | null {
  const lines = records(csv(text, ",")).flatMap((r): Movement[] => {
    const date = isoDay(r["Date"] ?? ""), amount = cents(r["Total"] ?? "");
    // What was authorised, and the money fetched from the bank, are no purchase.
    if (!date || amount === null || !r["Name"] || r["Status"] !== "Completed" || /authorization|bank deposit/i.test(r["Type"] ?? "")) return [];
    return [{
      id: `p:${r["Transaction ID"]}`, source: "paypal", date, amount, fee: 0, party: r["Name"], iban: "", note: r["Item Title"] ?? "",
      foreign: null, behind: "", type: r["Type"] ?? "", pending: false,
    }];
  });
  return statement("paypal", lines);
}

const MONEY = String.raw`([-+][\d.]*\d,\d\d)`;
function card(text: string): Statement | null {
  const span = /Du (\d\d\/\d\d\/\d{4}) au (\d\d\/\d\d\/\d{4})/.exec(text), total = new RegExp(`TOTAL\\s*${MONEY}`).exec(text);
  const from = isoDay(span?.[1] ?? ""), to = isoDay(span?.[2] ?? "");
  if (!from || !to || !total) return null;
  const lines: Movement[] = [];
  let now: Movement | null = null;
  const of = /Référence client\s*(\d+)/.exec(text)?.[1] ?? "", holder = /Sous-total ([^\d\n+-]+?)\s*[-+]/.exec(text)?.[1]?.trim() ?? "";
  for (const raw of text.slice(Math.max(0, text.indexOf("Vue détaillée"))).split("\n")) {
    let l = raw.trim();
    if (l.startsWith("Sous-total")) { now = null; continue; }
    const m = /^(\d\d)\/(\d\d) \d\d\/\d\d (.+)$/.exec(l);
    if (m) {
      const y = Number(to.slice(0, 4)) - (m[2]! > to.slice(5, 7) ? 1 : 0);
      l = m[3]!;
      now = { id: "", source: "card", date: `${y}-${m[2]}-${m[1]}`, amount: NaN, foreign: null, fee: 0, party: l.replace(new RegExp(`\\s*${MONEY} (€|[A-Z]{3})$`), ""), iban: "", note: "", behind: "", type: "", pending: false };
      lines.push(now);
    }
    if (!now || l.startsWith("1 EUR")) continue;
    const euros = new RegExp(`${MONEY} €$`).exec(l), other = new RegExp(`${MONEY} ([A-Z]{3})$`).exec(l);
    if (euros) now.amount = cents(euros[1]!)!;
    if (other && other[2] !== "EUR") now.foreign = { amount: Math.abs(cents(other[1]!)!), currency: other[2]! };
  }
  const seen = new Map<string, number>();
  for (const l of lines) {
    const k = `c:${of}:${l.date}:${l.party}:${l.amount}`, n = seen.get(k) ?? 0;
    seen.set(k, n + 1);
    l.id = n ? `${k}:${n}` : k;
  }
  const good = lines.filter((l) => Number.isFinite(l.amount)), sum = good.reduce((s, l) => s + l.amount, 0);
  return statement("card", good, { from, to, total: cents(total[1]!), holder, adds_up: good.length === lines.length && sum === cents(total[1]!) });
}

/** What a file's text tells of movements; null when it is no statement known here. */
export function parseStatement(text: string): Statement | null {
  const head = text.slice(0, 600);
  if (/Date d'exécution;/.test(head) && /;Montant;/.test(head)) return account(text);
  if (/"Date","Time","TimeZone","Name"/.test(head)) return paypal(text);
  if (/Période de transactions/.test(text) && /Vue détaillée/.test(text)) return card(text);
  return null;
}
