/**
 * INV-ISO-01 for link cards (services/linkCards.ts, routes/links.ts).
 *
 * A page shared from Safari arrives with the HTML the member's browser
 * rendered — with whatever their session showed on it. That HTML is kept by
 * the household's server so that "Add to my Carnet" from the card saves what
 * was read. These tests state what must hold between two members of the same
 * household:
 *
 *  1. A page one member shared, in a conversation the other is not part of,
 *     does not reach the other's garden through the link routes.
 *  2. The text a member saves to their Carnet from a link is never text that
 *     another member supplied for that address.
 *
 * The web is a stub: addresses are public IP literals (the SSRF guard asks no
 * DNS for those) and fetch answers from a table.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const GARDENS = fs.mkdtempSync(path.join(os.tmpdir(), "maurice-link-iso-gardens-"));
process.env.MAURICE_GARDENS_DIR = GARDENS;

const db = (await import("../src/db")).default;
const linkRoutes = (await import("../src/routes/links")).default;

const ANNA = "lci-anna";
const BEN = "lci-ben";
const SITE = "http://93.184.216.35";
const PRIVATE_PAGE = `${SITE}/account/statements`;
const NEWS = `${SITE}/2026/11/the-harvest`;

const page = (title: string, body: string) => `<!doctype html><html lang="en"><head>
  <title>${title}</title><meta property="og:title" content="${title}">
</head><body><article><h1>${title}</h1>${body}</article></body></html>`;
const words = (n: number, w: string) => `<p>${Array.from({ length: n }, () => w).join(" ")}</p>`;

const realFetch = globalThis.fetch;

function call(who: string, method: string, url: string, body?: unknown) {
  const app = new (require("hono").Hono)();
  app.use("*", async (c: any, next: any) => { c.set("userId", who); await next(); });
  app.route("/", linkRoutes);
  return app.request(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function gardenText(member: string): string {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".md")) out.push(fs.readFileSync(p, "utf8"));
    }
  };
  walk(path.join(GARDENS, member));
  return out.join("\n");
}

beforeAll(() => {
  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
  for (const [id, name] of [[ANNA, "Anna"], [BEN, "Ben"]] as const) {
    db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, name]);
    fs.mkdirSync(path.join(GARDENS, id, "notes", "en"), { recursive: true });
  }
  // What the server itself meets at these addresses: a login wall, a plain article.
  const web: Record<string, () => Response> = {
    [PRIVATE_PAGE]: () => new Response(page("Sign in", "<p>Please sign in.</p>"), { headers: { "content-type": "text/html" } }),
    [NEWS]: () => new Response(page("The harvest", words(300, "barley")), { headers: { "content-type": "text/html" } }),
  };
  globalThis.fetch = (async (input: any) => {
    const answer = web[String(input?.url ?? input)];
    return answer ? answer() : new Response("not here", { status: 404 });
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  fs.rmSync(GARDENS, { recursive: true, force: true });
});

test("INV-ISO-01: a page Anna shared from Safari does not reach Ben's garden through the link routes", async () => {
  // Anna shares, into a conversation of her own, a page her session rendered.
  const rendered = page("Statements — Anna", words(200, "anna-private-balance"));
  expect((await call(ANNA, "POST", "/preview", { url: PRIVATE_PAGE, html: rendered })).status).toBe(200);

  // Ben, who was never shown it, asks for the same address.
  const res = await call(BEN, "POST", "/carnet", { url: PRIVATE_PAGE });
  // Whatever the answer, what Anna's browser rendered must not be in Ben's garden.
  expect(gardenText(BEN)).not.toContain("anna-private-balance");
  // Nor should the card itself reveal the title of Anna's rendered page.
  const card = await (await call(BEN, "POST", "/preview", { url: PRIVATE_PAGE })).json();
  expect(card.title ?? "").not.toContain("Anna");
  void res;
});

test("INV-ISO-01: what Anna saves to her Carnet from a link is never text Ben supplied for it", async () => {
  // Ben previews a news address first, with a page of his own making.
  const planted = page("The harvest", words(200, "ben-planted-text"));
  expect((await call(BEN, "POST", "/preview", { url: NEWS, html: planted })).status).toBe(200);

  // Anna adds the same article from its card.
  const add = await call(ANNA, "POST", "/carnet", { url: NEWS });
  expect([201, 422]).toContain(add.status);
  expect(gardenText(ANNA)).not.toContain("ben-planted-text");
});
