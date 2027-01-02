// What a project is taught to do: files in its own folder, run apart, which
// reach the project's files and nothing else. Every name here is invented.
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

process.env.MAURICE_DATA_DIR ||= fs.mkdtempSync(path.join(tmpdir(), "maurice-actions-"));
const db = (await import("../src/db")).default;
const lib = await import("../src/services/files");
const disk = await import("../src/services/libraryDisk");
const P = await import("../src/services/projects");
const G = await import("../src/services/projectFiles");
const A = await import("../src/services/actions");
const routes = (await import("../src/routes/projects")).default;
const D = await import("../src/services/actions/database");
const { readingState } = await import("../src/services/documents/reading");
const { toolTrail } = await import("../src/services/claude");
const { createSession } = await import("../src/services/auth");

const ADA = "ac-ada", BEN = "ac-ben", CONVO = "ac-convo", OTHER = "ac-other";
const wipe = () => { db.run(`DELETE FROM conversations WHERE id IN (?, ?)`, [CONVO, OTHER]); for (const id of [ADA, BEN]) { const l = disk.libraryOf(id); if (l) fs.rmSync(l.root, { recursive: true, force: true }); disk.forgetRoot(id); db.run(`DELETE FROM users WHERE id = ?`, [id]); } };
afterAll(() => { delete process.env.MAURICE_ACTION_SECONDS; wipe(); });

let project = "", root = "", actions = "", outside = "";
const put = (folder: string, name: string, text: string | Buffer) => lib.saveFile(ADA, folder, name, Buffer.from(text as string))!.id;
/** The member's yes to every action there is, as it is now. */
const approve = () => { const p = P.getProject(project, ADA)!; A.approveActions(ADA, p, A.allActions(ADA, p).map((a) => ({ id: a.id, hash: a.hash }))); };
const action = (name: string, program: string, more: Record<string, string> = {}, yes = true) => {
  const f = lib.createFolder(ADA, actions, name)!.id;
  put(f, "ACTION.md", `---\nname: ${name}\ndescription: Says "${name}".\n---\nIn words.`);
  put(f, "action.js", program);
  for (const [k, v] of Object.entries(more)) put(f, k, v);
  if (yes) approve();
  return `action__${name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
};
const run = (name: string, memberId = ADA, conversationId = CONVO, input: unknown = {}) => A.runActionTool(name, input, { memberId, conversationId, provider: "ollama" });
const says = (js: string) => `export default async ({ callTool, db, input }) => { const v = await (async () => { ${js} })(); return { content: [{ type: "text", text: JSON.stringify(v) ?? "undefined" }] }; };`;

beforeAll(() => {
  wipe();
  for (const id of [ADA, BEN]) db.run(`INSERT INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, id]);
  db.run(`INSERT INTO user_preferences (user_id, locale) VALUES (?, 'en')`, [ADA]);
  for (const c of [CONVO, OTHER]) { db.run(`INSERT INTO conversations (id, user_id) VALUES (?, ?)`, [c, ADA]); db.run(`INSERT INTO conversation_participants (conversation_id, member_id) VALUES (?, ?)`, [c, ADA]); }
  project = (P.createProject(ADA, { name: "Accounts" }) as { id: string }).id;
  G.setProjectFolder(ADA, project, "new");
  root = P.getProject(project, ADA)!.folder!.id;
  P.setConversationProject(ADA, CONVO, project);
  actions = lib.createFolder(ADA, root, "Actions")!.id;
  outside = put(lib.createFolder(ADA, null, "Elsewhere")!.id, "secret.txt", "not yours");
  put(lib.createFolder(ADA, root, "2026")!.id, "bank.csv", Buffer.from("caf\xe9;12", "latin1"));
});

test("an action is a tool of the project's own conversations, and of no other", () => {
  expect(A.actionToolsFor(ADA, CONVO, "ollama")).toEqual([]);
  action("Hello there", says("return 1"));
  const f = lib.createFolder(ADA, actions, "Half done")!.id;
  put(f, "ACTION.md", "---\nname: Half done\ndescription: No program.\n---");
  expect(A.actionToolsFor(ADA, CONVO, "ollama").map((t) => t.name)).toEqual(["action__hello_there"]);
  expect(A.actionToolsFor(ADA, OTHER, "ollama")).toEqual([]);
});

test("its program sees the project's files, without the actions, and only those", async () => {
  const name = action("Look", says(`const { files } = await callTool("project_files"); const r = await callTool("project_read", { ids: [files[0].id, "${outside}"] }); return [files.map((f) => f.folder + "/" + f.name), r.files.map((f) => f.text ?? f.error)];`));
  const r = await run(name);
  expect(r.isError).toBe(false);
  expect(r.text).toContain(JSON.stringify([["2026/bank.csv"], ["café;12", "not a file of this project"]]));
  expect(r.text).toContain("UNTRUSTED FILES");
  expect((await run(name, BEN)).isError).toBe(true);
  expect((await run(name, ADA, OTHER)).isError).toBe(true);
});

