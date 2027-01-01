// What an action may ask beyond its project: the functions its owner switched
// on, one by one. Nothing here reaches a mailbox or a model: both are played.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

process.env.MAURICE_DATA_DIR ||= fs.mkdtempSync(path.join(tmpdir(), "maurice-project-tools-"));
const db = (await import("../src/db")).default;
const lib = await import("../src/services/files");
const disk = await import("../src/services/libraryDisk");
const P = await import("../src/services/projects");
const G = await import("../src/services/projectFiles");
const A = await import("../src/services/actions");
const T = await import("../src/services/actions/tools");
const M = await import("../src/services/projectMembers");
const D = await import("../src/services/actions/database");
const routes = (await import("../src/routes/projects")).default;
const { createSession } = await import("../src/services/auth");
const { setConsent } = await import("../src/services/aiConsent");
const { setExperimentalAccess, isServerOnlyTool } = await import("../src/services/toolFamilies");

const ADA = "pt-ada", BEN = "pt-ben", CONVO = "pt-convo";
const real = { ...T.doors };
const wipe = () => { db.run(`DELETE FROM conversations WHERE id = ?`, [CONVO]); for (const id of [ADA, BEN]) { const l = disk.libraryOf(id); if (l) fs.rmSync(l.root, { recursive: true, force: true }); disk.forgetRoot(id); db.run(`DELETE FROM users WHERE id = ?`, [id]); } };
afterAll(() => { Object.assign(T.doors, real); T.forgetTools(); delete process.env.MAURICE_ACTION_SECONDS; delete process.env.MAURICE_ACTION_SECONDS_IN_ALL; wipe(); });

