/**
 * INV-ISO-09: a member reads the private view of the site only for
 * themselves. What another member may fetch from a garden — beside a note
 * shared with them — is decided on the path, against a closed list: the
 * engine's files and the pictures a shared page shows. What a request says of
 * itself (`Sec-Fetch-Dest`, `Accept`) opens nothing.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { isEngineAsset, isSharedReaderAsset } from "../src/services/enginePaths";
import { startHousehold, type Household, type Member } from "./_household";

describe("INV-ISO-09: the closed lists", () => {
  test("the engine's own files, and nothing that is a garden's content", () => {
    for (const p of ["/_astro/a.css", "/_astro/chunks/x.js", "/@vite/client", "/@id/x", "/src/styles/a.css", "/favicon.ico", "/favicon-32x32.png"]) {
      expect({ p, ok: isEngineAsset(p) }).toEqual({ p, ok: true });
    }
    for (const p of ["/", "/search-index.json", "/fr/notes/x", "/notes/x", "/fiches/x", "/garden-activity.json", "/images/a.png", "/_astrofoo", "/favicon.ico/../notes/x"]) {
      expect({ p, ok: isEngineAsset(p) }).toEqual({ p, ok: false });
    }
  });

  test("what a shared page may pull from its owner's garden", () => {
    for (const p of ["/_astro/a.css", "/images/notes/a.jpg", "/avatars/ada-sq.png", "/favicon.ico", "/IMAGES/a.png"]) {
      expect({ p, ok: isSharedReaderAsset(p) }).toEqual({ p, ok: true });
    }
    for (const p of [
      "/", "/search-index.json", "/fiches/x", "/fr/notes/x", "/notes", "/garden-activity.json", "/resources/books/x",
      "/images", "/images/", "/images/../notes/x", "/images/%2e%2e/notes/x", "/avatars/..%2fsearch-index.json",
    ]) {
      expect({ p, ok: isSharedReaderAsset(p) }).toEqual({ p, ok: false });
    }
  });
});

describe("INV-ISO-09: another member's garden, through the running server", () => {
  let house: Household;
  let ada: Member, ben: Member;
  beforeAll(async () => {
    house = await startHousehold();
    ada = await house.join("ada");
    ben = await house.join("ben");
  });
  afterAll(async () => { await house?.stop(); });

  const get = (who: Member, url: string, headers: Record<string, string> = {}) =>
    fetch(`${house.base}${url}`, { headers: { Authorization: `Bearer ${who.token}`, ...headers }, redirect: "manual" });

  test("no page, listing or index of another's garden, whatever the request says of itself", async () => {
    const disguises: Record<string, string>[] = [
      { "Sec-Fetch-Dest": "empty", Accept: "*/*" },
      { "Sec-Fetch-Dest": "script" },
      { "Sec-Fetch-Dest": "image", Accept: "image/*" },
      { Accept: "application/json" },
      {},
      { "Sec-Fetch-Dest": "document", Accept: "text/html" },
    ];
    for (const url of ["/g/ada/", "/g/ada/search-index.json", "/g/ada/fiches/some-book", "/g/ada/fr/", "/g/ada/garden-activity.json", "/g/ada/resources/books/x", "/g/ada/images/../search-index.json"]) {
      for (const headers of disguises) {
        const res = await get(ben, url, headers);
        expect({ url, headers, status: res.status }).toEqual({ url, headers, status: 403 });
      }
    }
  });

  test("a note that was not shared stays closed; pictures and the engine's files are not refused", async () => {
    expect((await get(ben, "/g/ada/fr/notes/a-private-note", { "Sec-Fetch-Dest": "empty" })).status).toBe(403);
    for (const url of ["/g/ada/images/notes/a.jpg", "/g/ada/_astro/a.css", "/g/ada/favicon.ico"]) {
      // Not refused by the gate (this household runs no engine, so nothing answers behind it).
      expect({ url, refused: (await get(ben, url, { "Sec-Fetch-Dest": "image" })).status === 403 }).toEqual({ url, refused: false });
    }
  });

  test("a guest gets nothing from a member's garden", async () => {
    const guest = await house.join("gil", "guest");
    for (const url of ["/g/ada/", "/g/ada/images/notes/a.jpg", "/g/ada/_astro/a.css"]) {
      expect((await get(guest, url, { "Sec-Fetch-Dest": "empty" })).status).toBe(403);
    }
  });

  test("the owner is not held to the list in their own garden", async () => {
    for (const url of ["/g/ada/", "/g/ada/search-index.json"]) {
      expect((await get(ada, url, { "Sec-Fetch-Dest": "empty" })).status).not.toBe(403);
    }
  });
});