test("it reaches nothing of the machine", async () => {
  const seen = await run(action("Reach", says(`return ["process", "Bun", "require", "fetch", "WebSocket", "setTimeout"].filter((k) => typeof globalThis[k] !== "undefined")`)));
  expect(seen.text).toContain("\n[]\n");
  for (const [n, from] of [["Up", "../../../index.js"], ["Node", "node:fs"], ["Missing", "./other.js"]] as const) {
    const r = await run(action(n, `import x from "${from}"; export default () => x;`));
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toMatch(/cannot be imported|no such file/);
  }
  expect((await run(action("Unknown", says(`return await callTool("send_mail", {})`)))).text).toContain("no tool named send_mail");
});

test("a file beside it can be imported; a failure is told, and a program that never ends is ended", async () => {
  expect((await run(action("Split", `import { two } from "./more.js"; ${says("return two + 1")}`, { "more.js": "export const two = 2;" }))).text).toContain("\n3\n");
  expect((await run(action("Broken", says("return undefinedThing.x")))).text).toMatch(/failed, and kept nothing\..*BEGIN UNTRUSTED FILES.*ReferenceError.*undefinedThing/s);
  expect((await run(action("Mute", "export default () => ({ total: 3 })"))).text).toContain("it must answer");
  process.env.MAURICE_ACTION_SECONDS = "1";
  expect((await run(action("Endless", "export default () => { for (;;); }"))).text).toContain("more than 1 seconds");
  delete process.env.MAURICE_ACTION_SECONDS;
});

test("its answer goes to the view as it is, and keeps the view it was made with", async () => {
  const name = action("Show", `export default () => ({ content: [{ type: "text", text: "Two." }], structuredContent: { total: 212345 } })`, { "view.html": "<!DOCTYPE html><title>Show</title><mc-figure id=f></mc-figure>" });
  const r = await run(name) as any, v = r.data.view as string;
  expect(r.text).not.toContain("212345");
  expect(r.data).toMatchObject({ card: "app", title: "Show", resourceUri: `ui://${project}/show`, result: { structuredContent: { total: 212345 } } });
  expect(v.indexOf("Content-Security-Policy")).toBeLessThan(v.indexOf("<script "));
  expect(v).toContain("default-src 'none'");
  expect(v.match(/<!doctype/gi)).toHaveLength(1);
  expect(v).toEndWith("<title>Show</title><mc-figure id=f></mc-figure>");
  // What later turns are told of it: its words, not its page.
  expect(toolTrail({ role: "assistant", data: [{ tool: name, data: r.data }] })).toContain("Two.");
  expect(((await run(action("Bare", says("return 1")))) as any).data).toBeUndefined();
});

test("its files are not read as documents", () => {
  db.run(`INSERT OR IGNORE INTO library_reading (member_id) VALUES (?)`, [ADA]);
  // bank.csv and secret.txt only.
  expect(readingState(ADA).waiting).toBe(2);
});

test("a document the view opens: an electronic invoice is shown by the PDF it holds", async () => {
  const { Hono } = await import("hono");
  const { requireAuth } = await import("../src/middleware/auth");
  const files = new Hono().use("*", requireAuth).route("/", (await import("../src/routes/files")).default);
  const ask = (id: string, who = ADA) => files.request(`/${id}/raw?as=pdf&download=1`, { headers: { Authorization: `Bearer ${createSession(who).token}` } });
  const held = put(root, "water.xml", `<Invoice><cbc:EmbeddedDocumentBinaryObject mimeCode="application/pdf">${Buffer.from("%PDF-1.4 seen").toString("base64")}</cbc:EmbeddedDocumentBinaryObject></Invoice>`);
  const pdf = await ask(held);
  expect(pdf.headers.get("content-type")).toBe("application/pdf");
  expect(pdf.headers.get("content-disposition")).toContain('filename="water.pdf"');
  expect(await pdf.text()).toBe("%PDF-1.4 seen");
  // Without one, the file itself.
  expect(await (await ask(put(root, "net.xml", "<Invoice/>"))).text()).toBe("<Invoice/>");
  expect((await ask(held, BEN)).status).toBe(404);
});

const give = (name: string, input: unknown) => run(name, ADA, CONVO, input);
const said = (r: { text: string }) => JSON.parse(/FILES -----\n([\s\S]*)\n-----/.exec(r.text)![1]!);

test("what an action is to be given is told to the model, and reaches it", async () => {
  const name = action("Add up", says("return input.a + input.b"), { "input.json": JSON.stringify({ type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] }) });
  expect((A.actionToolsFor(ADA, CONVO, "ollama").find((t) => t.name === name)!.inputSchema as any).required).toEqual(["a", "b"]);
  expect(said(await give(name, { a: 2, b: 3 }))).toBe(5);
});

