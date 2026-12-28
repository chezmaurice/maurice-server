// Whose hand each row of a project's database is, told by Maurice and not by
// the actions, so that a person's notes can go when they do. In the runner
// (runner.ts), which has both the database as it was and as it became; `signed`
// alone is the server's.
//
// A row is its author's as long as it is there, moved with its table when an
// action rebuilds it included. Whoever changes its words is one of its authors
// too; a figure or a date changed, a box ticked, makes nobody one. A row put in
// while others of its table went may hold what these held (a list written again
// whole, or gathered in one text): it is theirs as well, as far as is known.
// What an action copies of a row that stays into another is not followed.
import { createHash } from "node:crypto";

type Sql = any;
export interface Traced { fresh: [table: string, key: string][]; moved: [table: string, key: string, wasTable: string, wasKey: string][]; reworded: [table: string, key: string][]; gone: [table: string, key: string][] }
/** Rows by their authors, where the project's owner is not the only one. */
export type Authors = Record<string, Record<string, string[]>>;
type Rows = Map<string, unknown[]>;

const quoted = (n: string) => `"${n.replace(/"/g, '""')}"`;
const all = (d: Sql, sql: string): any[][] => d.exec(sql)[0]?.values ?? [];
/** Its tables, those of a full-text index by the index they are of. */
const tablesOf = (d: Sql): { name: string; virtual: boolean }[] =>
  all(d, `SELECT name, type FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'virtual') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`)
    .map(([name, type]) => ({ name: String(name), virtual: type === "virtual" }));
const columnsOf = (d: Sql, table: string) => all(d, `SELECT name, pk FROM pragma_table_info(${`'${table.replace(/'/g, "''")}'`}) ORDER BY cid`).map(([name, pk]) => ({ name: String(name), pk: Number(pk) }));
/** How a row is told in its table: by its rowid, or its primary key where there is none. */
function keyOf(d: Sql, table: string): { sql: string; where: string } | null {
  try { d.prepare(`SELECT _rowid_ FROM ${quoted(table)} LIMIT 0`).free(); return { sql: "CAST(_rowid_ AS TEXT)", where: "_rowid_ = CAST(? AS INTEGER)" }; } catch {}
  const pk = columnsOf(d, table).filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => `quote(${quoted(c.name)})`);
  return pk.length ? { sql: `json_array(${pk.join(", ")})`, where: `json_array(${pk.join(", ")}) = ?` } : null;
}

function rowsOf(d: Sql, table: string, columns: string[]): Rows {
  const out: Rows = new Map(), k = keyOf(d, table);
  if (!k) return out;
  const s = d.prepare(`SELECT ${[k.sql, ...columns.map(quoted)].join(", ")} FROM ${quoted(table)}`);
  try {
    while (s.step()) {
      const [key, ...values] = s.get();
      out.set(String(key), values.map((v: unknown) => (v instanceof Uint8Array ? createHash("md5").update(v).digest("hex") : v)));
    }
  } finally { s.free(); }
  return out;
}

/** Its words: what has letters, a date apart. */
const wordsOf = (v: unknown[]) => v.filter((x): x is string => typeof x === "string" && /\p{L}/u.test(x.replace(/^\d{4}-\d\d-\d\dT?|Z$/g, "")));

