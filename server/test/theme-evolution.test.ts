/**
 * The themes over a member's whole history (services/themeEvolution.ts). The
 * corpus and the model are stubs; what is nailed down is what the view
 * promises: nothing under a year or sixty conversations, names and colours
 * that stay for as long as their content does, a member's own name kept,
 * splits and merges said, an interval that follows the movement and that an
 * import does not count as, every figure traceable to its items, and none of
 * it readable by, or left behind for, anyone else.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { Hono } from "hono";

const { default: db } = await import("../src/db");
const { setMappingDeps } = await import("../src/services/domainMapping");
const { addModel } = await import("../src/services/models");
const { setPinnedModel } = await import("../src/services/ancillary");
const evo = await import("../src/services/themeEvolution");
const { membersAgree } = await import("./_consent");

const ANNA = "evo-anna";
const BEN = "evo-ben";
const KID = "evo-kid";
membersAgree(ANNA, BEN, KID);
const NIGHT = "deepseek-v4-flash-evo";
const NOW = new Date("2026-12-25T05:00:00Z");
const later = (days: number) => new Date(NOW.getTime() + days * 86_400_000);

let calls = 0;
let mute = false;
let capture: Record<string, any> = {};
const write = async (req: { prompt: string }) => {
  calls++;
  const groups = [...req.prompt.matchAll(/^Group (\d+):\n- (\S+)/gm)].map((m) => ({ number: Number(m[1]), name: `About ${m[2]}`, text: `What ${m[2]} is.` }));
  return { text: mute ? "Sorry." : JSON.stringify({ groups }), model: NIGHT, provider: "scaleway", stop: "end" as const, usage: { provider: "scaleway", model: NIGHT, rounds: 1, input: 100, output: 20, cache_read: 0, cache_write: 0, cost: 0.001, cost_uncached: 0.001 } };
};

/** The corpus: a leaf per first word of the title, two leaves per theme. */
let wordOf = (title: string) => title.split(" ")[0]!;
async function map(_member: string, args: Record<string, any>) {
  capture = args;
  const ids = args.conversation_ids as string[];
  const by = new Map<string, string[]>();
  for (const id of ids) {
    const { title } = db.query(`SELECT title FROM conversations WHERE id = ?`).get(id) as { title: string };
    by.set(wordOf(title), [...(by.get(wordOf(title)) ?? []), id]);
  }
  const words = [...by.keys()].sort();
  const taken = new Set<string>();
  const leaves = words.map((w, i) => {
    const mine = by.get(w)!;
    const best = Object.entries(args.previous as Record<string, string[]>)
      .map(([id, old]) => ({ id, n: old.filter((o) => mine.includes(o)).length, of: old.length }))
      .filter((b) => b.n > 0).sort((a, b) => b.n - a.n)[0];
    const from = best && !taken.has(best.id) ? best.id : null;
    if (from) taken.add(from);
    return { ids: mine, parent: Math.floor(i / 2), from, kept: from ? best!.n / best!.of : null, split_from: !from && best ? best.id : null };
  });
  const parentOf = new Map(Object.entries(args.previous_parents as Record<string, string[]>).flatMap(([p, ls]) => ls.map((l) => [l, p] as const)));
  const parents = Array.from({ length: Math.ceil(words.length / 2) }, (_, q) => {
    const mine = leaves.flatMap((l, i) => (l.parent === q ? [i] : []));
    return { from: mine.map((i) => parentOf.get(leaves[i]!.from ?? "")).find(Boolean) ?? null, leaves: mine };
  });
  const gone = Object.entries(args.previous as Record<string, string[]>).filter(([id]) => !taken.has(id)).map(([id, old]) => {
    const into = leaves.findIndex((l) => old.filter((o) => l.ids.includes(o)).length >= old.length / 2);
    return { id, into: into < 0 ? null : into };
  });
  const at = Object.fromEntries(ids.map((id, i) => [id, [0.5, 0.5, i % 2] as [number, number, number]]));
  return { items: ids.length, leaves, parents, gone, beside: [], atlas: { model: "m", regions: [{ fr: "Arts", en: "Arts" }], topics: [{ r: 0, fr: "cinéma", en: "cinema", x: 0.1, y: 0.2 }, { r: 0, fr: "poésie", en: "poetry", x: 0.9, y: 0.8 }], at } };
}