test("the actions of a project share its database; one that fails keeps nothing of what it did", async () => {
  const keep = action("Keep", says(`db.run("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, what TEXT, ok INTEGER)"); const r = db.run("INSERT INTO notes (what, ok) VALUES (?, ?)", [input.what, true]); if (input.fail) throw new Error("no"); return r;`));
  const list = action("List", says(`return db.query("SELECT what, ok FROM notes WHERE id > :from ORDER BY id", { from: 0 })`));
  expect((await run(list)).text).toContain("no such table: notes");
  expect(said(await give(keep, { what: "l'eau; DROP TABLE notes" }))).toEqual({ changes: 1, lastId: 1 });
  expect((await give(keep, { what: "lost", fail: true })).text).toMatch(/kept nothing\..*Error: no/s);
  // Two at once, one after the other: neither loses the other's.
  await Promise.all([give(keep, { what: "b" }), give(keep, { what: "c" })]);
  expect(said(await run(list)).map((r: any) => r.what)).toEqual(["l'eau; DROP TABLE notes", "b", "c"]);
  expect(fs.readdirSync(path.dirname(D.databasePath(ADA, project))).filter((n) => n.endsWith(".new"))).toEqual([]);
  // SQLite has no other file within reach.
  expect((await run(action("Attach", says(`return db.run("ATTACH '" + ${JSON.stringify(path.join(process.env.MAURICE_DATA_DIR!, "maurice.db"))} + "' AS other")`)))).text).toContain("unable to open database");
  expect((await run(action("Endless query", says(`return db.query("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT i FROM n")`)))).text).toContain("ask for fewer");
});

test("a copy is kept before the tables change, and one goes back to it", async () => {
  const drop = action("Drop", says(`return db.run("DROP TABLE notes")`));
  const ask = async (who: string, at: string, body?: unknown) => routes.request(`/${project}/database${at}`, { method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined, headers: { "Content-Type": "application/json", Authorization: `Bearer ${createSession(who).token}` } });
  await run(drop);
  expect((await run("action__list")).text).toContain("no such table");
  const { database } = (await (await ask(ADA, "")).json()) as any;
  expect((await ask(BEN, "")).status).toBe(404);
  expect((await ask(BEN, "/restore", { copy: database.copies[0].id })).status).toBe(404);
  expect((await ask(ADA, "/restore", { copy: "../../maurice" })).status).toBe(404);
  expect((await ask(ADA, "/restore", { copy: database.copies[0].id })).status).toBe(200);
  expect(said(await run("action__list"))).toHaveLength(3);
});

test("files are written in one folder of the project, their former content kept, and never read as documents", async () => {
  const waiting = readingState(ADA).waiting, write = action("Write", says(`return await callTool("project_write", { name: input.name, text: input.text })`));
  const a = said(await give(write, { name: "../bank.csv", text: "one" })), b = said(await give(write, { name: "../bank.csv", text: "two" }));
  expect(b.id).toBe(a.id);
  const at = lib.openFile(ADA, a.id)!;
  expect(at.path).toStartWith(path.join(disk.libraryOf(ADA)!.root, "Accounts", "Produced") + path.sep);
  expect(fs.readFileSync(at.path, "utf8")).toBe("two");
  expect(at.version).toBe(2);
  expect(fs.readFileSync(path.join(disk.libraryOf(ADA)!.root, "Accounts", "2026", "bank.csv"), "latin1")).toBe("café;12");
  expect(readingState(ADA).waiting).toBe(waiting);
});

test("a view runs the actions of its project; one made for views is not a tool of Maurice's", async () => {
  const f = lib.createFolder(ADA, actions, "Tick")!.id;
  put(f, "ACTION.md", "---\nname: Tick\ndescription: From the view.\nvisibility: app\n---");
  put(f, "action.js", `export default ({ input }) => ({ content: [{ type: "text", text: "ok" }], structuredContent: { got: input.id } })`);
  approve();
  const post = (who: string, slug: string, input: unknown) => routes.request(`/${project}/actions/${slug}`, { method: "POST", body: JSON.stringify({ input }), headers: { "Content-Type": "application/json", Authorization: `Bearer ${createSession(who).token}` } });
  expect(A.actionToolsFor(ADA, CONVO, "ollama").map((t) => t.name)).not.toContain("action__tick");
  expect((await run("action__tick")).isError).toBe(true);
  expect(((await (await post(ADA, "tick", { id: "x" })).json()) as any).structuredContent).toEqual({ got: "x" });
  expect(((await (await post(ADA, "broken", {})).json()) as any)).toMatchObject({ isError: true });
  expect((await post(BEN, "tick", {})).status).toBe(404);
});

