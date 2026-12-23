/**
 * INV-ISO-09: a member reads the private view of the site only for
 * themselves. What another member may fetch from a garden — beside a note
 * shared with them — is decided on the path, against a closed list: the
 * engine's files and the owner's face; pictures have a route of their own,
 * /images/<member>/…, with its own rule. What a request says of
 * itself (`Sec-Fetch-Dest`, `Accept`) opens nothing.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { isEngineAsset, isSharedReaderAsset } from "../src/services/enginePaths";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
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
    for (const p of ["/_astro/a.css", "/avatars/ada-sq.png", "/favicon.ico", "/AVATARS/a.png"]) {
      expect({ p, ok: isSharedReaderAsset(p) }).toEqual({ p, ok: true });
    }
    for (const p of [
      "/", "/search-index.json", "/fiches/x", "/fr/notes/x", "/notes", "/garden-activity.json", "/resources/books/x",
      "/images", "/images/", "/images/notes/a.jpg", "/images/ada/resources/books/a.jpg", "/IMAGES/a.png", "/%69mages/a.png", "/images/../notes/x", "/images/%2e%2e/notes/x", "/avatars/..%2fsearch-index.json",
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

  test("a note that was not shared stays closed, and so do pictures asked here; the engine's files are not refused", async () => {
    expect((await get(ben, "/g/ada/fr/notes/a-private-note", { "Sec-Fetch-Dest": "empty" })).status).toBe(403);
    for (const url of ["/g/ada/images/ada/notes/a.jpg", "/g/ada/images/ada/resources/books/a.jpg"]) {
      expect({ url, status: (await get(ben, url, { "Sec-Fetch-Dest": "image" })).status }).toEqual({ url, status: 403 });
    }
    for (const url of ["/g/ada/avatars/ada-sq.png", "/g/ada/_astro/a.css", "/g/ada/favicon.ico"]) {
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

// With an engine behind the relay: one that records what it is asked. Requests
// go out through node:http, which sends a path as it is written — fetch would
// tidy it first.
describe("INV-ISO-09: the engine is asked for no garden's picture", () => {
  const asked: string[] = [];
  let engine: ReturnType<typeof Bun.serve>;
  let house: Household;
  let ada: Member, ben: Member;
  beforeAll(async () => {
    engine = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => { asked.push(new URL(req.url).pathname); return new Response("engine"); } });
    house = await startHousehold({ MAURICE_PORT_WEB: String(engine.port) }, (dir) => {
      fs.writeFileSync(path.join(dir, "gardens", "gardens.json"), JSON.stringify({ ada: { base: "/g/ada" }, ben: { base: "/g/ben" } }));
      fs.mkdirSync(path.join(dir, "gardens", "ada", "images", "notes"), { recursive: true });
      fs.writeFileSync(path.join(dir, "gardens", "ada", "images", "notes", "a.jpg"), "picture");
    });
    ada = await house.join("ada");
    ben = await house.join("ben");
  }, 60_000);
  afterAll(async () => { await house?.stop(); engine?.stop(true); });

  const raw = (who: Member, url: string) => new Promise<number>((resolve, reject) => {
    const { hostname, port } = new URL(house.base);
    http.get({ hostname, port, path: url, agent: false, headers: { Authorization: `Bearer ${who.token}`, Accept: "image/*" } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode!));
    }).on("error", reject);
  });

  test("not through one's own garden, not without a garden, not in another spelling", async () => {
    for (const rest of ["ada/resources/books/x.jpg", "ada/notes/a.jpg", "ben/notes/x.jpg"]) {
      for (const url of [
        `/g/ben/images/${rest}`, `/g/ben/%69mages/${rest}`, `/g/ben//images/${rest}`, `/g/ben/IMAGES/${rest}`,
        `/g/ben/x/..%2fimages/${rest}`, `/%69mages/${rest}`, `//images/${rest}`, `/IMAGES/${rest}`, `/x/..%2fimages/${rest}`,
      ]) {
        asked.length = 0;
        const status = await raw(ben, url);
        expect({ url, asked: [...asked], refused: status === 403 || status === 404 }).toEqual({ url, asked: [], refused: true });
      }
    }
  });

  test("the pictures route still answers their owner, and the engine its pages", async () => {
    asked.length = 0;
    expect(await raw(ada, "/images/ada/notes/a.jpg")).toBe(200);
    expect(await raw(ben, "/images/ada/notes/a.jpg")).toBe(403);
    expect(asked).toEqual([]);
    expect(await raw(ben, "/g/ben/_astro/a.css")).toBe(200);
    expect(asked).toEqual(["/_astro/a.css"]);
  });
});
