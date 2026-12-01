/**
 * A link's card (30 November 2026): an address in a message, or a page shared
 * from Safari, is read once by the household's server — title, site, cover
 * kept here — and drawn under the message. Tapped, it opens the article in the
 * member's own Carnet, or offers to add it there: from the page Safari
 * rendered for the member who shared it, for the members of the conversation
 * it was sent in, and from the server's own reading for anyone else.
 *
 * The web is a stub: addresses are public IP literals (the SSRF guard asks no
 * DNS for those) and fetch answers from a table.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";

const GARDENS = fs.mkdtempSync(path.join(os.tmpdir(), "maurice-link-cards-gardens-"));
process.env.MAURICE_GARDENS_DIR = GARDENS;

const db = (await import("../src/db")).default;
const { createConversation, addMessage, getMessages } = await import("../src/services/conversations");
const cards = await import("../src/services/linkCards");
const linkRoutes = (await import("../src/routes/links")).default;

const ANNA = "lc-anna";
const BEN = "lc-ben";
const SITE = "http://93.184.216.34";
const ARTICLE = `${SITE}/2026/11/the-allotment`;
const PAYWALLED = `${SITE}/2026/11/behind-the-wall`;
const GONE = `${SITE}/nothing-here`;

const page = (title: string, body: string, image = "/img/cover.png") => `<!doctype html><html lang="en"><head>
  <title>${title} | The Paper</title>
  <meta property="og:title" content="${title}">
  <meta property="og:site_name" content="The Paper">
  <meta property="og:description" content="What grows where.">
  <meta property="og:image" content="${image}">
</head><body><article><h1>${title}</h1>${body}</article></body></html>`;

const words = (n: number, w: string) => `<p>${Array.from({ length: n }, () => w).join(" ")}</p>`;
let jpeg: Buffer;
const fetched: string[] = [];
const realFetch = globalThis.fetch;

beforeAll(async () => {
  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
  for (const [id, name] of [[ANNA, "Anna"], [BEN, "Ben"]] as const) {
    db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, name]);
    fs.mkdirSync(path.join(GARDENS, id, "notes", "en"), { recursive: true });
  }
  jpeg = await sharp({ create: { width: 1600, height: 900, channels: 3, background: "#4a7" } }).png().toBuffer();
  const web: Record<string, () => Response> = {
    [ARTICLE]: () => new Response(page("The allotment", words(300, "beans")), { headers: { "content-type": "text/html" } }),
    [PAYWALLED]: () => new Response(page("Behind the wall", "<p>Subscribe to read.</p>"), { headers: { "content-type": "text/html" } }),
    [`${SITE}/img/cover.png`]: () => new Response(jpeg, { headers: { "content-type": "image/png" } }),
    [GONE]: () => new Response("no", { status: 404 }),
  };
  globalThis.fetch = (async (input: any) => {
    const url = String(input?.url ?? input);
    fetched.push(url);
    const answer = web[url];
    if (!answer) return new Response("not here", { status: 404 });
    return answer();
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  fs.rmSync(GARDENS, { recursive: true, force: true });
});

test("a page is read once: title, site, and its cover kept and shrunk here", async () => {
  const card = await cards.linkCard(ARTICLE);
  expect(card).toMatchObject({ url: ARTICLE, title: "The allotment", site: "The Paper", description: "What grows where." });
  expect(card.image).toMatch(/^\/api\/link-images\/[0-9a-f]{32}\.jpg$/);
  const file = path.join(cards.linkImagesDir, card.image!.split("/").pop()!);
  const meta = await sharp(fs.readFileSync(file)).metadata();
  expect([meta.format, meta.width]).toEqual(["jpeg", 720]);

  const before = fetched.length;
  // The same article reached another way — tracking, `www.`, a trailing slash — is the same card.
  expect(await cards.linkCard(`${ARTICLE}/?utm_source=x`)).toEqual(card);
  expect(fetched.length).toBe(before);
});

test("a page that cannot be read is still a card: its site's name", async () => {
  expect(await cards.linkCard(GONE)).toEqual({ url: GONE, title: "", site: "93.184.216.34", description: "", image: null });
  expect(cards.linkCard("javascript:alert(1)")).rejects.toThrow("not a web address");
  expect(cards.linkCard("file:///etc/passwd")).rejects.toThrow("not a web address");
});

test("a message keeps the cards of the addresses it holds, and only those", async () => {
  const text = `Look at this ${ARTICLE}`;
  const sent = await cards.cardsForMessage([ARTICLE, GONE, 42, "ftp://x"], text);
  expect(sent.map((c) => c.url)).toEqual([ARTICLE]);
  const id = createConversation(ANNA).id;
  const stored = addMessage(id, "user", text, { authorId: ANNA, links: sent });
  expect(stored.links?.[0]).toMatchObject({ title: "The allotment" });
  expect(getMessages(id)[0].links?.[0].title).toBe("The allotment");
  expect(addMessage(id, "user", "no link", { authorId: ANNA }).links).toBeNull();
});

test("a page shared from Safari is the sharer's: the members of the conversation it is sent in save it whole", async () => {
  // Safari rendered the whole article for Anna; the server alone meets the wall.
  const shared = await cards.linkCard(PAYWALLED, page("Behind the wall", words(200, "kale")), ANNA);
  expect(shared.title).toBe("Behind the wall");

  // Sent in a conversation with Ben: the page goes with the message.
  const room = createConversation(ANNA).id;
  db.run(`INSERT OR IGNORE INTO conversation_participants (conversation_id, member_id) VALUES (?, ?)`, [room, BEN]);
  const sent = await cards.cardsForMessage([PAYWALLED], `Read this ${PAYWALLED}`, { memberId: ANNA, conversationId: room });
  expect(sent[0]).toMatchObject({ url: PAYWALLED, title: "Behind the wall" });

  expect(cards.linkInCarnet(BEN, PAYWALLED)).toBeNull();
  const added = await cards.addLinkToCarnet(BEN, PAYWALLED, room);
  expect(added.ref).toMatch(/^articles\/[a-z]{2}\/behind-the-wall/);
  const [locale, slug] = added.ref.split("/").slice(1);
  const fiche = fs.readFileSync(path.join(GARDENS, BEN, "articles", locale, `${slug}-fiche.md`), "utf8");
  expect(fiche).toContain("word_count: 200");
  expect(fiche).toContain("source_client: maurice-link");

  expect(cards.linkInCarnet(BEN, PAYWALLED)?.ref).toBe(added.ref);
  expect(cards.addLinkToCarnet(BEN, PAYWALLED, room)).rejects.toMatchObject({ status: 409 });
  // Anna never added it: not in hers.
  expect(cards.linkInCarnet(ANNA, PAYWALLED)).toBeNull();
});

test("the same address reached otherwise gets the server's own reading, never the sharer's page", async () => {
  const CAROL = "lc-carol";
  db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [CAROL, CAROL, "Carol"]);
  fs.mkdirSync(path.join(GARDENS, CAROL, "notes", "en"), { recursive: true });
  // Carol pasted the address herself, and names a conversation she is not in.
  const other = createConversation(ANNA).id;
  await cards.addLinkToCarnet(CAROL, PAYWALLED, other).catch(() => null);
  const walk = (d: string): string => fs.readdirSync(d, { withFileTypes: true })
    .map((e) => e.isDirectory() ? walk(path.join(d, e.name)) : fs.readFileSync(path.join(d, e.name), "utf8")).join("\n");
  expect(walk(path.join(GARDENS, CAROL))).not.toContain("kale");
  // The household's card is the server's reading.
  expect((await cards.linkCard(PAYWALLED)).description).toBe("What grows where.");
  // The test database is shared by every file: leave no extra member behind.
  db.run(`DELETE FROM users WHERE id = ?`, [CAROL]);
});

test("a member's pages go when the conversation does, and when the member does", async () => {
  const DORA = "lc-dora";
  db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [DORA, DORA, "Dora"]);
  const ADDRESS = `${SITE}/2026/12/dora-only`;
  await cards.linkCard(ADDRESS, page("Dora only", words(50, "dora")), DORA);
  const convo = createConversation(DORA).id;
  await cards.cardsForMessage([ADDRESS], `see ${ADDRESS}`, { memberId: DORA, conversationId: convo });
  const count = (sql: string, ...args: string[]) => (db.query(`SELECT COUNT(*) AS n FROM link_pages WHERE ${sql}`).get(...args) as { n: number }).n;
  expect(count("conversation_id = ?", convo)).toBe(1);
  db.run(`DELETE FROM conversations WHERE id = ?`, [convo]);
  expect(count("conversation_id = ?", convo)).toBe(0);
  expect(count("member_id = ?", DORA)).toBeGreaterThan(0);
  db.run(`DELETE FROM users WHERE id = ?`, [DORA]);
  expect(count("member_id = ?", DORA)).toBe(0);
});

test("the routes", async () => {
  const call = (who: string, method: string, url: string, body?: unknown) => {
    const app = new (require("hono").Hono)();
    app.use("*", async (c: any, next: any) => { c.set("userId", who); await next(); });
    app.route("/", linkRoutes);
    return app.request(url, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  };
  const preview = await call(ANNA, "POST", "/preview", { url: ARTICLE });
  expect(preview.status).toBe(200);
  expect((await preview.json()).title).toBe("The allotment");
  expect((await call(ANNA, "POST", "/preview", { url: "nope" })).status).toBe(400);

  const q = `/carnet?url=${encodeURIComponent(ARTICLE)}`;
  expect(await (await call(ANNA, "GET", q)).json()).toEqual({ in_carnet: null });
  const add = await call(ANNA, "POST", "/carnet", { url: ARTICLE });
  expect(add.status).toBe(201);
  const { in_carnet } = await add.json();
  expect(in_carnet.ref).toMatch(/^articles\//);
  expect(await (await call(ANNA, "GET", q)).json()).toEqual({ in_carnet });
  const again = await call(ANNA, "POST", "/carnet", { url: ARTICLE });
  expect(again.status).toBe(409);
  expect((await again.json()).in_carnet).toEqual(in_carnet);
});