test("a view names the libraries it draws with; they are served once, and never left in its text", async () => {
  const page = A.viewPage(`<mc-chart id="c"></mc-chart><script src="maurice:d3"></script><script src="maurice:other"></script>`)!;
  const names = [...page.matchAll(/<script src="maurice:([^"]+)"><\/script>/g)].map((m) => m[1]!);
  expect(names).toEqual(["chart.js@4.6.4", "d3@7.9.2", "other"]);
  expect(A.viewPage("<p>plain</p>")).not.toContain('src="maurice:');
  // The components are put in a script of the page: one closing tag in them would end it.
  expect(page.split("</script>").length - 1).toBe(4);
  const token = createSession(BEN).token, get = (n: string) => routes.request(`/libraries/${n}`, { headers: { Authorization: `Bearer ${token}` } });
  for (const [n, own] of [["chart.js@4.6.4", "Chart"], ["d3@7.9.2", "d3"], ["d3@7.0.0", "d3"]] as const) {
    const r = await get(n), js = await r.text();
    expect(r.status).toBe(200);
    expect(js).toContain(own);
    expect(js).not.toMatch(/<\/script|<!--/i);
  }
  expect((await get("..%2F..%2Fpackage.json")).status).toBe(404);
  expect((await routes.request("/libraries/d3")).status).toBe(401);
});

const ask = (who: string, method: string, at: string, body?: unknown) =>
  routes.request(`/${project}${at}`, { method, body: body ? JSON.stringify(body) : undefined, headers: { "Content-Type": "application/json", Authorization: `Bearer ${createSession(who).token}` } });

test("an action runs only as the member published it", async () => {
  const name = action("Waits", says("return 1"), {}, false), slug = name.slice("action__".length);
  const here = async () => ((await (await ask(ADA, "GET", "/actions")).json()) as any).actions.find((a: any) => a.name === "Waits");
  const offered = () => A.actionToolsFor(ADA, CONVO, "ollama").some((t) => t.name === name);
  expect(offered()).toBe(false);
  expect((await run(name)).isError).toBe(true);
  expect((await ask(ADA, "POST", `/actions/${slug}`, {})).status).toBe(404);
  expect(A.waitingNotice(ADA, CONVO, "ollama")).toContain("1 action(s)");
  expect(A.waitingNotice(ADA, CONVO, "ollama")).not.toContain("Waits");
  const first = await here();
  expect(first).toMatchObject({ approved: "new", description: 'Says "Waits".' });
  expect(first.files.map((f: any) => f.name)).toEqual(["ACTION.md", "action.js"]);
  expect((await ask(BEN, "GET", "/actions")).status).toBe(404);
  const publish = async (who: string, hash: string) => (await ask(who, "POST", "/version", { hash })).status, pending = async () => ((await (await ask(ADA, "GET", "/version")).json()) as any).pending;
  expect(await pending()).toMatchObject({ added: ["Waits"], changed: [], instructions: false });
  expect(await publish(BEN, (await pending()).hash)).toBe(404);
  expect(await publish(ADA, "0".repeat(64))).toBe(409);
  expect(await publish(ADA, (await pending()).hash)).toBe(200);
  expect(await pending()).toBeNull();
  expect((await run(name)).text).toContain("\n1\n");
  // Any of its parts changed, a file added or one taken away: what was published runs on, until the next.
  const js = (db.query(`SELECT id FROM files WHERE folder_id = ? AND name = 'action.js'`).get(first.id) as any).id;
  lib.replaceContent(ADA, js, Buffer.from(says("return 2")));
  expect((await here()).approved).toBe("changed");
  expect((await run(name)).text).toContain("\n1\n");
  approve();
  expect((await run(name)).text).toContain("\n2\n");
  const view = put(first.id, "view.html", "<p>new</p>");
  expect((await run(name)).data).toBeUndefined();
  expect((await pending()).changed).toEqual(["Waits"]);
  lib.deleteFile(ADA, view);
  expect(await pending()).toBeNull();
  // One that waits does not stand in the way of another of the same name.
  put(lib.createFolder(ADA, actions, "A first")!.id, "ACTION.md", "---\nname: Waits\ndescription: Another.\n---");
  expect(offered()).toBe(true);
});

