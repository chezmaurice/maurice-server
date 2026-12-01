/**
 * An entry's shares end with the entry, however it went (INV-ISO-01).
 *
 * A share is kept by name (owner, collection, locale, slug). An entry removed
 * outside the server — a git push, Obsidian, a file deleted — left its shares
 * behind, and a new entry filed later under the same name was born shared with
 * the old one's audience. What must hold: once the entry is gone it is shared
 * with nobody, and an entry that takes its name starts with nobody.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const GARDENS = fs.mkdtempSync(path.join(os.tmpdir(), "maurice-entry-shares-"));
process.env.MAURICE_GARDENS_DIR = GARDENS;

const db = (await import("../src/db")).default;
const { shareEntry, isSharedWith } = await import("../data-api/services/entryShares");

const OWNER = "esl-owner";
const READER = "esl-reader";
const REF = { owner_id: OWNER, collection: "movies", locale: "en", slug: "zqfilm" };
const FILE = path.join(GARDENS, OWNER, "movies", "en", "zqfilm-fiche.md");

function write(text: string) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, `---\ntitle: A film\nresource_collection: movies\nresource_id: zqfilm\nlocale: en\n---\n\n${text}\n`);
}

beforeAll(() => {
  for (const id of [OWNER, READER]) {
    db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, id]);
  }
});

afterAll(() => {
  db.run(`DELETE FROM entry_shares WHERE owner_id = ?`, [OWNER]);
  db.run(`DELETE FROM users WHERE id IN (?, ?)`, [OWNER, READER]);
  fs.rmSync(GARDENS, { recursive: true, force: true });
});

test("INV-ISO-01: an entry deleted outside the server is shared with nobody, and one filed later under its name starts with nobody", () => {
  write("what the owner first wrote");
  shareEntry(REF, READER);
  expect(isSharedWith(READER, REF)).toBe(true);

  fs.rmSync(FILE);
  expect(isSharedWith(READER, REF)).toBe(false);

  write("ZQNEW what the owner wrote later, for themselves");
  expect(isSharedWith(READER, REF)).toBe(false);
  const rows = db.query(`SELECT COUNT(*) AS n FROM entry_shares WHERE owner_id = ? AND slug = ?`).get(OWNER, "zqfilm") as { n: number };
  expect(rows.n).toBe(0);
});

test("INV-ISO-01: a garden that cannot be read forgets nothing", () => {
  write("again");
  shareEntry(REF, READER);
  const moved = path.join(GARDENS, `${OWNER}-away`);
  fs.renameSync(path.join(GARDENS, OWNER), moved);
  try {
    expect(isSharedWith(READER, REF)).toBe(false);
  } finally {
    fs.renameSync(moved, path.join(GARDENS, OWNER));
  }
  expect(isSharedWith(READER, REF)).toBe(true);
});