let n = 0;
function convo(member: string, title: string, day: string, turns = 1): string {
  const id = `evo-${member}-${++n}`;
  db.run(`INSERT INTO conversations (id, user_id, title, opened_by) VALUES (?, ?, ?, 'member')`, [id, member, title]);
  db.run(`INSERT INTO conversation_participants (conversation_id, member_id, role) VALUES (?, ?, 'owner')`, [id, member]);
  for (let i = 0; i < turns; i++) db.run(`INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, 'user', ?, ?)`, [crypto.randomUUID(), id, `On ${title}`, `${day} 10:0${i}:00`]);
  return id;
}

/** `count` conversations about each word, spread over the months before NOW. */
function life(member: string, words: string[], count: number, months = 20): void {
  for (const w of words) for (let i = 0; i < count; i++) {
    const d = new Date(Date.UTC(2026, 11 - Math.floor((i * months) / count), 3 + (i % 20)));
    convo(member, `${w} ${i}`, d.toISOString().slice(0, 10), 1 + (i % 3));
  }
}

const nodes = (member: string) => db.query(`SELECT id, parent_id, name, color, ended_at FROM theme_nodes WHERE member_id = ? ORDER BY name`).all(member) as Array<{ id: string; parent_id: string | null; name: string; color: number; ended_at: string | null }>;

beforeAll(() => {
  for (const id of [ANNA, BEN, KID]) db.run(`INSERT INTO users (id, username, display_name, role, is_child) VALUES (?, ?, ?, 'standard', ?)`, [id, id, id, id === KID ? 1 : 0]);
  addModel({ id: NIGHT, name: "Night", tier: "cloud", provider: "scaleway", provider_model: NIGHT } as any);
  setPinnedModel("domain_mapping", NIGHT);
  evo.setThemeMap(map as any);
  setMappingDeps({ write: write as any, members: () => [ANNA, BEN, KID].map((id) => ({ id, role: "standard", is_child: id === KID, display_name: id })) });
});
// One database for the whole suite: others count its members and its models.
afterAll(() => {
  evo.setThemeMap(null);
  setMappingDeps(null);
  setPinnedModel("domain_mapping", null);
  db.run(`DELETE FROM conversations WHERE id LIKE 'evo-%'`);
  db.run(`DELETE FROM users WHERE id LIKE 'evo-%'`);
  db.run(`DELETE FROM models WHERE id = ?`, [NIGHT]);
});
beforeEach(() => {
  for (const t of ["theme_places", "theme_nodes", "theme_runs"]) db.run(`DELETE FROM ${t}`);
  db.run(`DELETE FROM conversations WHERE id LIKE 'evo-%'`);
  calls = 0; mute = false; wordOf = (t) => t.split(" ")[0]!;
});

test("under a year, or under sixty conversations, it says so and spends nothing", async () => {
  life(ANNA, ["violin", "bread"], 40, 5);
  expect((await evo.evolve(ANNA, { now: NOW })).outcome).toBe("too_little");
  const v = evo.evolutionView(ANNA) as any;
  expect(v.state).toBe("too_little");
  expect(v.history.span_days).toBeLessThan(365);
  expect(v.history.needs).toEqual({ span_days: 365, items: 60 });
  life(BEN, ["sailing"], 30, 24);
  expect((evo.evolutionView(BEN) as any).state).toBe("too_little");
  expect(calls).toBe(0);
});

test("a child has none", async () => {
  life(KID, ["dinosaurs", "football"], 40);
  expect((await evo.evolve(KID, { now: NOW })).outcome).toBe("guarded");
  expect((evo.evolutionView(KID) as any).state).toBe("unavailable");
});

test("the view: quarters, attention, a map, and the items under every figure", async () => {
  life(ANNA, ["violin", "bread", "taxes", "garden"], 20);
  expect((evo.evolutionView(ANNA) as any).state).toBe("pending");
  const r = await evo.evolve(ANNA, { now: NOW });
  expect(r).toMatchObject({ outcome: "done", themes: 2, changes: [] });
  const v = evo.evolutionView(ANNA) as any;
  expect(v.state).toBe("ready");
  expect(v.quarters.at(-1)).toEqual({ year: 2026, quarter: 4 });
  const subs = v.themes.flatMap((t: any) => t.subs);
  expect(subs.map((s: any) => s.name).sort()).toEqual(["About bread", "About garden", "About taxes", "About violin"]);
  expect(subs.flatMap((s: any) => s.conversations).reduce((a: number, b: number) => a + b, 0)).toBe(80);
  expect(new Set(v.themes.map((t: any) => t.color)).size).toBe(2);
  expect(v.map.points.length).toBe(80);
  const q = v.quarters.length - 1;
  const items = evo.evolutionItems(ANNA, { node: subs[0].id, ...v.quarters[q] });
  expect(items.total).toBe(subs[0].conversations[q]);
  expect(items.items.length).toBe(items.total);
  expect(evo.evolutionItems(ANNA, { node: v.themes[0].id }).total).toBe(40);
  expect(evo.evolutionItems(ANNA, { topic: 1 }).total).toBe(40);
});