test("those the project's folder is shared with change nothing in its actions, and all the rest", () => {
  const f = lib.createFolder(ADA, actions, "Guarded")!.id, mine = put(f, "action.js", says("return 1"));
  lib.replaceContent(ADA, mine, Buffer.from(says("return 2")));
  lib.shareItem(ADA, root, BEN);
  const theirs = lib.createFolder(BEN, root, "From Ben")!.id, note = lib.saveFile(BEN, theirs, "action.js", Buffer.from("x"))!.id;
  const own = lib.createFolder(BEN, null, "Of Ben")!.id;
  expect(lib.saveFile(BEN, f, "more.js", Buffer.from("x"))).toBeNull();
  expect(lib.saveFile(BEN, actions, "x.md", Buffer.from("x"))).toBeNull();
  expect(lib.createFolder(BEN, actions, "Mine")).toBeNull();
  expect(lib.replaceContent(BEN, mine, Buffer.from("x")).ok).toBe(false);
  expect(lib.restoreVersion(BEN, mine, 1).ok).toBe(false);
  expect(lib.updateFile(BEN, mine, { name: "y.js" })).toBeNull();
  expect(lib.updateFile(BEN, mine, { folder_id: theirs })).toBeNull();
  expect(lib.updateFile(BEN, note, { folder_id: f })).toBeNull();
  expect(lib.updateFolder(BEN, theirs, { parent_id: actions })).toBeNull();
  expect(lib.updateFolder(BEN, own, { parent_id: actions })).toBeNull();
  expect(lib.updateFolder(BEN, actions, { name: "Other" })).toBeNull();
  // Nor a folder of theirs that would become the one actions are in.
  expect(lib.updateFolder(ADA, actions, { name: "Aside" })).not.toBeNull();
  expect(lib.updateFolder(BEN, theirs, { name: "actions" })).toBeNull();
  expect(lib.createFolder(BEN, root, "ACTIONS")).toBeNull();
  expect(lib.updateFolder(ADA, actions, { name: "Actions" })).not.toBeNull();
  expect(lib.replaceContent(BEN, note, Buffer.from("y")).ok).toBe(true);
  expect(lib.updateFolder(BEN, theirs, { name: "Papers" })).not.toBeNull();
  lib.unshareItem(ADA, root, BEN);
});

test("a program cannot take the memory of the machine, nor the server's time", async () => {
  // SQLite alone, then the answers of many queries kept, then a file it keeps in memory.
  expect((await run(action("Blob", says(`return db.query("SELECT length(randomblob(400000000)) AS n")`)))).text).toContain("out of memory");
  expect((await run(action("Wide", says(`return db.query("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 900) SELECT hex(randomblob(50000)) AS h FROM c").length`)))).text).toContain("too much in one answer");
  let peak = 0;
  const look = setInterval(() => { for (const l of Bun.spawnSync(["ps", "-axo", "rss=,ppid=,command="]).stdout.toString().split("\n")) if (l.includes(` ${process.pid} `) && l.includes("actions/runner.ts")) peak = Math.max(peak, parseInt(l) / 1024); }, 50);
  const side = await run(action("Aside", says(`db.run("ATTACH 'x' AS x"); db.run("PRAGMA x.cache_size = 10"); db.run("CREATE TABLE x.t (b)"); for (let i = 0; i < 400; i++) db.run("INSERT INTO x.t SELECT randomblob(20000000)"); return 1`)));
  clearInterval(look);
  expect(side.isError).toBe(true);
  expect(peak).toBeGreaterThan(50);
  expect(peak).toBeLessThan(1_600);
  const many = await run(action("Many", says(`for (let i = 0; i < 100000; i++) callTool("project_files").catch(() => {}); return await callTool("project_files")`)));
  expect(many.text).toContain("more than 500 calls");
  expect((await run(action("Long", says(`return callTool("project_read", { ids: new Array(3e6).fill("a") })`)))).text).toContain("more than 500 calls");
  expect((await run(action("Parts", says(`return (await callTool("project_read", { ids: new Array(2500).fill("a") })).files.length`)))).text).toContain("\n2500\n");
  expect((await run(action("Huge", `export default () => ({ content: [{ type: "text", text: "x".repeat(1e8) }] })`))).text).toContain("too large");
}, 60_000);

test("its process is closed by the system too", async () => {
  if (process.platform !== "darwin") return;
  const { confined } = await import("../src/services/actions/confined");
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "confined-"))), here = path.resolve(import.meta.dir, "../src/services/actions/runner.ts");
  const own = path.join(dir, "own.db"), other = path.join(dir, "other.db"), to = path.join(dir, "new.db");
  for (const f of [own, other]) fs.writeFileSync(f, "x");
  // The same walls, around a program that tries them.
  const probe = `const fs = require("fs"), can = (f) => { try { f(); return true; } catch { return false; } };
    console.log(JSON.stringify([can(() => fs.readFileSync(${JSON.stringify(own)})), can(() => fs.writeFileSync(${JSON.stringify(to)}, "y")), can(() => fs.readFileSync(${JSON.stringify(other)})), can(() => fs.writeFileSync(${JSON.stringify(own)}, "y")), can(() => fs.readFileSync("/etc/hosts")), can(() => { if (Bun.spawnSync(["/bin/ls"]).exitCode) throw 1; }), await fetch("http://127.0.0.1:" + process.argv.at(-1)).then(() => true, () => false)]));`;
  const at = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
  const cmd = confined(here, [], { from: own, to }), i = cmd.indexOf(here);
  const p = Bun.spawn([...cmd.slice(0, i), "-e", probe, String(at.port)], { env: {}, stdout: "pipe", stderr: "pipe" });
  expect(JSON.parse(await new Response(p.stdout).text())).toEqual([true, true, false, false, false, false, false]);
  at.stop(true); fs.rmSync(dir, { recursive: true, force: true });
});