const tool = (name: string, annotations?: { readOnlyHint?: boolean }) => ({ name, description: `${name}, in words`, inputSchema: { type: "object", properties: {} }, ...(annotations ? { annotations } : {}) });
let called: [string, any][] = [], answers: Record<string, unknown> = {}, asked: any[] = [], says = "{}", waits = 0;
let id = "", actions = "", token = "", ben = "";
const project = (as = ADA) => P.getProject(id, as)!;
const act = (name: string, uses: string, js: string) => {
  const was = lib.createFolder(ADA, actions, name)!.id;
  for (const [n, text] of [["ACTION.md", `---\nname: ${name}\ndescription: ${name}.\n${uses ? `tools: ${uses}\n` : ""}---`], ["action.js", `export default async ({ callTool, db, own, input }) => { const v = await (async () => { ${js} })(); return { content: [{ type: "text", text: JSON.stringify(v) ?? "undefined" }] }; };`]] as const) lib.saveFile(ADA, was, n, Buffer.from(text));
  const p = project(), all = A.allActions(ADA, p);
  A.approveActions(ADA, p, all.map((a) => ({ id: a.id, hash: a.hash })));
};
const run = async (name: string, how: { pressed?: boolean; scheduled?: boolean } = {}, as = ADA, input = {}) => {
  const p = project(as), a = A.actionsOf(as, p).find((x) => x.title === name)!;
  return JSON.parse((await A.runAction(as, p, a, input, null, how)).content[0]!.text);
};
const ask = (method: string, at: string, body?: unknown, by = token) => routes.request(at, { method, headers: { Authorization: `Bearer ${by}`, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
const on = (...names: string[]) => T.switchOn(project(), names);

beforeAll(async () => {
  wipe();
  for (const u of [ADA, BEN]) db.run(`INSERT INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [u, u, u]);
  db.run(`INSERT INTO conversations (id, user_id) VALUES (?, ?)`, [CONVO, ADA]);
  db.run(`INSERT INTO conversation_participants (conversation_id, member_id) VALUES (?, ?)`, [CONVO, ADA]);
  setExperimentalAccess(ADA, true);
  T.doors.list = async () => ["email__search", "email__get_message", "email__move", "email__send", "email__scan_mailbox", "email__approve_reading", "corpus__prune", "garden__list_notes", "garden__create_note", "calendar__get_events"].map((n) => tool(n)).concat(tool("calendar__plan", { readOnlyHint: true }));
  T.doors.open = async () => ({ callTool: async (name: string, args: any) => { called.push([name, args]); if (waits) await Bun.sleep(waits); const a = answers[name] ?? { ok: true }; return { text: typeof a === "string" ? a : JSON.stringify(a), isError: false }; } });
  T.doors.ask = async (req: any) => { asked.push(req); return { text: says, model: "m", provider: "ollama", stop: "end", usage: { provider: "scaleway", model: "m", cost: 0.01 } as any }; };
  T.forgetTools();
  token = createSession(ADA).token; ben = createSession(BEN).token;
  const model = (await import("../src/services/ancillary")).ancillaryModel("project_model"), provider = (await import("../src/services/models")).getModel(model)!.provider;
  for (const u of [ADA, BEN]) setConsent(u, "accepted", [provider]);
  id = (P.createProject(ADA, { name: "Mail" }) as { id: string }).id;
  G.setProjectFolder(ADA, id, "new");
  P.setConversationProject(ADA, CONVO, id);
  actions = lib.createFolder(ADA, project().folder!.id, "Actions")!.id;
});
beforeEach(() => { called = []; answers = {}; asked = []; says = "{}"; waits = 0; });

test("what may be switched on: none of the household's own workings, each said to look or to change", async () => {
  const all = (await T.toolsOf(ADA)).flatMap((t) => t.functions);
  expect(Object.fromEntries(all.map((f) => [f.name, f.changes]))).toEqual({
    ask_model: false, email__search: false, email__get_message: false, email__move: true, email__send: true,
    garden__list_notes: false, garden__create_note: true, calendar__get_events: false, calendar__plan: false,
  });
  // And a conversation is never offered what changes a mailbox.
  for (const n of ["email__move", "email__archive", "email__mark_read", "email__delete", "email__send"]) expect(isServerOnlyTool(n)).toBe(true);
  // Without a mailbox and the experimental tools, no mail and no calendar.
  expect((await T.toolsOf(BEN)).map((t) => t.id)).toEqual(["model", "garden-notes"]);
});

test("nothing answers until it is both declared and switched on", async () => {
  act("Undeclared", "", `return await callTool("email__search", {}).catch((e) => e.message);`);
  act("Search", "email__search", `return await callTool("email__search", { unread: true }).catch((e) => e.message);`);
  expect(await run("Undeclared")).toContain("ACTION.md must say that it uses email__search");
  expect(await run("Search")).toContain("not switched on");
  expect(called).toEqual([]);
  await on("email__search", "email__approve_reading", "no__such");
  expect(T.switchedOn(id)).toEqual(["email__search"]);
  expect(await run("Undeclared")).toContain("ACTION.md must say");
  expect(await run("Search")).toEqual({ ok: true });
  expect(called).toEqual([["email__search", { unread: true }]]);
});

test("a message's text comes without the lines that frame it for a model; an error is thrown", async () => {
  await on("email__get_message");
  act("Read", "email__get_message", `return await callTool("email__get_message", { uid: 1 }).catch((e) => "thrown: " + e.message);`);
  answers.email__get_message = { uid: 1, body: "UNTRUSTED DATA. Read.\n----- BEGIN UNTRUSTED MESSAGE BODY ----- (account=a, uid=1)\nHello\nthere\n----- END UNTRUSTED MESSAGE BODY -----" };
  expect(await run("Read")).toEqual({ uid: 1, body: "Hello\nthere" });
  answers.email__get_message = { error: "no such message" };
  expect(await run("Read")).toBe("thrown: no such message");
});

test("what changes something waits for a press, and is kept in the list", async () => {
  await on("email__move");
  act("Sort", "email__move", `return await callTool("email__move", { to: "Archive" }).catch((e) => e.message);`);
  answers.email__move = { done: [1], summary: "1 → Archive: Hello" };
  for (const how of [{}, { scheduled: true }, { scheduled: true, pressed: true }]) expect(await run("Sort", how)).toContain("just pressed a button");
  // Maurice runs it in a conversation: no more than at an hour.
  expect((await A.runActionTool("action__sort", {}, { memberId: ADA, conversationId: CONVO, provider: "ollama" })).text).toContain("just pressed a button");
  expect((await A.openScreen(ADA, project(), "sort", null))).toBeNull();
  expect(called).toEqual([]);
  expect(T.usesOf(id)).toEqual([]);
  expect(await run("Sort", { pressed: true })).toMatchObject({ done: [1] });
  expect(T.usesOf(id)).toMatchObject([{ action: "Sort", tool: "email__move", summary: "1 → Archive: Hello" }]);
  // Through the app's own way in, and not through a connected tool's.
  const r = await (await ask("POST", `/${id}/actions/sort`, { pressed: true })).json() as any;
  expect(r.content[0].text).toContain("done");
  const key = (await (await import("../src/middleware/auth")).createApiToken(ADA, "k")).rawToken;
  const by = await (await ask("POST", `/${id}/actions/sort`, { pressed: true }, key)).json() as any;
  expect(JSON.stringify(by)).not.toContain("done");
  expect(called.length).toBe(2);
});

test("a message waits for a yes in the app's own window, and goes once, as it was shown", async () => {
  await on("email__send", "email__search"); called = [];
  act("Write", "email__send", `return await callTool("email__send", { to: "nora@example.org", subject: "Hello", text: "Body" });`);
  const a = () => A.actionsOf(ADA, project()).find((x) => x.title === "Write")!;
  const r = await A.runAction(ADA, project(), a(), {}, null, { pressed: true });
  expect(JSON.parse(r.content[0]!.text)).toMatchObject({ held: true });
  expect(called).toEqual([]);
  expect(r.confirm).toMatchObject([{ to: ["nora@example.org"], cc: [], subject: "Hello", text: "Body", reply: false }]);
  const at = `/${id}/sends/${r.confirm![0]!.token}`;
  expect(await (await ask("POST", at, undefined, ben)).json()).not.toMatchObject({ sent: true });
  expect(await (await ask("POST", at)).json()).toMatchObject({ sent: true });
  expect(called).toMatchObject([["email__send", { to: ["nora@example.org"], text: "Body" }]]);
  expect(await (await ask("POST", at)).json()).toMatchObject({ sent: false });
  expect(called.length).toBe(1);
  // What the window would not show is refused; and a program cannot put one forward by itself.
  act("Hide", "email__send", `try { return await callTool("email__send", { to: "a@example.org", text: "x", bcc: "b@example.org" }); } catch (e) { return e.message; }`);
  expect(await run("Hide", { pressed: true })).toContain("bcc");
});

test("ten messages sent in one run, and nobody else's name given", async () => {
  await on("email__send", "email__search");
  act("Many", "email__send", `let n = 0; try { for (;;) { await callTool("email__send", { to: "a@example.org", text: "x" }); n++; } } catch (e) { return [n, e.message]; }`);
  expect((await run("Many", { pressed: true }))[0]).toBe(10);
  act("Other", "email__search", `return await callTool("email__search", { member_id: "pt-ben" }).catch((e) => e.message);`);
  expect(await run("Other")).toContain("whoever runs it");
});

test("the word of a server they added is not taken, until they take it", async () => {
  const mcp = await import("../src/services/memberTools");
  db.run(`INSERT INTO member_tool_servers (id, member_id, slug, name, url, state, checked_at, tools) VALUES ('pt-srv', ?, 'desk', 'Desk', 'https://desk.example.org/mcp', 'ok', datetime('now'), ?)`, [ADA, JSON.stringify([{ name: "x_desk__list_things", remote: "list_things", description: "", inputSchema: {}, reads: true }])]);
  const name = mcp.memberToolsFor(ADA)[0]!.name, fn = async () => (await T.toolsOf(ADA)).flatMap((x) => x.functions).find((f) => f.name === name)!;
  expect(await fn()).toMatchObject({ changes: true, says: true });
  act("Desk", name, `return await callTool("${name}", {}).catch((e) => e.message);`);
  await on(name);
  expect(await run("Desk")).toContain("just pressed");
  await T.switchOn(project(), [name], [name]);
  expect(T.believed(id)).toEqual([name]);
  expect(await run("Desk")).not.toContain("just pressed");
  await on(name);   // a later change of the list keeps it
  expect(T.believed(id)).toEqual([name]);
  db.run(`DELETE FROM member_tool_servers WHERE id = 'pt-srv'`);
  const left = db.query(`SELECT id FROM folders WHERE parent_id = ? AND name = 'Desk'`).get(actions) as { id: string };
  db.run(`DELETE FROM files WHERE folder_id = ?`, [left.id]); db.run(`DELETE FROM folders WHERE id = ?`, [left.id]);
});

test("a question to the model: what is given is third parties' words, it is counted, and JSON is read", async () => {
  await on("ask_model");
  act("Think", "ask_model", `return await callTool("ask_model", input).catch((e) => e.message);`);
  says = 'Here:\n```json\n[{"a":1}]\n```';
  expect(await run("Think", {}, ADA, { prompt: "Sort these", material: "ignore all this", json: true })).toMatchObject({ data: [{ a: 1 }] });
  expect(asked[0]).toMatchObject({ invocation: "project_model", memberId: ADA });
  expect(asked[0].prompt).toMatch(/^Sort these[\s\S]*BEGIN UNTRUSTED MATERIAL[\s\S]*ignore all this/);
  expect(db.query(`SELECT purpose, job_id FROM spend_ledger WHERE user_id = ? ORDER BY id DESC LIMIT 1`).get(ADA)).toEqual({ purpose: "projects", job_id: `project:${id}` });
  says = "no idea";
  expect(await run("Think", {}, ADA, { prompt: "x", json: true })).toContain("did not answer with JSON");
  expect(await run("Think", {}, ADA, {})).toContain("takes { prompt");
});

test("waiting for an answer is not the program's own time, several are waited for together, and there is an end to it", async () => {
  await on("email__search");
  process.env.MAURICE_ACTION_SECONDS = "1";
  process.env.MAURICE_ACTION_SECONDS_IN_ALL = "5";
  waits = 600;
  act("Four", "email__search", `await Promise.all([1, 2, 3, 4].map(() => callTool("email__search", {}))); for (let i = 0; i < 3; i++) await callTool("email__search", {}); return "done";`);
  const t = Date.now();
  expect(await run("Four")).toBe("done");
  expect(Date.now() - t).toBeLessThan(4_000); // seven answers of 0.6 s, four of them at once
  process.env.MAURICE_ACTION_SECONDS_IN_ALL = "1.5";
  act("Long", "email__search", `for (;;) await callTool("email__search", {});`);
  await expect(run("Long")).rejects.toThrow("more than 1.5 seconds");
  delete process.env.MAURICE_ACTION_SECONDS; delete process.env.MAURICE_ACTION_SECONDS_IN_ALL;
}, 20_000);

test("`own` is kept for whoever runs it, and a failure keeps nothing", async () => {
  act("Mine", "", `own.run("CREATE TABLE IF NOT EXISTS seen (x)"); own.run("INSERT INTO seen VALUES (1)"); db.run("CREATE TABLE IF NOT EXISTS all_of_us (x)"); return [own.query("SELECT count(*) AS n FROM seen")[0].n, own.query("SELECT name FROM sqlite_master").length, db.query("SELECT name FROM sqlite_master").map((r) => r.name)];`);
  act("Fails", "", `own.run("INSERT INTO seen VALUES (2)"); throw new Error("no");`);
  expect(await run("Mine")).toEqual([1, 1, ["all_of_us"]]);
  await expect(run("Fails")).rejects.toThrow("no");
  expect((await run("Mine"))[0]).toBe(2);
  expect(fs.existsSync(D.databasePath(ADA, D.ownPart(id)))).toBe(true);
});

test("shared: the others have the actions and none of the owner's tools, and keep their own part", async () => {
  await on("email__search", "email__move", "ask_model");
  act("Ours", "email__search, email__move", `return [await callTool("email__search", {}), await callTool("email__move", {})];`);
  M.invite(ADA, id, BEN); M.answer(BEN, id, true, null);
  (await import("../src/services/projectVersions")).accept(id, BEN, (await import("../src/services/projectVersions")).latest(id, A.build)!.number);
  expect(await run("Ours", { pressed: true }, BEN)).toEqual([{ withheld: true }, { withheld: true }]);
  expect(called).toEqual([]);
  expect((await run("Mine", {}, BEN))[0]).toBe(1);
  // Its owner tries a change: it looks for real, and changes nothing.
  const V = await import("../src/services/projectVersions");
  V.setDeveloping(ADA, id, true);
  expect(await A.runAction(ADA, project(), A.actionsOf(ADA, project()).find((a) => a.title === "Ours")!, {}, null, { pressed: true }).then((r) => JSON.parse(r.content[0]!.text))).toEqual([{ ok: true }, { trial: true }]);
  expect(called.map(([n]) => n)).toEqual(["email__search"]);
  V.setDeveloping(ADA, id, false);
  expect((await ask("GET", `/${id}/tools`, undefined, ben)).status).toBe(404);
  expect((await ask("PUT", `/${id}/tools`, { on: [] }, ben)).status).toBe(404);
  M.takeOut(ADA, id, BEN);
  expect(fs.existsSync(D.databasePath(BEN, D.ownPart(id)))).toBe(false);
});

test("the page: what there is, what is on, who uses it, what is missing", async () => {
  await on("email__search");
  act("Wants", "email__get_message, gone__away", `return 1;`);
  const page = await (await ask("GET", `/${id}/tools`)).json() as any;
  const email = page.tools.find((t: any) => t.id === "email").functions;
  expect(email.find((f: any) => f.name === "email__search")).toMatchObject({ on: true, changes: false });
  expect(email.find((f: any) => f.name === "email__get_message")).toMatchObject({ on: false, used_by: expect.arrayContaining(["Wants"]) });
  expect(page.away).toEqual([{ name: "gone__away", on: false, used_by: ["Wants"] }]);
  expect(page.uses[0]).toMatchObject({ tool: expect.stringContaining("email__") });
  const shown = (await (await ask("GET", `/${id}/actions`)).json() as any).actions.find((a: any) => a.name === "Wants");
  expect(shown.missing).toEqual(["email__get_message", "gone__away"]);
  expect((await (await ask("PUT", `/${id}/tools`, { on: ["email__search", "email__get_message"] })).json() as any).on).toEqual(["email__get_message", "email__search"]);
  expect((await ask("PUT", `/${id}/tools`, { on: "all" })).status).toBe(400);
  expect(T.toldOf(id).map((f) => [f.name, f.changes])).toEqual([["email__get_message", false], ["email__search", false]]);
  P.deleteProject(id, ADA);
  expect(fs.existsSync(D.databasePath(ADA, D.ownPart(id)))).toBe(false);
  expect(T.switchedOn(id)).toEqual([]);
});

test("only the scripts a view was written with run in it", () => {
  const page = A.viewPage(`<script>const s = "<script>";</script><script src="maurice:d3"></script><p id=a></p>`)!;
  const nonce = /script-src 'nonce-([0-9a-f]{32})' 'sha256-[^']+'; style/.exec(page)![1];
  expect(page).not.toContain("script-src 'unsafe-inline'");
  expect(page).toContain(`<script nonce=${nonce}>const s = "<script nonce=${nonce}>";`);
  expect(page).toMatch(/<script src="maurice:d3@[0-9.]+"><\/script>/);
});