test("twice on the same data: the same themes, names and colours, and no call", async () => {
  life(ANNA, ["violin", "bread", "taxes", "garden"], 20);
  await evo.evolve(ANNA, { now: NOW });
  const before = nodes(ANNA);
  calls = 0;
  const r = await evo.evolve(ANNA, { now: later(91) });
  expect(r).toMatchObject({ outcome: "done", changes: [] });
  expect(nodes(ANNA)).toEqual(before);
  expect(calls).toBe(0);
});

test("a new subject, one that split and one that merged are said; a member's name stays", async () => {
  life(ANNA, ["violin", "bread", "taxes", "garden"], 20);
  await evo.evolve(ANNA, { now: NOW });
  const violin = nodes(ANNA).find((x) => x.name === "About violin")!;
  expect(evo.renameTheme(BEN, violin.id, "Mine")).toBe(false);
  expect(evo.renameTheme(ANNA, violin.id, "  My   violin ")).toBe(true);
  life(ANNA, ["Zen"], 10);
  // bread's odd numbers become a subject of their own; taxes goes into garden
  wordOf = (t) => { const [w, i] = t.split(" "); return w === "bread" && Number(i) % 3 === 0 ? "rye" : w === "taxes" ? "garden" : w!; };
  const r = await evo.evolve(ANNA, { now: later(91) });
  expect(r.outcome).toBe("done");
  const kinds = r.changes!.map((c) => c.type).sort();
  expect(kinds).toEqual(["merged", "new", "split"]);
  expect(nodes(ANNA).find((x) => x.id === violin.id)).toMatchObject({ name: "My violin", ended_at: null });
  expect((evo.evolutionView(ANNA) as any).changes).toEqual(r.changes!);
});

test("a group the model will not name leaves everything as it was", async () => {
  life(ANNA, ["violin", "bread", "taxes"], 25);
  mute = true;
  expect((await evo.evolve(ANNA, { now: NOW })).outcome).toBe("capped");
  expect(nodes(ANNA)).toEqual([]);
  expect((evo.evolutionView(ANNA) as any).state).toBe("pending");
});

test("the interval follows the movement, within its bounds", () => {
  expect(evo.nextInterval(90, 0.3)).toBe(45);
  expect(evo.nextInterval(45, 0.3)).toBe(30);
  expect(evo.nextInterval(90, 0)).toBe(135);
  expect(evo.nextInterval(135, 0)).toBe(180);
  expect(evo.nextInterval(90, 0.08)).toBe(90);
  expect(evo.nextInterval(90, null)).toBe(90);
});

test("movement: chance is not one, a change of subject is, an import of old things is not", () => {
  const on = (daysAgo: number, theme: string) => ({ at: new Date(NOW.getTime() - daysAgo * 86_400_000).toISOString().slice(0, 10), theme });
  const steady = Array.from({ length: 120 }, (_, i) => on(1 + ((i * 7) % 178), `t${i % 4}`));
  expect(evo.movement(steady, NOW)!).toBeLessThan(0.04);
  const moved = Array.from({ length: 120 }, (_, i) => { const d = 1 + ((i * 7) % 178); return on(d, d < 90 ? "new" : `t${i % 4}`); });
  expect(evo.movement(moved, NOW)!).toBeGreaterThan(0.5);
  const imported = Array.from({ length: 400 }, (_, i) => on(700 + i, "old"));
  expect(evo.movement([...steady, ...imported], NOW)).toBe(evo.movement(steady, NOW));
  expect(evo.movement(steady.slice(0, 10), NOW)).toBeNull();
});