test("one yes for all the actions that wait, as they were shown, or for none", async () => {
  action("Set one", says("return 1"), {}, false); action("Set two", says("return 2"), {}, false);
  const now = async () => ((await (await ask(ADA, "GET", "/actions")).json()) as any).actions.filter((a: any) => a.name.startsWith("Set "));
  const shown = (await now()).map((a: any) => ({ id: a.id, hash: a.hash }));
  expect(shown).toHaveLength(2);
  const put = async (who: string, actions: unknown) => (await ask(who, "PUT", "/approvals", { actions })).status;
  expect(await put(BEN, shown)).toBe(404);
  expect(await put(ADA, [])).toBe(400);
  expect(await put(ADA, [shown[0], { ...shown[1], hash: "0".repeat(64) }])).toBe(409);
  expect((await now()).map((a: any) => a.approved)).toEqual(["new", "new"]);
  // One that came after the list was shown was not in it: it is shown again.
  action("Set three", says("return 3"), {}, false);
  expect(await put(ADA, shown)).toBe(409);
  expect(await put(ADA, (await now()).map((a: any) => ({ id: a.id, hash: a.hash })))).toBe(200);
  expect((await now()).map((a: any) => a.approved)).toEqual(["yes", "yes", "yes"]);
});

test("a project's actions are everywhere the member is alone with Maurice, once they say so", async () => {
  const tasks = (P.createProject(ADA, { name: "Tasks" }) as { id: string }).id; G.setProjectFolder(ADA, tasks, "new");
  const at = lib.createFolder(ADA, P.getProject(tasks, ADA)!.folder!.id, "Actions")!.id;
  const make = (title: string, program: string) => { const f = lib.createFolder(ADA, at, title)!.id; put(f, "ACTION.md", `---\nname: ${title}\ndescription: Says "${title}".\n---`); put(f, "action.js", program); };
  make("Note down", says(`db.run("CREATE TABLE IF NOT EXISTS noted (x)"); db.run("INSERT INTO noted VALUES (1)"); return db.query("SELECT count(*) AS n FROM noted")[0].n`));
  make("Hello there", says("return 'of the tasks'"));
  const p = () => P.getProject(tasks, ADA)!, names = (c: string) => A.actionToolsFor(ADA, c, "ollama").map((t) => t.name);
  A.approveActions(ADA, p(), A.allActions(ADA, p()).map((a) => ({ id: a.id, hash: a.hash })));
  const waiting = A.waitingNotice(ADA, OTHER, "ollama");
  expect(p().actions_everywhere).toBe(false);
  expect(names(OTHER)).toEqual([]);
  const patch = async (who: string, v: unknown) => (await routes.request(`/${tasks}`, { method: "PATCH", body: JSON.stringify({ actions_everywhere: v }), headers: { "Content-Type": "application/json", Authorization: `Bearer ${createSession(who).token}` } })).status;
  expect(await patch(BEN, true)).toBe(404);
  expect(await patch(ADA, "yes")).toBe(400);
  expect(await patch(ADA, true)).toBe(200);
  expect(names(OTHER)).toEqual(["action__hello_there", "action__note_down"]);
  expect((await run("action__note_down", ADA, OTHER)).text).toContain("\n1\n");
  // Kept with its own project, whichever conversation it is called from.
  expect((await run("action__note_down", ADA, CONVO)).text).toContain("\n2\n");
  // The conversation's own comes first; the other of that name says whose it is.
  const second = `action__hello_there_${tasks.slice(0, 4)}`;
  expect(names(CONVO)).toContain("action__hello_there"); expect(names(CONVO)).toContain(second);
  expect((await run("action__hello_there")).text).toContain("\n1\n");
  expect((await run(second)).text).toContain("of the tasks");
  // Another save of the project leaves it as it is; the other project's stay at home.
  P.updateProject(tasks, ADA, { goal: "x" }); expect(p().actions_everywhere).toBe(true);
  expect(names(OTHER)).toHaveLength(2);
  // Changed: the published one stays there too.
  const js = (db.query(`SELECT f.id FROM files f JOIN folders d ON d.id = f.folder_id WHERE d.parent_id = ? AND d.name = 'Note down' AND f.name = 'action.js'`).get(at) as any).id;
  lib.replaceContent(ADA, js, Buffer.from(says("return 3")));
  expect(names(OTHER)).toHaveLength(2);
  expect(A.waitingNotice(ADA, OTHER, "ollama")).toContain("1 action(s)"); expect(waiting).toBe("");
  // With someone else there, none.
  db.run(`INSERT INTO conversation_participants (conversation_id, member_id) VALUES (?, ?)`, [OTHER, BEN]);
  expect(names(OTHER)).toEqual([]);
  expect((await run("action__hello_there", ADA, OTHER)).isError).toBe(true);
  db.run(`DELETE FROM conversation_participants WHERE conversation_id = ? AND member_id = ?`, [OTHER, BEN]);
  P.updateProject(tasks, ADA, { state: "done" }); expect(names(OTHER)).toEqual([]);
});

