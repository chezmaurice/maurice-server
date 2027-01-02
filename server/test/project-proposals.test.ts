// Work on a project from a terminal somewhere else: letting the terminal in,
// what it may copy, and the change its member proposes, which is in the project
// only once its owner publishes it. Every name is invented.
import { afterAll, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { Hono } from "hono";

process.env.MAURICE_DATA_DIR ||= fs.mkdtempSync(path.join(tmpdir(), "maurice-proposals-"));
process.env.MAURICE_GARDENS_DIR ||= fs.mkdtempSync(path.join(tmpdir(), "maurice-proposals-gardens-"));
const db = (await import("../src/db")).default;
const disk = await import("../src/services/libraryDisk");
const lib = await import("../src/services/files");
const P = await import("../src/services/projects");
const F = await import("../src/services/projectFiles");
const M = await import("../src/services/projectMembers");
const A = await import("../src/services/actions");
const D = await import("../src/services/actions/database");
const T = await import("../src/services/terminals");
const { sha } = await import("../src/services/workshop");
const { lineDiff } = await import("../src/services/lineDiff");
const { createSession } = await import("../src/services/auth");
const { createApiToken, proxyAuth, validateApiTokenRaw } = await import("../src/middleware/auth");

const app = new Hono();
app.use("*", proxyAuth);
app.route("/api/auth", (await import("../src/routes/auth")).default);
app.route("/api/me", (await import("../src/routes/me")).default);
app.route("/api/projects", (await import("../src/routes/projects")).default);
app.route("/api/workshop", (await import("../src/routes/workshop")).default);

const ANNA = "pp-anna", BEN = "pp-ben", CARL = "pp-carl", ALL = [ANNA, BEN, CARL];
const wipe = () => {
  T._forget();
  db.run(`DELETE FROM login_brake`);
  for (const id of ALL) { const l = disk.libraryOf(id); if (l) fs.rmSync(l.root, { recursive: true, force: true }); disk.forgetRoot(id); db.run(`DELETE FROM users WHERE id = ?`, [id]); }
};
afterAll(wipe);

const words = (name: string, more = "") => `---\nname: ${name}\ndescription: Does it.\n${more}---\n`;
const says = (text: string) => `export default async () => ({ content: [{ type: "text", text: "${text}" }] });\n`;
let id = "", folder = "", actions = "", sum = "", ben = "", anna = "", carl = "";
const call = async (method: string, url: string, token: string, body?: unknown) => {
  const r = await app.request(url, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, body: r.headers.get("content-type")?.includes("json") ? await r.json() as any : new Uint8Array(await r.arrayBuffer()) as any };
};
const terminal = async (member: string) => {
  const asked = (await call("POST", "/api/auth/terminal", "", { name: "Mac" })).body;
  T.letIn(member, asked.code);
  return (await call("POST", "/api/auth/terminal/token", "", { poll: asked.poll })).body.token as string;
};
const at = (x = "") => `/api/workshop/projects/${id}${x}`;
const mine = (x = "") => `/api/projects/${id}${x}`;
const was = { "ACTION.md": sha(words("Sum")), "action.js": sha(says("one")) };
const change = (text = "two", more = "") => ({ note: "Better.", actions: [{ folder: "Sum", was, files: { "ACTION.md": words("Sum", more), "action.js": says(text) } }] });
const propose = async (body: unknown = change()) => (await call("POST", at("/proposals"), ben, body)).body.id as string;
const run = async () => { const p = P.getProject(id, ANNA)!, a = A.actionsOf(ANNA, p).find((x) => x.slug === "sum")!; return (await A.runAction(ANNA, p, a, {}, null)).content[0]!.text; };

beforeEach(async () => {
  wipe();
  for (const u of ALL) db.run(`INSERT INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [u, u, u.slice(3)]);
  id = (P.createProject(ANNA, { name: "Books" }) as { id: string }).id;
  F.setProjectFolder(ANNA, id, "new");
  folder = P.getProject(id, ANNA)!.folder!.id;
  actions = lib.createFolder(ANNA, folder, "Actions")!.id;
  sum = lib.createFolder(ANNA, actions, "Sum")!.id;
  lib.saveFile(ANNA, sum, "ACTION.md", Buffer.from(words("Sum")));
  lib.saveFile(ANNA, sum, "action.js", Buffer.from(says("one")));
  lib.saveFile(ANNA, folder, "list.txt", Buffer.from("a list"));
  const p = P.getProject(id, ANNA)!;
  A.publishNow(ANNA, p, A.toPublish(ANNA, p)!.hash, "");
  M.invite(ANNA, id, BEN); M.answer(BEN, id, true, null);
  anna = createSession(ANNA).token; carl = await terminal(CARL); ben = await terminal(BEN);
});

test("a terminal is let in by a member who types its code, once", async () => {
  const asked = (await call("POST", "/api/auth/terminal", "", { name: "Ben\u202e's\nMac" })).body;
  expect(asked.code).toMatch(/^[B-Z]{4}-[B-Z]{4}$/);
  expect((await call("POST", "/api/auth/terminal/token", "", { poll: asked.poll })).status).toBe(202);
  const me = createSession(BEN).token, code = asked.code.toLowerCase().replace("-", " ");
  expect((await call("POST", "/api/me/terminals/look", me, { code })).body).toEqual({ name: "Ben 's Mac", asked_seconds: 0, address: null, same_network: null });
  expect((await call("POST", "/api/me/terminals/let-in", me, { code })).status).toBe(200);
  expect((await call("POST", "/api/me/terminals/let-in", me, { code })).status).toBe(404);
  const got = await call("POST", "/api/auth/terminal/token", "", { poll: asked.poll });
  const { token, member } = got.body;
  expect([member, token.slice(0, 5)]).toEqual(["ben", "maur_"]);
  expect((await call("POST", "/api/auth/terminal/token", "", { poll: asked.poll })).status).toBe(410);
  const mineNow = (await call("GET", "/api/me/terminals", me)).body.terminals;
  const it = mineNow.find((x: any) => x.name === "Ben 's Mac");
  expect((await call("GET", "/api/workshop", token)).status).toBe(200);
  expect((await call("DELETE", `/api/me/terminals/${it.id}`, createSession(CARL).token)).status).toBe(404);
  expect((await call("DELETE", `/api/me/terminals/${it.id}`, me)).status).toBe(200);
  expect((await call("GET", "/api/workshop", token)).status).toBe(401);
});

test("whoever types a code is told when and from where it was asked", async () => {
  const from = (ip: string) => ({ "Content-Type": "application/json", "X-Forwarded-For": ip });
  const look = async (asker: string, mine: string) => {
    const asked = (await (await app.request("/api/auth/terminal", { method: "POST", headers: from(asker), body: "{}" })).json()) as any;
    const r = await app.request("/api/me/terminals/look", { method: "POST", headers: { ...from(mine), Authorization: `Bearer ${createSession(BEN).token}` }, body: JSON.stringify({ code: asked.code }) });
    const { address, same_network } = (await r.json()) as any;
    return [address, same_network];
  };
  expect(await look("203.0.113.7", "203.0.113.7")).toEqual(["203.0.113.7", true]);
  expect(await look("198.51.100.4", "203.0.113.7")).toEqual(["198.51.100.4", false]);
  expect(await look("2001:db8:1:2::9", "2001:0db8:1:2:aaaa:bbbb:cccc:1")).toEqual(["2001:db8:1:2::9", true]);
  expect(await look("2001:db8::9", "2001:db8:0:1::9")).toEqual(["2001:db8::9", false]);
  expect(await look("198.51.100.4", "2001:db8::1")).toEqual(["198.51.100.4", null]);
  expect(await look("127.0.0.1", "127.0.0.1")).toEqual([null, null]);
  const asked = T.ask("x", "", 1_000)!;
  expect(T.askedBy(asked.code, 181_000)!.seconds).toBe(180);
});

test("a code is over after ten minutes, and its token after ninety days unused", async () => {
  const asked = T.ask("x", "", 1_000)!;
  expect(T.askedBy(asked.code, 1_000 + T.CODE_MS)).toBeNull();
  db.run(`UPDATE api_tokens SET created_at = datetime('now', '-91 days'), last_used_at = NULL WHERE user_id = ?`, [BEN]);
  expect((await call("GET", "/api/workshop", ben)).status).toBe(401);
});

test("its token opens the workshop and nothing else, and no other token opens the workshop", async () => {
  for (const url of ["/api/projects", mine(), mine("/proposals"), "/api/me/terminals", "/api/me/sessions"]) expect((await call("GET", url, ben)).status).toBe(401);
  expect(await validateApiTokenRaw(ben)).toBeNull();
  for (const scope of ["full", "mcp"] as const) expect((await call("GET", "/api/workshop", (await createApiToken(BEN, "x", scope)).rawToken)).status).toBe(401);
  for (const t of ["", anna]) expect((await call("GET", "/api/workshop", t)).status).toBe(401);
  // Nor does a connected tool let a terminal in, or answer a proposal.
  const tool = (await createApiToken(ANNA, "x", "full")).rawToken;
  expect((await call("POST", "/api/me/terminals/let-in", tool, { code: T.ask("x")!.code })).status).toBe(403);
  expect((await call("POST", mine(`/proposals/${await propose()}/publish`), tool, { also_hash: "" })).status).toBe(403);
});

test("it copies the projects shared with its member, and no other", async () => {
  expect((await call("GET", "/api/workshop", ben)).body.projects).toEqual([{ id, name: "Books", owner: "anna", mine: false }]);
  expect((await call("GET", "/api/workshop", carl)).body.projects).toEqual([]);
  for (const x of ["", "/database", "/documents/x"]) expect((await call("GET", at(x), carl)).status).toBe(404);
  expect((await call("POST", at("/proposals"), carl, change())).status).toBe(404);
  const s = (await call("GET", at(), ben)).body;
  expect(s.documents.map((d: any) => d.path)).toEqual(["list.txt"]);
  expect(s.actions).toEqual([{ folder: "Sum", files: { "ACTION.md": words("Sum"), "action.js": says("one") } }]);
  expect(new TextDecoder().decode((await call("GET", at(`/documents/${s.documents[0].id}`), ben)).body)).toBe("a list");
  M.takeOut(ANNA, id, BEN);
  expect((await call("GET", at(), ben)).status).toBe(404);
});

test("what is closed to Maurice, or comes from a third person, is not in the copy", async () => {
  const shut = lib.createFolder(ANNA, folder, "Shut")!.id, secret = lib.saveFile(ANNA, shut, "secret.txt", Buffer.from("no"))!.id;
  db.run(`UPDATE folders SET private = 1 WHERE id = ?`, [shut]);
  const other = lib.saveFile(ANNA, folder, "carl.txt", Buffer.from("carl"))!.id, outside = lib.saveFile(ANNA, null, "outside.txt", Buffer.from("out"))!.id;
  db.run(`UPDATE files SET added_by = ? WHERE id = ?`, [CARL, other]);
  expect((await call("GET", at(), ben)).body.documents.map((d: any) => d.path)).toEqual(["list.txt"]);
  for (const f of [secret, other, outside]) expect((await call("GET", at(`/documents/${f}`), ben)).status).toBe(404);
  db.run(`UPDATE folders SET private = 1 WHERE id = ?`, [folder]);
  expect((await call("GET", at(), ben)).status).toBe(403);
});

test("the database is copied, unless a third person has rows in it", async () => {
  const base = D.databasePath(ANNA, id);
  fs.mkdirSync(path.dirname(base), { recursive: true }); fs.writeFileSync(base, "rows");
  expect((await call("GET", at(), ben)).body).toMatchObject({ database: sha("rows"), database_withheld: false });
  expect(new TextDecoder().decode((await call("GET", at("/database"), ben)).body)).toBe("rows");
  D.keepAuthors(base, { t: { "1": [BEN] } });
  expect((await call("GET", at("/database"), ben)).status).toBe(200);
  D.keepAuthors(base, { t: { "1": [BEN, CARL] } });
  expect((await call("GET", at(), ben)).body).toMatchObject({ database: null, database_withheld: true });
  expect((await call("GET", at("/database"), ben)).status).toBe(404);
  D.dropDatabase(ANNA, id);
});

test("a proposal changes nothing until its owner publishes it", async () => {
  const p = await propose(change("two", "notes: status, email\n"));
  expect(await run()).toBe("one");
  expect(P.getProject(id, ANNA)).toMatchObject({ proposals: 1, trying: null });
  const seen = (await call("GET", mine(`/proposals/${p}`), anna)).body;
  expect(seen).toMatchObject({ by: { name: "ben" }, note: "Better.", also: [], also_hash: "" });
  expect(seen.changes[0]).toMatchObject({ folder: "Sum", kind: "changed", stale: false, notes_new: ["status", "email"] });
  expect(seen.changes[0].files.find((f: any) => f.name === "action.js")).toMatchObject({ plus: 1, minus: 1 });
  const done = await call("POST", mine(`/proposals/${p}/publish`), anna, { also_hash: "", note: "From Ben" });
  expect(done.body).toEqual({ number: 2 });
  expect(await run()).toBe("two");
  expect(P.getProject(id, BEN)!.waiting).toBe(true);
  expect((await call("GET", at(), ben)).body.proposals[0]).toMatchObject({ id: p, state: "published" });
  expect((await call("POST", mine(`/proposals/${p}/publish`), anna, { also_hash: "" })).status).toBe(404);
});

test("only its owner answers it, and sees it whole", async () => {
  const p = await propose(), me = createSession(BEN).token;
  expect((await call("GET", mine(`/proposals/${p}`), me)).status).toBe(404);
  for (const what of ["try", "publish", "refuse"]) expect((await call("POST", mine(`/proposals/${p}/${what}`), me, { also_hash: "", on: true })).status).toBe(404);
  expect((await call("POST", mine(`/proposals/${p}/refuse`), anna, { why: "Not now." })).status).toBe(200);
  expect((await call("GET", mine("/proposals"), me)).body.proposals[0]).toMatchObject({ state: "refused", answer: "Not now." });
  expect(await run()).toBe("one");
});

test("its owner tries it on a copy, and nothing of the try stays", async () => {
  const keeps = `export default async ({ db, callTool }) => { db.run("CREATE TABLE IF NOT EXISTS t (x)"); await callTool("project_write", { name: "out.txt", text: "x" }); return { content: [{ type: "text", text: "tried" }] }; };`;
  const p = await propose({ note: "", actions: [{ folder: "Sum", was, files: { "ACTION.md": words("Sum"), "action.js": keeps } }, { folder: "New", was: {}, files: { "ACTION.md": words("New"), "action.js": says("new") } }] });
  expect((await call("POST", mine(`/proposals/${p}/try`), anna, { on: true })).body).toMatchObject({ trying: p, developing_until: expect.any(String) });
  expect(A.actionsOf(ANNA, P.getProject(id, ANNA)!).map((a) => [a.slug, a.trial])).toEqual([["sum", true], ["new", true]]);
  expect(await run()).toBe("tried");
  expect(fs.existsSync(D.databasePath(ANNA, id))).toBe(false);
  expect(lib.listLibrary(ANNA).files.some((f: any) => f.name === "out.txt")).toBe(false);
  expect(A.actionsOf(BEN, P.getProject(id, BEN)!).some((a) => a.slug === "new")).toBe(false);
  await call("POST", mine(`/proposals/${p}/try`), anna, { on: false });
  expect(P.getProject(id, ANNA)).toMatchObject({ trying: null, developing_until: null });
  expect(await run()).toBe("one");
});

test("a proposal taken back or replaced while it is tried leaves nothing running", async () => {
  lib.saveFile(ANNA, sum, "draft.js", Buffer.from("// not published"));
  const p = await propose({ note: "", actions: [{ folder: "New", was: {}, files: { "ACTION.md": words("New"), "action.js": says("new") } }] });
  await call("POST", mine(`/proposals/${p}/try`), anna, { on: true });
  expect((await call("DELETE", at(`/proposals/${p}`), ben)).status).toBe(200);
  expect(P.getProject(id, ANNA)).toMatchObject({ trying: null, developing_until: null, proposals: 0 });
  expect(A.actionsOf(ANNA, P.getProject(id, ANNA)!).map((a) => [a.slug, a.trial, a.sources.has("draft.js")])).toEqual([["sum", undefined, false]]);
});

test("one made from something else than what is there is refused, then and later", async () => {
  const p = await propose(), file = lib.listLibrary(ANNA).files.find((f: any) => f.name === "action.js")!;
  lib.replaceContent(ANNA, file.id, Buffer.from(says("three")));
  expect((await call("POST", at("/proposals"), ben, change())).body).toEqual({ error: "changed", about: "Sum" });
  const seen = (await call("GET", mine(`/proposals/${p}`), anna)).body;
  expect(seen.changes[0].stale).toBe(true);
  expect((await call("POST", mine(`/proposals/${p}/publish`), anna, { also_hash: seen.also_hash })).status).toBe(409);
});

test("what its owner had not published is shown, and goes with it only if they saw it", async () => {
  const p = await propose({ note: "", actions: [{ folder: "New", was: {}, files: { "ACTION.md": words("New"), "action.js": says("new") } }] });
  const file = lib.listLibrary(ANNA).files.find((f: any) => f.name === "action.js")!;
  lib.replaceContent(ANNA, file.id, Buffer.from(says("draft")));
  expect((await call("POST", mine(`/proposals/${p}/publish`), anna, { also_hash: "" })).status).toBe(409);
  const seen = (await call("GET", mine(`/proposals/${p}`), anna)).body;
  expect(seen.also).toEqual(["Sum"]);
  expect((await call("POST", mine(`/proposals/${p}/publish`), anna, { also_hash: seen.also_hash })).body).toEqual({ number: 2 });
  expect(await run()).toBe("draft");
});

test("an action is taken away, a file of one too", async () => {
  lib.saveFile(ANNA, sum, "more.js", Buffer.from("export const a = 1;\n"));
  const all = { ...was, "more.js": sha("export const a = 1;\n") };
  const p = await propose({ note: "", actions: [{ folder: "Sum", was: all, files: { "ACTION.md": words("Sum"), "action.js": says("two") } }] });
  const seen = (await call("GET", mine(`/proposals/${p}`), anna)).body;
  await call("POST", mine(`/proposals/${p}/publish`), anna, { also_hash: seen.also_hash });
  expect([...A.allActions(ANNA, P.getProject(id, ANNA)!)[0]!.sources.keys()]).toEqual(["ACTION.md", "action.js"]);
  const q = await propose({ note: "", actions: [{ folder: "Sum", was: { ...was, "action.js": sha(says("two")) }, files: null }] });
  expect((await call("POST", mine(`/proposals/${q}/publish`), anna, { also_hash: "" })).body).toEqual({ number: 3 });
  expect(A.actionsOf(ANNA, P.getProject(id, ANNA)!)).toEqual([]);
});

test("names that lead elsewhere, parts that are none, and too much are refused", async () => {
  const ok = { "ACTION.md": words("New"), "action.js": says("x") };
  for (const a of [{ folder: "../x", files: ok }, { folder: "a/b", files: ok }, { folder: ".x", files: ok }, { folder: "", files: ok }, { folder: "New", files: { ...ok, "../x.js": "" } }, { folder: "New", files: { ...ok, "x.sh": "" } }, { folder: "New", files: { "action.js": "x" } }, { folder: "New", files: "x" }, { folder: "New" }])
    expect((await call("POST", at("/proposals"), ben, { actions: [{ was: {}, ...a }] })).body.error).toBe("invalid");
  expect((await call("POST", at("/proposals"), ben, { actions: [{ folder: "New", was: {}, files: { ...ok, "big.js": "x".repeat((1 << 20) + 1) } }] })).body.error).toBe("too_large");
  expect((await call("POST", at("/proposals"), ben, change("one"))).body.error).toBe("nothing");
  expect((await call("POST", at("/proposals"), ben, null)).status).toBe(400);
});

test("out of the project, one's proposal is gone too", async () => {
  await propose();
  M.takeOut(BEN, id, BEN);
  expect(P.getProject(id, ANNA)!.proposals).toBe(0);
});

test("the difference of two texts, with what is around", () => {
  const a = Array.from({ length: 20 }, (_, i) => `l${i}`), b = [...a]; b[10] = "new";
  expect(lineDiff(a.join("\n"), b.join("\n"))).toEqual({ plus: 1, minus: 1, lines: [["…", ""], [" ", "l8"], [" ", "l9"], ["-", "l10"], ["+", "new"], [" ", "l11"], [" ", "l12"], ["…", ""]] });
  expect(lineDiff("", "a\nb\n")).toEqual({ plus: 2, minus: 0, lines: [["+", "a"], ["+", "b"]] });
});