test("not before its time, but an import brings it forward and keeps the rhythm", async () => {
  life(ANNA, ["violin", "bread", "taxes", "garden"], 20);
  await evo.evolve(ANNA, { now: NOW });
  life(ANNA, ["violin"], 10);
  expect((await evo.evolve(ANNA, { now: later(5) })).outcome).toBe("not_due");
  life(ANNA, ["sailing"], 45, 30);
  expect((await evo.evolve(ANNA, { now: later(6) })).outcome).toBe("done");
  expect(evo.lastRun(ANNA)!.interval_days).toBe(evo.FIRST_INTERVAL);
  expect(Object.keys(capture.previous).length).toBe(4);
});

test("a deleted conversation leaves the view at once", async () => {
  life(ANNA, ["violin", "bread"], 40);
  await evo.evolve(ANNA, { now: NOW });
  db.run(`DELETE FROM conversations WHERE id = (SELECT item_id FROM theme_places WHERE member_id = ? LIMIT 1)`, [ANNA]);
  expect((evo.evolutionView(ANNA) as any).counts.conversation).toBe(79);
});

test("nobody else reads it, and erasing the member's data takes it", async () => {
  life(ANNA, ["violin", "bread"], 40);
  await evo.evolve(ANNA, { now: NOW });
  const violin = nodes(ANNA).find((x) => x.name === "About violin")!;
  expect(evo.evolutionItems(BEN, { node: violin.id }).total).toBe(0);
  expect((evo.evolutionView(BEN) as any).state).toBe("too_little");
  const { default: routes } = await import("../src/routes/themes");
  const app = new Hono();
  app.route("/api/themes", routes);
  expect((await app.request("/api/themes/evolution")).status).toBe(401);
  const { purgeMauriceDb } = await import("../src/services/memberErase");
  life(BEN, ["sailing", "bread"], 40);
  await evo.evolve(BEN, { now: NOW });
  purgeMauriceDb(db, ANNA, "data");
  for (const t of ["theme_places", "theme_nodes", "theme_runs"]) {
    const left = (m: string) => (db.query(`SELECT COUNT(*) AS n FROM ${t} WHERE member_id = ?`).get(m) as { n: number }).n;
    expect(left(ANNA)).toBe(0);
    expect(left(BEN)).toBeGreaterThan(0);
  }
});

// ── What Maurice says of it (services/themeTelling.ts) ───────────────────────

const telling = await import("../src/services/themeTelling");
const openedFor = (m: string) => db.query(`SELECT c.id, m.content FROM conversations c JOIN messages m ON m.conversation_id = c.id WHERE c.user_id = ? AND c.opened_by = 'maurice'`).all(m) as Array<{ id: string; content: string }>;
const forgetOpened = () => db.run(`DELETE FROM conversations WHERE opened_by = 'maurice' AND user_id LIKE 'evo-%'`);

/** Violin all along; bread lately; sailing, busy a year ago, silent since. */
function moving(member: string): void {
  life(member, ["violin", "garden"], 24);
  for (let i = 0; i < 20; i++) convo(member, `bread ${i}`, `2026-${i % 2 ? "11" : "12"}-${String(i + 1).padStart(2, "0")}`);
  for (let i = 0; i < 30; i++) convo(member, `sailing ${i}`, `2025-${String(6 + (i % 6)).padStart(2, "0")}-10`);
}
const says = (text: string) => setMappingDeps({
  write: (async (req: { prompt: string }) => req.prompt.includes("What you noticed")
    ? { ...(await write(req)), text: JSON.stringify({ message: text }) } : write(req)) as any,
  members: () => [ANNA, BEN, KID].map((id) => ({ id, role: "standard", is_child: id === KID, display_name: id })),
});
const GOOD = "Since the autumn, bread takes much more room in what you ask me, while sailing has gone quiet after a busy year. I only see the movement, from one season to the next, and nothing of the reason. What does it mean to you, this change?";

test("the facts: what grew, what went quiet, and nothing of what did not move", async () => {
  moving(ANNA);
  await evo.evolve(ANNA, { now: NOW });
  const facts = telling.factsOf(evo.evolutionView(ANNA));
  expect(facts.map((f) => f.key.split(":")[0]).sort()).toEqual(["grown", "quiet"]);
  expect(facts.find((f) => f.key.startsWith("grown"))!.text).toContain("About bread");
  expect(facts.find((f) => f.key.startsWith("quiet"))!.text).toContain("About sailing");
});