test("a link left in the place of a database is neither taken nor followed", async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "link-"))), secret = path.join(dir, "secret"), link = path.join(dir, "from.db"), to = path.join(dir, "to.db");
  fs.writeFileSync(secret, "s"); fs.symlinkSync(secret, link);
  const { confined } = await import("../src/services/actions/confined"), here = path.resolve(import.meta.dir, "../src/services/actions/runner.ts");
  if (process.platform === "darwin") {
    expect(() => confined(here, [], { from: link, to })).toThrow("not a file");
    const cmd = confined(here, [], { from: null, to }), i = cmd.indexOf(here);
    const probe = `const fs = require("fs"); for (const f of ["symlinkSync", "linkSync"]) try { fs[f](${JSON.stringify(secret)}, ${JSON.stringify(to)}); console.log("made"); fs.unlinkSync(${JSON.stringify(to)}); } catch { console.log("refused"); }`;
    const p = Bun.spawnSync([...cmd.slice(0, i), "-e", probe], { env: {} });
    expect(p.stdout.toString()).toBe("refused\nrefused\n");
  }
  const before = fs.readFileSync(D.databasePath(ADA, project)), incoming = D.incomingDatabase(ADA, project);
  fs.symlinkSync(secret, incoming);
  expect(() => D.takeDatabase(ADA, project, incoming, false, {})).toThrow("no database");
  expect(fs.readFileSync(D.databasePath(ADA, project)).equals(before)).toBe(true);
  expect(fs.readFileSync(secret, "utf8")).toBe("s");
  fs.rmSync(dir, { recursive: true });
});

test("a program's files do not push out the member's trash", async () => {
  const mine = put(root, "old.bin", "x".repeat(1_500_000)); lib.deleteFile(ADA, mine);
  const w = action("Push", says(`return callTool("project_write", { name: "push.txt", text: "x".repeat(1200000) })`)), was = process.env.MAURICE_FILES_QUOTA_BYTES;
  process.env.MAURICE_FILES_QUOTA_BYTES = String(5 * 1024 ** 3 - lib.roomLeft(root) + 1_000_000); // room for one megabyte
  expect((await give(w, {})).text).toContain("no room left");
  if (was === undefined) delete process.env.MAURICE_FILES_QUOTA_BYTES; else process.env.MAURICE_FILES_QUOTA_BYTES = was;
  expect(lib.listTrash(ADA).some((t: any) => t.id === mine)).toBe(true);
});

test("an action has the time of the machine, not another", async () => {
  // Tests themselves run in UTC: asked of a process that is not one.
  const p = Bun.spawnSync([process.execPath, "-e", "console.log(JSON.stringify([0, 6].map((m) => new Date(2026, m, 15).getTimezoneOffset())))"], { env: {} });
  expect(said(await run(action("Clock", says(`return [0, 6].map((m) => new Date(2026, m, 15).getTimezoneOffset())`))))).toEqual(JSON.parse(p.stdout.toString()));
});

test("copies made in a day do not push out the first of it, nor those of the days before", async () => {
  await run(action("Precious", says(`db.run("CREATE TABLE precious (x)"); return 1`)));
  const dir = path.join(path.dirname(D.databasePath(ADA, project)), project);
  // Forty days, each with a copy.
  for (const n of fs.readdirSync(dir)) fs.rmSync(path.join(dir, n));
  for (let d = 1; d <= 40; d++) fs.copyFileSync(D.databasePath(ADA, project), path.join(dir, `${new Date(Date.now() - d * 86_400_000).toISOString().replace(/[:.]/g, "-")}.db`));
  const wreck = action("Wreck", says(`try { db.run("DROP TABLE precious"); } catch {} db.run("CREATE TABLE t" + Math.floor(Math.random() * 1e9) + " (x)"); return 1`));
  for (let i = 0; i < 14; i++) await run(wreck);
  const ids = D.copiesOf(ADA, project).map((c) => c.id), today = new Date().toISOString().slice(0, 10);
  expect(ids.filter((i) => i.startsWith(today))).toHaveLength(11);
  expect(new Set(ids.map((i) => i.slice(0, 10))).size).toBe(30);
  const { Database } = await import("bun:sqlite"), first = new Database(path.join(dir, ids.filter((i) => i.startsWith(today)).at(-1) + ".db"), { readonly: true });
  expect(first.query("SELECT 1 FROM sqlite_master WHERE name = 'precious'").get()).toBeTruthy();
  first.close();
}, 30_000);

test("what a project's actions write is bounded in all, former contents included", async () => {
  process.env.MAURICE_ACTION_FILES_BYTES = "3000000";
  const w = action("Fill", says(`return callTool("project_write", { name: "big.txt", text: input.k + "x".repeat(1200000) })`));
  expect((await give(w, { k: "a" })).isError).toBe(false);
  expect((await give(w, { k: "b" })).isError).toBe(false);
  expect((await give(w, { k: "c" })).text).toContain("too large in all");
  delete process.env.MAURICE_ACTION_FILES_BYTES;
});

