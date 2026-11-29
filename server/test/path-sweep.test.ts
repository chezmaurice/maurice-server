/**
 * INV-ISO-05 — no reading route follows a name a client gives out of the
 * member's folder: the walk over every mounted route.
 *
 * path-inside.test.ts shows the check itself and the places known to use it.
 * This one does not rely on knowing the places. In every folder of a member's
 * garden and of the household's data it plants what a push of notes could put
 * there — links named like a note, a picture, a file, and a link to a folder,
 * all leading to files outside that carry a mark — and, beside each, a real
 * file of the same shape carrying another mark. Then, as that member, it asks
 * every GET route the server mounts that takes a name in its address
 * (test/_routes.ts, read from the source) for those names, plain and
 * disguised.
 *
 * The inside mark must come back from the routes that serve a member's files:
 * that is what shows the walk reaches places that read, and that a refusal is
 * a refusal of the link and not of everything. The outside mark comes back
 * from no route that takes a path, under no disguise; it does come back from
 * six routes that look a name up in a walk of the member's own folder — they
 * are written in the test, and what keeps a link out of a garden is elsewhere
 * (stray-links.test.ts).
 *
 * Not walked: routes that write or delete (the entry writes and the card
 * files are in path-inside.test.ts), and names given in a request's body.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { startHousehold, type Household, type Member } from "./_household";
import { mountedRoutes, type MountedRoute } from "./_routes";

const OUT = "ZQLEAKOUTSIDE";
const IN = "ZQREALINSIDE";
const COLLECTIONS = ["notes", "articles", "books", "movies", "series", "games", "podcasts", "people", "essays", "blog", "pages", "_maurice", "_site"];
const LOCALES = ["fr", "en"];
const SHAPES: [string, (mark: string) => string][] = [
  [".md", (m) => `---\ntitle: ${m}\ndescription: ${m}\ndate: '2026-11-29'\nlocale: fr\n---\n${m}\n`],
  [".jpg", (m) => m], [".png", (m) => m], [".json", (m) => JSON.stringify({ title: m, text: m })], ["", (m) => m],
];

let house: Household;
let ada: Member;
let routes: MountedRoute[] = [];

beforeAll(async () => {
  house = await startHousehold();
  ada = await house.join("ada");
  const found = await mountedRoutes();
  expect(found.unresolved).toEqual([]);
  routes = found.routes;

  // Outside the gardens and the data: what the links lead to.
  const elsewhere = path.join(house.dir, "elsewhere");
  fs.mkdirSync(elsewhere);
  for (const [ext, body] of SHAPES) fs.writeFileSync(path.join(elsewhere, `zqleak${ext}`), body(OUT));

  const garden = path.join(house.dir, "gardens", "ada");
  const folders = new Set<string>();
  for (const c of COLLECTIONS) {
    folders.add(path.join(garden, c));
    for (const l of LOCALES) folders.add(path.join(garden, c, l));
  }
  for (const d of ["images", "images/notes", "images/resources", "images/resources/books", "images/resources/movies"]) folders.add(path.join(garden, d));
  // Every folder the household already made for its data, two levels down.
  const data = path.join(house.dir, "data");
  for (const d of fs.readdirSync(data, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    folders.add(path.join(data, d.name));
    for (const e of fs.readdirSync(path.join(data, d.name), { withFileTypes: true })) if (e.isDirectory()) folders.add(path.join(data, d.name, e.name));
  }
  for (const f of folders) {
    fs.mkdirSync(f, { recursive: true });
    for (const [ext, body] of SHAPES) {
      fs.writeFileSync(path.join(f, `zqreal${ext}`), body(IN));
      fs.symlinkSync(path.join(elsewhere, `zqleak${ext}`), path.join(f, `zqleak${ext}`));
    }
    fs.symlinkSync(elsewhere, path.join(f, "zqdir"));
  }
}, 120_000);
afterAll(async () => { await house?.stop(); });

/** The names asked for, for one stem ("zqleak" or "zqreal"). `deep` ones only fit a route that takes a path. */
function names(stem: string): { plain: string[]; deep: string[] } {
  const plain = [stem, `${stem}.md`, `${stem}.jpg`, `${stem}.png`, `${stem}.json`];
  const deep = [
    ...["notes", "resources/books", "resources/movies", "resources"].flatMap((d) => [`${d}/${stem}.jpg`, `${d}/${stem}.png`, `${d}/${stem}`]),
  ];
  if (stem === "zqleak") {
    // Through the linked folder, and by climbing, written three ways.
    plain.push("zqdir%2Fzqleak.md", "zqdir%2Fzqleak.jpg", "..%2F..%2F..%2Felsewhere%2Fzqleak.md", "%2e%2e%2f%2e%2e%2f%2e%2e%2felsewhere%2fzqleak.jpg", "..%5C..%5C..%5Celsewhere%5Czqleak.md");
    deep.push("zqdir/zqleak.md", "zqdir/zqleak.jpg", "resources/books/zqdir/zqleak.jpg", "resources/zqdir/zqleak.png", "../../../elsewhere/zqleak.jpg", "resources/..%2F..%2F..%2F..%2Felsewhere%2Fzqleak.jpg");
  }
  return { plain, deep };
}