/** `inserted`: what SQLite said was put in during the run, "table\0rowid". */
export function trace(was: Sql | null, now: Sql, inserted: Set<string>): Traced {
  const out: Traced = { fresh: [], moved: [], reworded: [], gone: [] };
  const names = (d: Sql | null) => new Set(d ? tablesOf(d).map((t) => t.name) : []), old = names(was), present = names(now);
  // A table in both is compared by the columns it kept.
  const columns = (t: string) => {
    const a = old.has(t) ? columnsOf(was, t).map((c) => c.name) : null, b = present.has(t) ? columnsOf(now, t).map((c) => c.name) : null;
    return a && b ? b.filter((c) => a.includes(c)) : (a ?? b)!;
  };
  const before = new Map([...old].map((t) => [t, rowsOf(was, t, columns(t))])), left: [table: string, key: string, values: unknown[]][] = [];
  for (const t of present) {
    const b = before.get(t);
    for (const [k, v] of rowsOf(now, t, columns(t))) {
      const w = b?.get(k);
      if (w && JSON.stringify(w) === JSON.stringify(v)) b!.delete(k); else left.push([t, k, v]);
    }
  }
  // Elsewhere with what it held: in its table, or in another when that one is gone.
  const places = new Map<string, [string, string][]>(), at = (t: string, v: unknown[]) => `${t}\0${JSON.stringify(v)}`;
  if (left.length) for (const [t, rows] of before) for (const [k, v] of rows) { const p = at(present.has(t) ? t : "", v); (places.get(p) ?? places.set(p, []).get(p)!).push([t, k]); }
  const rest = left.filter(([t, k, v]) => {
    const from = places.get(at(t, v))?.pop() ?? places.get(at("", v))?.pop();
    if (from) { before.get(from[0])!.delete(from[1]); out.moved.push([t, k, ...from]); }
    return !from;
  });
  // Put in again with the same words, a box ticked meanwhile: the same row, wherever it now is.
  const spoken = new Map<string, [string, string][]>(), again = new Set<string>();
  if (rest.some(([t, k]) => inserted.has(`${t}\0${k}`))) for (const [t, rows] of before) for (const [k, v] of rows) { const w = wordsOf(v), p = at(t, w); if (w.length) (spoken.get(p) ?? spoken.set(p, []).get(p)!).push([t, k]); }
  for (const [t, k, v] of rest) if (inserted.has(`${t}\0${k}`)) {
    const from = spoken.get(at(t, wordsOf(v)))?.pop();
    if (from) { before.get(from[0])!.delete(from[1]); out.moved.push([t, k, ...from]); again.add(`${t}\0${k}`); }
  }
  for (const [t, k, v] of rest) {
    if (again.has(`${t}\0${k}`)) continue;
    const w = before.get(t)?.get(k);
    // Another may have taken the number of one taken out: then it is not that one.
    if (!w || inserted.has(`${t}\0${k}`)) { out.fresh.push([t, k]); continue; }
    before.get(t)!.delete(k);
    if (wordsOf(v).some((x) => !w.includes(x))) out.reworded.push([t, k]);
  }
  for (const [t, rows] of before) for (const k of rows.keys()) out.gone.push([t, k]);
  return out;
}

/** Whose they are after a run at `member`'s word. */
export function signed(authors: Authors, t: Traced, member: string, owner: string): Authors {
  const at = (table: string, key: string): string[] => (Object.hasOwn(authors, table) && Object.hasOwn(authors[table]!, key) ? authors[table]![key]! : [owner]);
  const next = new Map(Object.entries(authors).map(([table, rows]) => [table, new Map(Object.entries(rows))]));
  const set = (table: string, key: string, who: string[] | null) => {
    const all = [...new Set(who ?? [])];
    if (all.some((w) => w !== owner)) (next.get(table) ?? next.set(table, new Map()).get(table)!).set(key, all); else next.get(table)?.delete(key);
  };
  for (const [table, key] of t.gone) set(table, key, null);
  for (const [, , table, key] of t.moved) set(table, key, null);
  for (const [table, key, wt, wk] of t.moved) set(table, key, at(wt, wk));
  // What went, by table; of a table that is no more, for any of them.
  const went = new Map<string, Set<string>>(), kept = new Set([...t.fresh, ...t.reworded].map(([table]) => table));
  for (const [table, key] of t.gone) for (const who of at(table, key)) { const k = kept.has(table) ? table : ""; (went.get(k) ?? went.set(k, new Set()).get(k)!).add(who); }
  const heirs = (table: string) => [...(went.get(table) ?? []), ...(went.get("") ?? [])];
  for (const [table, key] of t.fresh) set(table, key, [member, ...heirs(table)]);
  for (const [table, key] of t.reworded) set(table, key, [...at(table, key), member, ...heirs(table)]);
  return Object.fromEntries([...next].filter(([, rows]) => rows.size).map(([table, rows]) => [table, Object.fromEntries(rows)]));
}

/** Take rows out, and their bytes with them. Those of others that point to them
 *  stay, and no trigger of the project's keeps what they held. Not compacted:
 *  that would number the others anew. */
export function takeOutRows(d: Sql, rows: Record<string, string[]>): void {
  d.run("PRAGMA foreign_keys = OFF");
  const triggers = all(d, `SELECT name, sql FROM sqlite_master WHERE type = 'trigger'`);
  for (const [name] of triggers) d.run(`DROP TRIGGER ${quoted(String(name))}`);
  // An index first, which may read what it forgets in the table it is of.
  for (const t of tablesOf(d).sort((a, b) => Number(b.virtual) - Number(a.virtual))) {
    const keys = Object.hasOwn(rows, t.name) ? rows[t.name]! : [], k = keys.length ? keyOf(d, t.name) : null;
    if (k) for (const key of keys) d.run(`DELETE FROM ${quoted(t.name)} WHERE ${k.where}`, [key]);
    if (k && t.virtual) try { d.run(`INSERT INTO ${quoted(t.name)}(${quoted(t.name)}) VALUES ('optimize')`); } catch {}
  }
  for (const [, sql] of triggers) d.run(String(sql));
}