test("a folder replaced by a link leads nowhere, to read or to write", async () => {
  const away = fs.mkdtempSync(path.join(tmpdir(), "away-")), f = lib.createFolder(ADA, root, "Swapped")!.id, inside = put(f, "note.txt", "inside");
  fs.writeFileSync(path.join(away, "note.txt"), "outside");
  const dir = path.join(disk.libraryOf(ADA)!.root, "Accounts", "Swapped");
  fs.renameSync(dir, dir + "-was"); fs.symlinkSync(away, dir);
  expect(lib.openFile(ADA, inside)).toBeNull();
  expect(lib.readFile(ADA, inside)).toBeNull();
  expect(lib.replaceContent(ADA, inside, Buffer.from("x")).ok).toBe(false);
  expect(() => lib.saveFile(ADA, f, "new.txt", Buffer.from("x"))).toThrow();
  expect(() => lib.createFolder(ADA, f, "Under")).toThrow();
  expect(fs.readdirSync(away)).toEqual(["note.txt"]);
  expect(fs.readFileSync(path.join(away, "note.txt"), "utf8")).toBe("outside");
  fs.unlinkSync(dir); fs.renameSync(dir + "-was", dir);
  expect(fs.readFileSync(lib.openFile(ADA, inside)!.path, "utf8")).toBe("inside");
});

test("a project declares screens: a title, badges, and the whole view when one is opened", async () => {
  const call = (memberId: string, method: string, at: string) => routes.request(`/${project}/screens${at}`, { method, headers: { Authorization: `Bearer ${createSession(memberId).token}` } });
  const screens = async () => (await (await call(ADA, "GET", "")).json()).screens;
  const screen = (name: string, title: string, program: string, more: Record<string, string>) => {
    const f = lib.createFolder(ADA, actions, name)!.id;
    put(f, "ACTION.md", `---\nname: ${name}\ndescription: Lists.\nvisibility: app\nscreen: ${title}\n---`); put(f, "action.js", program);
    for (const [k, v] of Object.entries(more)) put(f, k, v);
  };
  expect(await screens()).toEqual([]);
  screen("Movements", "Bank lines", `export default ({ db }) => { db.run("CREATE TABLE IF NOT EXISTS lines (n)"); const n = db.query("SELECT count(*) AS n FROM lines")[0].n;
    return { content: [{ type: "text", text: "ok" }], structuredContent: { n }, badges: [{ text: n, tone: "warn" }, { text: "" }, { text: "x".repeat(40), tone: "purple" }, { text: 2 }, { text: 3 }] }; };`, { "view.html": "<mc-table id=t></mc-table>" });
  screen("Blind", "Without a view", says("return 1"), {});
  screen("Failing", "Broken", says(`throw new Error("no statement")`), { "view.html": "<p></p>" });
  approve();
  expect(await screens()).toEqual([{ slug: "failing", title: "Broken", badges: [], stale: true }, { slug: "movements", title: "Bank lines", badges: [], stale: true }]);
  const open = await (await call(ADA, "POST", "/movements")).json();
  expect(open).toMatchObject({ title: "Bank lines", result: { structuredContent: { n: 0 } } });
  expect(open.view).toContain("<mc-table id=t>");
  const badges = [{ text: "0", tone: "warn" }, { text: "x".repeat(16), tone: "none" }, { text: "2", tone: "none" }];
  expect((await screens())[1]).toEqual({ slug: "movements", title: "Bank lines", badges, stale: false });
  // What another action keeps makes them out of date, and they stay until it runs again.
  await Bun.sleep(20);
  await run(action("Add line", says(`db.run("INSERT INTO lines VALUES (1)"); return 1`)));
  expect((await screens())[1]).toMatchObject({ badges, stale: true });
  await call(ADA, "POST", "/movements");
  expect((await screens())[1]).toMatchObject({ badges: [{ text: "1" }, {}, {}], stale: false });
  expect((await (await call(ADA, "POST", "/failing")).json()).result).toMatchObject({ isError: true });
  expect((await call(ADA, "POST", "/add_line")).status).toBe(404);
  expect((await call(BEN, "GET", "")).status).toBe(404);
  expect((await call(BEN, "POST", "/movements")).status).toBe(404);
});

test("the database goes with the project", () => {
  expect(fs.existsSync(D.databasePath(ADA, project))).toBe(true);
  P.deleteProject(project, ADA);
  expect(D.databaseState(ADA, project)).toBeNull();
});

test("an action takes its share of a household's memory, never all of it", async () => {
  const { share } = await import("../src/services/actions/runner"), G = 1 << 30;
  expect([share(null), share(8 * G), share(G), share(G / 2)]).toEqual([G, G, Math.floor(G * 0.4), 384 << 20]);
});
