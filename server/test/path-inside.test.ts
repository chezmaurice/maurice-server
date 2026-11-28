/**
 * INV-ISO-05 — a path stays in the member's folder when the links on it are
 * followed, not only when its text says so (lib/pathInside.ts).
 *
 * A member's folder is given what a push of their notes could put there: a
 * link to a file outside it, a link to a directory outside it, a link to
 * nowhere. The checks the server makes before it reads, writes or deletes
 * what a client named refuse each of them, and still accept an ordinary file,
 * an ordinary file not written yet, and a link that stays inside.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { realLocation, staysInside } from "../lib/pathInside";
import { startHousehold, type Household } from "./_household";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "maurice-pathinside-")));
const GARDEN = path.join(TMP, "gardens", "anna");
const OUTSIDE = path.join(TMP, "elsewhere");
const SECRET = "ZQOUTSIDE another member's note";

beforeAll(() => {
  fs.mkdirSync(path.join(GARDEN, "notes", "fr"), { recursive: true });
  fs.mkdirSync(path.join(OUTSIDE, "notes", "fr"), { recursive: true });
  fs.writeFileSync(path.join(GARDEN, "notes", "fr", "mine.md"), "---\ntitle: Mine\n---\nmine\n");
  fs.writeFileSync(path.join(OUTSIDE, "notes", "fr", "theirs.md"), `---\ntitle: Theirs\n---\n${SECRET}\n`);
  fs.symlinkSync(path.join(OUTSIDE, "notes", "fr", "theirs.md"), path.join(GARDEN, "notes", "fr", "linked.md"));
  fs.symlinkSync(path.join(OUTSIDE, "notes"), path.join(GARDEN, "borrowed"));
  fs.symlinkSync(path.join(OUTSIDE, "not-there.md"), path.join(GARDEN, "notes", "fr", "dangling.md"));
  fs.symlinkSync(path.join(GARDEN, "notes", "fr", "mine.md"), path.join(GARDEN, "notes", "fr", "alias.md"));
});
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

describe("following the links", () => {
  test("an ordinary file, one not written yet and a link that stays inside are inside", () => {
    expect(staysInside(GARDEN, path.join(GARDEN, "notes/fr/mine.md"))).toBe(true);
    expect(staysInside(GARDEN, path.join(GARDEN, "notes/fr/new-note.md"))).toBe(true);
    expect(staysInside(GARDEN, path.join(GARDEN, "books/fr/new-folder/new.md"))).toBe(true);
    expect(staysInside(GARDEN, path.join(GARDEN, "notes/fr/alias.md"))).toBe(true);
  });

  test("a link to a file outside, through a directory outside, or to nowhere is not", () => {
    expect(staysInside(GARDEN, path.join(GARDEN, "notes/fr/linked.md"))).toBe(false);
    expect(staysInside(GARDEN, path.join(GARDEN, "borrowed/fr/theirs.md"))).toBe(false);
    // Not there yet, behind a link that leaves: writing it would write outside.
    expect(staysInside(GARDEN, path.join(GARDEN, "borrowed/fr/new.md"))).toBe(false);
    expect(staysInside(GARDEN, path.join(GARDEN, "notes/fr/dangling.md"))).toBe(false);
    expect(realLocation(path.join(GARDEN, "borrowed/fr/new.md"))).toBe(path.join(OUTSIDE, "notes/fr/new.md"));
  });

  test("the folder itself, its parent and a neighbour whose name begins the same are not inside it", () => {
    expect(staysInside(GARDEN, GARDEN)).toBe(false);
    expect(staysInside(GARDEN, path.dirname(GARDEN))).toBe(false);
    fs.mkdirSync(GARDEN + "-bis", { recursive: true });
    expect(staysInside(GARDEN, path.join(GARDEN + "-bis", "x.md"))).toBe(false);
    expect(staysInside(GARDEN, path.join(GARDEN, "notes/../../anna-bis/x.md"))).toBe(false);
  });
});

describe("the server's own checks", () => {
  test("the garden tools refuse a page or a path that leads out by a link", async () => {
    const { resolveContentFile, confineToGarden } = await import("../src/services/gardenTools");
    const garden = { root: GARDEN, username: "anna" } as any;
    expect(confineToGarden(garden, path.join(GARDEN, "notes/fr/mine.md"))).toBe(path.join(GARDEN, "notes/fr/mine.md"));
    expect(confineToGarden(garden, path.join(GARDEN, "notes/fr/linked.md"))).toBeNull();
    expect(confineToGarden(garden, path.join(GARDEN, "borrowed/fr/theirs.md"))).toBeNull();
    expect(confineToGarden(garden, path.join(GARDEN, "notes/fr/dangling.md"))).toBeNull();
    // The control, then the same address through a link.
    expect(resolveContentFile(garden, "/g/anna/fr/notes/mine")?.filePath).toBe(path.join(GARDEN, "notes/fr/mine.md"));
    expect(resolveContentFile(garden, "/g/anna/fr/notes/linked")).toBeNull();
  });
});

describe("on a running household", () => {
  let house: Household;
  beforeAll(async () => { house = await startHousehold(); }, 60_000);
  afterAll(async () => { await house?.stop(); });

  test("a picture address that is a link out of the member's pictures answers nothing", async () => {
    const ada = await house.join("ada");
    const pictures = path.join(house.dir, "gardens", "ada", "images", "resources", "books");
    fs.mkdirSync(pictures, { recursive: true });
    fs.writeFileSync(path.join(pictures, "real.jpg"), "ZQREALPICTURE");
    const elsewhere = path.join(house.dir, "data", "zq-secret.jpg");
    fs.writeFileSync(elsewhere, "ZQSECRETFILE");
    fs.symlinkSync(elsewhere, path.join(pictures, "linked.jpg"));
    fs.symlinkSync(path.join(house.dir, "data"), path.join(pictures, "folder"));

    const real = await house.call(ada.token, "GET", "/api/garden-images/ada/books/real.jpg");
    expect(real.status).toBe(200);
    expect(await real.text()).toBe("ZQREALPICTURE");
    // The same pictures by the address a member's own pages use, which asks for the session.
    const own = await house.call(ada.token, "GET", "/images/ada/resources/books/real.jpg");
    expect(own.status).toBe(200);
    expect(await own.text()).toBe("ZQREALPICTURE");
    for (const url of [
      "/api/garden-images/ada/books/linked.jpg", "/api/garden-images/ada/books/folder/zq-secret.jpg",
      "/images/ada/resources/books/linked.jpg", "/images/ada/resources/books/folder/zq-secret.jpg",
    ]) {
      const res = await house.call(ada.token, "GET", url);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("ZQSECRETFILE");
    }
  }, 60_000);
});
