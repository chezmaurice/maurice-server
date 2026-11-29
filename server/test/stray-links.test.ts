/**
 * INV-ISO-05 — a link that leads out of a member's folder is seen
 * (services/strayLinks.ts).
 *
 * The server's walks of a garden read a link as the file it names
 * (path-sweep.test.ts lists the routes that show it). Nothing a member can do
 * puts a link there: a push is refused (git-clone.test.ts, "a push is
 * refused, in words"), a member's archive carrying one is refused whole
 * (member-data.test.ts, "refuses an archive with a link in it"), and the
 * garden tools and the entry writes refuse a path that goes through one
 * (path-inside.test.ts). What is left is whatever writes on the disk without
 * the server — a household archive restored by the operator, a tool at home.
 * For that the server looks, after it starts and once a day, and says what it
 * found: tested here.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "maurice-straylinks-")));
const GARDENS = path.join(TMP, "gardens");
const ELSEWHERE = path.join(TMP, "elsewhere");
const before = process.env.MAURICE_GARDENS_DIR;

beforeAll(() => {
  for (const d of ["anna/notes/fr", "anna/images/resources/books", "anna/.git/hooks", "boris/notes/fr", "clean/notes/fr"]) fs.mkdirSync(path.join(GARDENS, d), { recursive: true });
  fs.mkdirSync(path.join(ELSEWHERE, "notes"), { recursive: true });
  fs.writeFileSync(path.join(ELSEWHERE, "notes", "theirs.md"), "theirs");
  fs.writeFileSync(path.join(GARDENS, "anna/notes/fr/mine.md"), "mine");
  fs.writeFileSync(path.join(GARDENS, "boris/notes/fr/his.md"), "his");
  // Anna: a link to a file outside, to a folder outside, to nowhere, to another member's note —
  // and two that are no concern: a link that stays in her folder, and one under .git.
  fs.symlinkSync(path.join(ELSEWHERE, "notes", "theirs.md"), path.join(GARDENS, "anna/notes/fr/linked.md"));
  fs.symlinkSync(ELSEWHERE, path.join(GARDENS, "anna/images/resources/books/folder"));
  fs.symlinkSync(path.join(ELSEWHERE, "not-there.md"), path.join(GARDENS, "anna/notes/fr/dangling.md"));
  fs.symlinkSync(path.join(GARDENS, "boris/notes/fr/his.md"), path.join(GARDENS, "anna/notes/fr/boris.md"));
  fs.symlinkSync(path.join(GARDENS, "anna/notes/fr/mine.md"), path.join(GARDENS, "anna/notes/fr/alias.md"));
  fs.symlinkSync(path.join(ELSEWHERE, "notes", "theirs.md"), path.join(GARDENS, "anna/.git/hooks/whatever"));
  // Boris: one link out, by a relative path.
  fs.symlinkSync("../../../../elsewhere/notes/theirs.md", path.join(GARDENS, "boris/notes/fr/relative.md"));
});
afterAll(() => {
  if (before === undefined) delete process.env.MAURICE_GARDENS_DIR; else process.env.MAURICE_GARDENS_DIR = before;
  fs.rmSync(TMP, { recursive: true, force: true });
});

describe("INV-ISO-05: links that lead out of a member's folder", () => {
  test("one member's folder: every link that leads out, and only those", async () => {
    const { linksLeadingOut } = await import("../src/services/strayLinks");
    const annas = linksLeadingOut(path.join(GARDENS, "anna")).sort();
    expect(annas).toEqual(["images/resources/books/folder", "notes/fr/boris.md", "notes/fr/dangling.md", "notes/fr/linked.md"]);
    expect(linksLeadingOut(path.join(GARDENS, "boris"))).toEqual(["notes/fr/relative.md"]);
    expect(linksLeadingOut(path.join(GARDENS, "clean"))).toEqual([]);
    // A folder reached through a link is not walked: what is beyond it is not this member's to list.
    expect(annas.some((p) => p.startsWith("images/resources/books/folder/"))).toBe(false);
  });

  test("the household: counted over every member, a few named, and said in the detailed health as a count", async () => {
    const { gardenLinksOut, sweepGardenLinks } = await import("../src/services/strayLinks");
    process.env.MAURICE_GARDENS_DIR = GARDENS;
    const r = sweepGardenLinks(new Date("2026-11-29T12:00:00Z"));
    expect(r.gardens).toBe(3);
    expect(r.links).toBe(5);
    expect(r.examples.length).toBe(5);
    expect(r.examples).toContain("boris/notes/fr/relative.md");
    expect(gardenLinksOut()).toEqual(r);

    const { fullHealth } = await import("../src/services/health");
    const h = fullHealth() as Record<string, unknown>;
    expect(h.garden_links_out).toBe(5);
    expect(h.garden_links_checked_at).toBe("2026-11-29T12:00:00.000Z");
    // A count and a time: no path of a member's folder leaves by the health report.
    expect(JSON.stringify(h)).not.toContain("linked.md");
    expect(JSON.stringify(h)).not.toContain("anna");
  });

  test("a household with no gardens yet is zero, not an error", async () => {
    const { sweepGardenLinks } = await import("../src/services/strayLinks");
    process.env.MAURICE_GARDENS_DIR = path.join(TMP, "not-made-yet");
    expect(sweepGardenLinks()).toMatchObject({ gardens: 0, links: 0, examples: [] });
  });
});
