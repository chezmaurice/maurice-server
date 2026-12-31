// Requests asked again by themselves in a project. Every name here is invented.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";

const db = (await import("../src/db")).default;
const P = await import("../src/services/projects");
const C = await import("../src/services/conversations");
const R = await import("../src/services/projectRequests");
const T = await import("../src/services/turns");
const { onlyReads } = await import("../src/services/claude");
const routes = (await import("../src/routes/projects")).default;
const { createSession } = await import("../src/services/auth");

const ADA = "rq-ada", BEN = "rq-ben";
const wipe = () => { for (const id of [ADA, BEN]) db.run(`DELETE FROM users WHERE id = ?`, [id]); };
let project = "", now = new Date(2027, 0, 4, 7, 0), says: any[] = [], told: any[] = [], heard: any[] = [], during: (() => void) | null = null;
const deps = {
  now: () => now,
  push: (id: string, p: any) => { told.push({ id, ...p }); },
  ask: async function* (conversationId: string, name: string, _p: any, memberId: string, _s: AbortSignal, alone: string) {
    heard.push({ conversationId, name, memberId, alone, thread: C.getMessages(conversationId).map((m) => m.content) });
    during?.();
    for (const e of says) yield e;
  },
} as any;
const text = (...parts: string[]) => parts.map((text) => ({ type: "text_delta", text }));
const at = (d: number, h: number, m = 0) => { now = new Date(2027, 0, d, h, m); };
const call = async (who: string, method: string, path: string, body?: unknown) => { const r = await routes.request(`/${project}/requests${path}`, { method, headers: { Authorization: `Bearer ${createSession(who).token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: r.status, json: (await r.json()) as any }; };
const add = (over: any = {}) => R.saveRequest(project, ADA, null, { text: "Sum up where this stands", plan: { every: "day", days: [], at: "08:00" }, on: true, origin: "https://home.test", ...over }, now)!;
const now1 = (id: string) => R.requestsOf(project, ADA).find((r) => r.id === id)!;
const listed = (id: string) => C.listConversations(ADA).find((c) => c.id === id);

beforeAll(() => {
  wipe();
  for (const id of [ADA, BEN]) db.run(`INSERT INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, id]);
  db.run(`INSERT INTO user_preferences (user_id, locale) VALUES (?, 'en')`, [ADA]);
});
beforeEach(() => {
  db.run(`DELETE FROM projects WHERE member_id = ?`, [ADA]); db.run(`DELETE FROM conversations WHERE user_id = ?`, [ADA]); T._resetTurns();
  project = (P.createProject(ADA, { name: "House" }) as { id: string }).id;
  at(4, 7); says = text("Two things ", "are left."); told = []; heard = []; during = null;
});
afterAll(() => { T._resetTurns(); wipe(); });

test("over the API: each their own, and nobody else's", async () => {
  const body = { text: " Sum up ", every: "week", days: [5], at: "17:00", on: true };
  const made = await call(ADA, "POST", "", body);
  expect(made.json).toMatchObject({ text: "Sum up", plan: { every: "week", days: [5], at: "17:00" }, on: true, paused: false, last_at: null, conversation_id: null });
  expect(made.json.next_at).toBeTruthy();
  for (const no of [{ ...body, text: " " }, { ...body, text: "x".repeat(2001) }, { ...body, days: [] }, { ...body, on: 1 }]) expect((await call(ADA, "POST", "", no)).status).toBe(400);
  const off = await call(ADA, "PUT", `/${made.json.id}`, { ...body, on: false });
  expect(off.json).toMatchObject({ on: false, next_at: null });
  for (const [m, p, b] of [["GET", "", undefined], ["POST", "", body], ["PUT", `/${made.json.id}`, body], ["DELETE", `/${made.json.id}`, undefined], ["POST", `/${made.json.id}/run`, undefined]] as const) expect((await call(BEN, m, p, b)).status).toBe(404);
  expect((await call(ADA, "GET", "")).json.requests.length).toBe(1);
  for (let i = 1; i < R.MOST; i++) add();
  expect((await call(ADA, "POST", "", body)).status).toBe(409);
  expect((await call(ADA, "DELETE", `/${made.json.id}`)).status).toBe(200);
});