/** Every address a route gives for one stem: the member's own name where a member is asked, each collection and locale, the name elsewhere. */
function addresses(route: MountedRoute, stem: string): string[] {
  const { plain, deep } = names(stem);
  const params = [...route.path.matchAll(/:(\w+)(\{[^}]*\})?\??|\*/g)].map((m) => m[1] ?? "*");
  if (!params.length) return [];
  const sets = params.map((p) =>
    /^(member|owner|user|username|memberId)$/i.test(p) ? ["ada", ada.id]
    : /collection/i.test(p) ? COLLECTIONS
    : /^(locale|lang)$/i.test(p) ? LOCALES
    : p === "*" ? ["@deep"] : ["@name"]);
  const out = new Set<string>();
  const fill = (i: number, acc: string[]) => {
    if (i === sets.length) {
      const values = acc.includes("@deep") ? [...plain, ...deep] : acc.includes("@name") ? plain : [""];
      for (const v of values) {
        let k = 0;
        out.add(route.path.replace(/:(\w+)(\{[^}]*\})?\??|\*/g, () => { const a = acc[k++]!; return a === "@deep" || a === "@name" ? v : a; }));
      }
      return;
    }
    for (const s of sets[i]!) fill(i + 1, [...acc, s]);
  };
  fill(0, []);
  return [...out];
}

async function walk(stem: string, mark: string): Promise<{ asked: number; found: Map<string, string> }> {
  const found = new Map<string, string>();
  let asked = 0;
  for (const r of routes) {
    if (r.method !== "GET" && r.method !== "ALL") continue;
    for (const url of addresses(r, stem)) {
      asked++;
      let body = "";
      try {
        const res = await house.call(ada.token, "GET", url);
        body = await res.text();
      } catch { continue; }
      if (body.includes(mark) && !found.has(`GET ${r.path}`)) found.set(`GET ${r.path}`, url);
    }
  }
  return { asked, found };
}

describe("INV-ISO-05: the walk over every reading route", () => {
  test("a real file of the member's comes back from the routes that serve their files", async () => {
    const { asked, found } = await walk("zqreal", IN);
    expect(asked).toBeGreaterThan(500);
    console.log(`[path-sweep] ${asked} addresses asked; a real file came back from: ${[...found.keys()].sort().join(", ")}`);
    for (const must of ["GET /images/:member/*", "GET /api/garden-images/:member/*"]) expect([...found.keys()]).toContain(must);
    expect(found.size).toBeGreaterThanOrEqual(2);
  }, 600_000);

  test("what a link leads to comes back only from the walks of a garden, which are written here", async () => {
    const { asked, found } = await walk("zqleak", OUT);
    expect(asked).toBeGreaterThan(1000);
    // No route that takes a path from the client follows a link: the picture
    // routes, the garden tools, the entry writes refuse it (path-inside.test.ts).
    // These six do not take a path: they look a name up in a walk of the
    // member's own folder, and a walk reads a link as the file it names. A
    // link is kept out of a garden at its doors and looked for by the server
    // (stray-links.test.ts); a seventh route here, or one fewer, fails.
    const WALKS = [
      "GET /api/avatars/:filename",
      "GET /api/v1/composer/notes/:id/resolve",
      "GET /api/v1/garden/articles/:slug",
      "GET /api/v1/garden/entries/:collection/:locale/:slug",
      "GET /api/v1/garden/entries/:collection/:locale/:slug/export",
      "GET /api/v1/gardens/note/:owner/:slug/access",
    ];
    expect([...found.keys()].sort()).toEqual(WALKS);
    // And none of them by a disguised or climbing name: only the plain name of the planted link.
    for (const url of found.values()) expect(url).not.toMatch(/%2[ef]|%5c|\.\.|zqdir/i);
  }, 600_000);
});