test("not to someone who does not want it, nor what they missed once they do again", async () => {
  forgetOpened(); says(GOOD); moving(ANNA);
  await evo.evolve(ANNA, { now: NOW });
  telling.setLetters(ANNA, false);
  expect(await telling.tell(ANNA, NOW)).toBe("nothing");
  telling.setLetters(ANNA, true);
  expect(await telling.tell(ANNA, NOW)).toBe("nothing");
  expect(openedFor(ANNA).length).toBe(0);
  // Nothing was told: the look is as if new for the tests below.
  db.run(`DELETE FROM theme_runs WHERE member_id = ?`, [ANNA]);
});

test("said once, with the way to the view; not again until there is a new look", async () => {
  forgetOpened(); says(GOOD); moving(ANNA);
  await evo.evolve(ANNA, { now: NOW });
  expect(await telling.tell(ANNA, NOW)).toBe("sent");
  const [c] = openedFor(ANNA);
  expect(c!.content).toContain(GOOD);
  expect(c!.content).toContain("](maurice://themes)");
  // It says what it is before what it saw, and why it came.
  expect(c!.content.startsWith("## Your themes have moved")).toBe(true);
  expect(c!.content).toContain("the first time I write to you about this");
  expect(c!.content).toContain("I only write when something has changed");
  expect(await telling.tell(ANNA, NOW)).toBe("nothing");
  expect(openedFor(ANNA).length).toBe(1);
  // Looked at again, the same two facts are not told a second time.
  db.run(`UPDATE conversations SET created_at = '2026-01-01 00:00:00' WHERE id = ?`, [c!.id]);
  await evo.evolve(ANNA, { now: later(91) });
  const kept = telling.factsOf(evo.evolutionView(ANNA)).map((f) => f.key);
  const again = await telling.tell(ANNA, later(91));
  if (again === "sent") expect(kept.length).toBeGreaterThan(2);
  forgetOpened();
});

test("an invented number, no question or a wall of text is not sent", async () => {
  const facts = [{ key: "k", text: `"Bread" 20 conversations since 2026-10, against 0.` }];
  expect(telling.fit(GOOD, facts)).toBe(true);
  expect(telling.fit(GOOD.replace("a busy year", "7 busy years"), facts)).toBe(false);
  expect(telling.fit(GOOD.replace("?", "."), facts)).toBe(false);
  expect(telling.fit(GOOD.repeat(5), facts)).toBe(false);
  forgetOpened(); says("You did 99 things!"); moving(ANNA);
  await evo.evolve(ANNA, { now: NOW });
  expect(await telling.tell(ANNA, NOW)).toBe("unfit");
  expect(openedFor(ANNA)).toEqual([]);
});

test("not within fifteen days of another, not at night, and one try a day", async () => {
  forgetOpened(); says(GOOD); moving(BEN);
  await evo.evolve(BEN, { now: NOW });
  await telling.tellEveryone([BEN], new Date(2026, 11, 26, 5, 30));
  expect(openedFor(BEN)).toEqual([]);
  db.run(`INSERT INTO conversations (id, user_id, title, opened_by) VALUES ('evo-opened', ?, 'x', 'maurice')`, [BEN]);
  expect(await telling.tell(BEN, new Date())).toBe("not_now");
  db.run(`DELETE FROM conversations WHERE id = 'evo-opened'`);
  await telling.tellEveryone([BEN], new Date(2026, 11, 26, 10, 0));
  expect(openedFor(BEN).length).toBe(1);
  forgetOpened();
});

test("the letter names only what was read, and explains itself in full only once", async () => {
  const { letter } = await import("../src/services/themeLetter");
  const none = { conversation: 0, mail: 0, article: 0, book: 0 };
  const talk = letter("fr", "Corps.", { ...none, conversation: 80 }, true).text;
  expect(talk).toContain("tes conversations par sujets");
  expect(talk).not.toContain("courrier");
  expect(talk).not.toContain("lectures");
  const all = letter("fr", "Corps.", { conversation: 80, mail: 9, article: 0, book: 2 }, false);
  expect(all.text).toContain("tes conversations, ton courrier et tes lectures");
  expect(all.text).not.toContain("première fois");
  expect(letter("xx", "Body.", none, false).title).toBe("Your themes have moved");
  for (const l of ["fr", "en", "de", "es", "it", "nl", "pt"]) expect(letter(l, "x", none, true).text).toContain("](maurice://themes)");
});

test("the notification shows the letter's words, not its marks or its title twice", async () => {
  const { preview } = await import("../src/services/openedConversations");
  expect(preview("## Title\n\n*From time to time.* See [this](maurice://themes).")).toBe("From time to time. See this.");
  expect(preview("2 * 3 * 4")).toBe("2 * 3 * 4");
});