test("asked at its hour, once, in a conversation of the project, and told", async () => {
  const { id } = add();
  expect(await R.askDue(deps)).toBe(0);
  at(6, 12); // The machine was off for two days.
  expect(await R.askDue(deps)).toBe(1);
  expect(await R.askDue(deps)).toBe(0);
  const r = now1(id), convo = C.getConversation(r.conversation_id!, ADA)!;
  expect(r).toMatchObject({ last_ok: true, last_said: "Two things are left.", next_at: new Date(2027, 0, 7, 8).toISOString() });
  expect(convo).toMatchObject({ project_id: project, title: "Sum up where this stands" });
  expect(C.getMessages(convo.id).map((m) => [m.role, m.content])).toEqual([["user", "Sum up where this stands"], ["assistant", "Two things are left."]]);
  expect(heard[0]).toMatchObject({ memberId: ADA, thread: ["Sum up where this stands"] });
  expect(heard[0].alone).toContain("not there");
  expect(told).toEqual([{ id: ADA, title: "Sum up where this stands", body: "Maurice: Two things are left.", conversationId: convo.id }]);
  // Unread until it is opened.
  expect(listed(convo.id)!.unread).toBe(true); expect(C.unreadRoomCount(ADA)).toBe(1);
  C.markConversationRead(ADA, convo.id);
  expect(listed(convo.id)!.unread).toBe(false); expect(C.unreadRoomCount(ADA)).toBe(0);
  // The next one follows in the same conversation.
  at(7, 8); await R.askDue(deps);
  expect(now1(id).conversation_id).toBe(convo.id); expect(C.getMessages(convo.id).length).toBe(4);
});

test("nothing to say leaves no trace, and rings nowhere", async () => {
  const { id } = add(); says = text(" [noth", "ing]\n"); at(4, 8);
  let shown = ""; during = () => { const s = T.subscribe(heard.at(-1).conversationId)!; void (async () => { for await (const e of s.events) if (e.type === "text_delta") shown += e.text; })(); };
  await R.askDue(deps); await Bun.sleep(5);
  expect(now1(id)).toMatchObject({ last_ok: true, last_said: "", conversation_id: null });
  expect(told).toEqual([]); expect(shown).toBe(""); expect(C.listConversations(ADA)).toEqual([]);
  // With something already there, that stays as it was.
  says = text("[no", "te] one"); during = null; at(5, 8); await R.askDue(deps);
  const c = now1(id).conversation_id!; expect(C.getMessages(c).at(-1)!.content).toBe("[note] one");
  const was = C.getConversation(c, ADA)!.updated_at;
  says = text("[nothing]"); at(6, 8); await R.askDue(deps);
  expect(C.getMessages(c).length).toBe(2); expect(C.getConversation(c, ADA)!.updated_at).toBe(was); expect(told.length).toBe(1);
});

test("a failure is tried again once, then told once, until it works again", async () => {
  const { id } = add(); says = [...text("Half"), { type: "error", message: "the provider is away" }];
  at(4, 8); await R.askDue(deps);
  expect(told).toEqual([]); expect(C.listConversations(ADA)).toEqual([]);
  expect(now1(id)).toMatchObject({ last_ok: false, last_said: "the provider is away", next_at: new Date(2027, 0, 4, 8, 15).toISOString() });
  at(4, 8, 15); await R.askDue(deps);
  expect(told).toEqual([{ id: ADA, title: "Sum up where this stands", body: "Maurice could not answer", project }]);
  expect(now1(id).next_at).toBe(new Date(2027, 0, 5, 8).toISOString());
  at(5, 8); await R.askDue(deps);
  expect(told.length).toBe(1); expect(now1(id).next_at).toBe(new Date(2027, 0, 6, 8).toISOString());
  says = text("Back."); at(6, 8); await R.askDue(deps); expect(told.length).toBe(2);
  says = [{ type: "error", message: "x" }]; at(7, 8); await R.askDue(deps); says = text("Second time."); at(7, 8, 15); await R.askDue(deps);
  expect(told.at(-1).body).toBe("Maurice: Second time."); expect(now1(id).next_at).toBe(new Date(2027, 0, 8, 8).toISOString());
});

test("it stops when nobody opens the answers", async () => {
  const { id } = add();
  for (let d = 4; d < 9; d++) { at(d, 8); await R.askDue(deps); }
  expect(now1(id)).toMatchObject({ on: false, paused: true, next_at: null });
  expect(told.length).toBe(5); expect(told.at(-1).body).toContain("not opened");
  at(9, 8); expect(await R.askDue(deps)).toBe(0);
  R.saveRequest(project, ADA, id, { text: "Again", plan: { every: "day", days: [], at: "08:00" }, on: true, origin: "" }, now);
  expect(now1(id)).toMatchObject({ on: true, paused: false, text: "Again" });
});

