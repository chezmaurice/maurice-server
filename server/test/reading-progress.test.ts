/**
 * reading_progress: the rekey migration, and the upsert it unblocks.
 *
 * The table arrived from akita with `book_id INTEGER PRIMARY KEY` — one reader,
 * one row per book — and `member_id` was later added by ALTER, which cannot
 * change a primary key. So `ON CONFLICT(member_id, book_id)` threw on every
 * write and no reading position ever reached the server. These tests pin both
 * halves: the old shape is rebuilt without losing a row, and two members can
 * then track the same book independently.
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "maurice-progress-"));
process.env.MAURICE_DATA_DIR = TMP;
const DB = path.join(TMP, "life.db");

// The pre-migration shape, written before the service ever opens the file.
beforeAll(() => {
  const db = new Database(DB);
  db.exec(`
    CREATE TABLE reading_progress (
      book_id INTEGER PRIMARY KEY,
      chapter_index INTEGER NOT NULL,
      chapter_slug TEXT NOT NULL,
      view TEXT NOT NULL DEFAULT 'summary',
      enabled INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    , member_id TEXT, scope TEXT NOT NULL DEFAULT 'personal', position REAL NOT NULL DEFAULT 0)
  `);
  db.run(
    `INSERT INTO reading_progress (book_id, chapter_index, chapter_slug, view, enabled, member_id, position, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [42, 7, "0008-Chapter-Seven", "summary", 1, "alice", 0.5, "2026-01-01 00:00:00"],
  );
  // A row from before members existed: nothing can reach it, but losing it
  // silently would be worse than carrying it across.
  db.run(
    `INSERT INTO reading_progress (book_id, chapter_index, chapter_slug, member_id) VALUES (?, ?, ?, ?)`,
    [43, 1, "0002-One", null],
  );
  db.close();
});

afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const svc = await import("../data-api/services/bookmarks");

test("the old shape is rekeyed on (member_id, book_id), keeping every row", () => {
  // Opening the service runs the migration.
  const before = svc.getReadingProgress("alice", 42);
  expect(before?.chapter_slug).toBe("0008-Chapter-Seven");
  expect(before?.position).toBe(0.5);

  const db = new Database(DB, { readonly: true });
  const keyed = (db.query("PRAGMA table_info(reading_progress)").all() as Array<{ name: string; pk: number }>)
    .filter((c) => c.pk > 0)
    .map((c) => c.name)
    .sort();
  expect(keyed).toEqual(["book_id", "member_id"]);
  expect((db.query("SELECT COUNT(*) n FROM reading_progress").get() as { n: number }).n).toBe(2);
  // The memberless row survived, normalised to '' rather than NULL.
  expect((db.query("SELECT member_id FROM reading_progress WHERE book_id = 43").get() as { member_id: string }).member_id).toBe("");
  db.close();
});

test("the upsert works, and two members track the same book apart", () => {
  svc.updateReadingProgress("alice", 42, 9, "0010-Chapter-Nine", "full", 0);
  expect(svc.getReadingProgress("alice", 42)?.chapter_slug).toBe("0010-Chapter-Nine");
  expect(svc.getReadingProgress("alice", 42)?.view).toBe("full");

  svc.updateReadingProgress("bob", 42, 1, "0002-Chapter-One", "summary", 0);
  expect(svc.getReadingProgress("bob", 42)?.chapter_slug).toBe("0002-Chapter-One");
  // Bob's write left Alice where she was — the whole point of the composite key.
  expect(svc.getReadingProgress("alice", 42)?.chapter_slug).toBe("0010-Chapter-Nine");
});

test("a book nobody has opened has no progress", () => {
  expect(svc.getReadingProgress("alice", 999)).toBeNull();
});

test("a paused book is not moved by reading on, and moves again once resumed", () => {
  svc.updateReadingProgress("carol", 7, 3, "0004-Three", "full", 0);
  svc.setReadingTracking("carol", 7, false);

  // What the reader does next — opening the index, skipping ahead — is exactly
  // what pausing is for: it must not become "I have read this far".
  svc.updateReadingProgress("carol", 7, 40, "0041-Index", "full", 0);
  expect(svc.getReadingProgress("carol", 7)?.chapter_slug).toBe("0004-Three");

  svc.setReadingTracking("carol", 7, true);
  svc.updateReadingProgress("carol", 7, 4, "0005-Four", "full", 0);
  expect(svc.getReadingProgress("carol", 7)?.chapter_slug).toBe("0005-Four");
});

test("pausing a book nobody has opened holds it from the first page", () => {
  svc.setReadingTracking("dave", 8, false);
  expect(svc.getReadingProgress("dave", 8)?.enabled).toBe(0);
  svc.updateReadingProgress("dave", 8, 12, "0013-Twelve", "full", 0);
  expect(svc.getReadingProgress("dave", 8)?.chapter_slug).toBe("");
});

test("reset forgets the book entirely", () => {
  svc.updateReadingProgress("erin", 9, 2, "0003-Two", "full", 0);
  svc.clearReadingProgress("erin", 9);
  // Null, not a chapter-zero row: "not started" and "on the first page" are
  // different answers, and only the delete can say the first.
  expect(svc.getReadingProgress("erin", 9)).toBeNull();
});

// ── The days of reading ─────────────────────────────────────────

const life = (sql: string, args: any[] = []) => {
  const db = new Database(DB);
  try { db.run(sql, args); } finally { db.close(); }
};
const today = new Date().toISOString().slice(0, 10);

test("a day of reading is one row per book, from where it began to where it stopped", () => {
  svc.updateReadingProgress("fay", 7, 3, "0004-Three", "full", 10);
  svc.updateReadingProgress("fay", 7, 5, "0006-Five", "full", 20);
  svc.updateReadingProgress("fay", 8, 1, "0002-One", "summary", 0);
  const days = svc.readingDays("fay", 7);
  expect(days.length).toBe(1);
  expect(days[0]).toMatchObject({ from_chapter: 3, to_chapter: 5, position: 20, view: "full" });
  expect(Math.abs(Date.parse(days[0]!.day) - Date.parse(today))).toBeLessThanOrEqual(86_400_000);
  expect(svc.readingDays("fay").length).toBe(2);
  expect(svc.readingDays("gus")).toEqual([]);
});

test("another day is another row, starting where the book was left", () => {
  svc.updateReadingProgress("hal", 7, 3, "0004-Three", "full", 0);
  life(`UPDATE reading_days SET day = '2026-01-05' WHERE member_id = 'hal'`);
  svc.updateReadingProgress("hal", 7, 6, "0007-Six", "full", 0);
  expect(svc.readingDays("hal", 7).map((d) => [d.from_chapter, d.to_chapter])).toEqual([[3, 3], [3, 6]]);
});

test("pausing, resuming and a paused book are not reading", () => {
  svc.setReadingTracking("ivy", 7, false);
  svc.updateReadingProgress("ivy", 7, 9, "0010-Nine", "full", 0);
  svc.setReadingTracking("ivy", 7, true);
  expect(svc.readingDays("ivy")).toEqual([]);
  svc.updateReadingProgress("ivy", 7, 2, "0003-Two", "full", 0);
  // Nothing was read before the pause: the day begins at the chapter opened.
  expect(svc.readingDays("ivy", 7)).toMatchObject([{ from_chapter: 2, to_chapter: 2 }]);
});

test("what another process writes counts, at its own date", () => {
  svc.getReadingProgress("jon", 7); // the service has opened the file once
  life(`INSERT INTO reading_progress (member_id, book_id, chapter_index, chapter_slug, view, enabled, updated_at)
        VALUES ('jon', 7, 4, '0005-Four', 'full', 1, '2026-02-03 21:00:00')`);
  expect(svc.readingDays("jon")).toMatchObject([{ day: "2026-02-03", to_chapter: 4, last_at: "2026-02-03 21:00:00" }]);
});

test("forgetting a book forgets its days, and no one else's", () => {
  svc.updateReadingProgress("kim", 7, 1, "0002-One", "full", 0);
  svc.updateReadingProgress("kim", 8, 1, "0002-One", "full", 0);
  svc.clearReadingProgress("kim", 7);
  expect(svc.readingDays("kim").map((d) => d.book_id)).toEqual([8]);
  expect(svc.readingDays("fay", 7).length).toBe(1);
});

test("a member's erasure takes the days with the rest", async () => {
  const { purgeDataDb } = await import("../src/services/memberErase");
  svc.updateReadingProgress("lou", 7, 1, "0002-One", "full", 0);
  const db = new Database(DB);
  purgeDataDb(db, "lou");
  db.close();
  expect(svc.readingDays("lou")).toEqual([]);
  expect(svc.getReadingProgress("lou", 7)).toBeNull();
  expect(svc.readingDays("kim").length).toBe(1);
});