test("a new conversation when the former one is gone, shared, moved or long", async () => {
  const { id } = add(); let day = 4;
  const run = async () => { at(day++, 8); await R.askDue(deps); const c = now1(id).conversation_id!; C.markConversationRead(ADA, c); return c; };
  const one = await run(); C.deleteConversation(one, ADA); expect(now1(id).conversation_id).toBeNull();
  const two = await run(); expect(two).not.toBe(one); C.addParticipant(two, BEN);
  const three = await run(); expect(three).not.toBe(two); P.setConversationProject(ADA, three, null);
  const four = await run(); expect(four).not.toBe(three); db.run(`UPDATE project_requests SET runs = 30 WHERE id = ?`, [id]);
  expect(await run()).not.toBe(four);
});

test("tried by hand: seen at once, the hour unmoved, no push", async () => {
  const { id, next_at } = add(); says = text("[nothing]");
  const run = R.askNow(project, ADA, id, deps) as { conversation_id: string; done: Promise<void> };
  expect(C.getMessages(run.conversation_id).length).toBe(1);
  expect(R.askNow(project, ADA, id, deps)).toBe("busy");
  await run.done;
  expect(C.getMessages(run.conversation_id).at(-1)!.content).toBe("Nothing to report.");
  expect(heard[0].alone).toContain("tried by hand");
  expect(told).toEqual([]); expect(now1(id).next_at).toBe(next_at); expect(listed(run.conversation_id)!.unread).toBe(false);
});

test("waits while Maurice answers there, and while the project is over; what a restart cut short is asked again", async () => {
  const { id } = add(); at(4, 8); await R.askDue(deps);
  const c = now1(id).conversation_id!; T.endTurn(c); T._resetTurns();
  T.beginTurn(c, { mauriceId: null, startedBy: ADA }); at(5, 8);
  expect(await R.askDue(deps)).toBe(0); expect(C.getMessages(c).length).toBe(2);
  T._resetTurns();
  const left = C.addMessage(c, "user", "Sum up where this stands", { authorId: ADA }); db.run(`UPDATE project_requests SET asking = ? WHERE id = ?`, [left.id, id]);
  expect(await R.askDue(deps)).toBe(1); expect(C.getMessages(c).map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
  P.updateProject(project, ADA, { state: "done" }); at(6, 8);
  expect(await R.askDue(deps)).toBe(0); expect(now1(id)).toMatchObject({ on: true, next_at: new Date(2027, 0, 7, 8).toISOString() });
});

test("one who leaves the project takes their requests out; stopped by hand, it is not tried again", async () => {
  db.run(`INSERT INTO project_members (project_id, member_id, state) VALUES (?, ?, 'in')`, [project, BEN]);
  const ben = R.saveRequest(project, BEN, null, { text: "Mine", plan: { every: "day", days: [], at: "08:00" }, on: true, origin: "" }, now)!;
  expect(R.requestsOf(project, ADA)).toEqual([]);
  db.run(`DELETE FROM project_members WHERE member_id = ?`, [BEN]); at(4, 8);
  expect(await R.askDue(deps)).toBe(0); expect(db.query(`SELECT 1 FROM project_requests WHERE id = ?`).get(ben.id)).toBeNull();
  at(4, 7); const { id } = add(); during = () => T.stopTurn(heard.at(-1).conversationId); at(4, 8); await R.askDue(deps);
  expect(now1(id)).toMatchObject({ last_ok: false, next_at: new Date(2027, 0, 5, 8).toISOString() }); expect(told).toEqual([]);
});

test("the tools of such a turn read, and do not write", () => {
  for (const yes of ["garden__get_note", "corpus__search", "email__search_messages", "browse_files", "read_file", "domain_brief", "compte__compte_summary"]) expect(onlyReads(yes)).toBe(true);
  for (const no of ["garden__create_note", "garden__update_note", "arrange_files", "duplicate_files", "gather_for_project", "remember_fact", "edit_note", "social__linkedin_publish", "calibre__set_reading_progress", "signals__signal_log", "garden__open_fiche", "corpus__index_path"]) expect(onlyReads(no)).toBe(false);
});
