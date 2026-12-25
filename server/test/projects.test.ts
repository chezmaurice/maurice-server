// A member's projects (services/projects.ts): private to them, one per
// conversation beside its theme, read by Maurice only alone with the member,
// finished without losing anything; a suggestion changes nothing until it is
// accepted.
import { beforeAll, beforeEach, expect, test } from "bun:test";
import type { Project } from "../src/services/projects";

const { default: db } = await import("../src/db");
const P = await import("../src/services/projects");
const convos = await import("../src/services/conversations");
const maurices = await import("../src/services/maurices");
const router = (await import("../src/routes/projects")).default;
const convoRouter = (await import("../src/routes/conversations")).default;
const { createSession } = await import("../src/services/auth");

const ANNA = "pj-anna";
const BEN = "pj-ben";
const auth: Record<string, string> = {};
const call = (r: any, who: string, method: string, path: string, body?: unknown) =>
  r.request(path, { method, headers: { Authorization: auth[who]!, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const project = (name: string, extra: object = {}) => P.createProject(ANNA, { name, ...extra }) as Project;

beforeAll(() => {
  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
  for (const u of [ANNA, BEN]) {
    db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [u, u, u]);
    auth[u] = `Bearer ${createSession(u).token}`;
  }
});
beforeEach(() => {
  db.run(`DELETE FROM projects WHERE member_id LIKE 'pj-%'`);
  db.run(`DELETE FROM conversations WHERE user_id LIKE 'pj-%'`);
});

test("made, read, changed and deleted by its member; a 404 for anyone else", async () => {
  const res = await call(router, ANNA, "POST", "/", { name: " Move house ", goal: "Keys by June", instructions: "Be brief" });
  expect(res.status).toBe(201);
  const p = await res.json();
  expect(p).toMatchObject({ name: "Move house", goal: "Keys by June", instructions: "Be brief", state: "active", conversations: 0, context: [] });
  expect((await (await call(router, ANNA, "GET", "/")).json()).map((x: any) => x.id)).toEqual([p.id]);
  expect(await (await call(router, BEN, "GET", "/")).json()).toEqual([]);
  for (const [method, body] of [["GET"], ["PATCH", { name: "x" }], ["DELETE"]] as const) {
    expect((await call(router, BEN, method, `/${p.id}`, body)).status).toBe(404);
  }
  expect((await (await call(router, ANNA, "PATCH", `/${p.id}`, { goal: "Keys by May" })).json())).toMatchObject({ name: "Move house", goal: "Keys by May" });
  expect((await call(router, ANNA, "DELETE", `/${p.id}`)).status).toBe(200);
  expect(P.listProjects(ANNA)).toEqual([]);
});

test("a body that is not a project is refused", async () => {
  for (const body of [{}, { name: "  " }, { name: 3 }, { name: "x", goal: [] }, { name: "x", context: "y" }, { name: "x".repeat(121) }]) {
    expect((await call(router, ANNA, "POST", "/", body)).status).toBe(400);
  }
  const p = project("P");
  expect((await call(router, ANNA, "PATCH", `/${p.id}`, { state: "paused" })).status).toBe(400);
  expect((await call(router, ANNA, "PATCH", `/${p.id}`, { state: "proposed" })).status).toBe(400);
});

test("a conversation has one project, and its theme is untouched", async () => {
  const theme = maurices.createMaurice(ANNA, { name: "pj home" }) as any;
  const [a, b] = [project("A"), project("B")];
  const made = await (await call(convoRouter, ANNA, "POST", "/", { maurice_id: theme.id, project_id: a.id })).json();
  expect(made).toMatchObject({ project_id: a.id, maurice_id: theme.id });
  expect((await call(convoRouter, ANNA, "PATCH", `/${made.id}/project`, { project_id: b.id })).status).toBe(200);
  expect(convos.getConversation(made.id, ANNA)).toMatchObject({ project_id: b.id, maurice_id: theme.id });
  expect(convos.listConversations(ANNA)[0]).toMatchObject({ project_id: b.id });
  expect(P.projectConversations(a.id, ANNA)).toEqual([]);
  expect(P.projectConversations(b.id, ANNA).map((c) => c.id)).toEqual([made.id]);
  expect((await call(convoRouter, ANNA, "PATCH", `/${made.id}/project`, { project_id: null })).status).toBe(200);
  expect(convos.getConversation(made.id, ANNA)!.project_id).toBeNull();
  expect((await call(convoRouter, ANNA, "PATCH", `/${made.id}/project`, {})).status).toBe(400);
  maurices.deleteMaurice(theme.id);
});

test("nobody files in someone else's project, nor someone else's conversation", async () => {
  const p = project("A");
  expect((await call(convoRouter, BEN, "POST", "/", { project_id: p.id })).status).toBe(404);
  const his = convos.createConversation(BEN);
  expect((await call(convoRouter, BEN, "PATCH", `/${his.id}/project`, { project_id: p.id })).status).toBe(404);
  expect((await call(convoRouter, ANNA, "PATCH", `/${his.id}/project`, { project_id: p.id })).status).toBe(404);
});

test("read alone with Maurice, never in a room", () => {
  const p = project("A", { goal: "G", instructions: "I" });
  const c = convos.createConversation(ANNA);
  P.setConversationProject(ANNA, c.id, p.id);
  const said = P.projectPromptSection(P.projectForTurn(ANNA, c.id)!);
  for (const part of ['"A"', "G", "I"]) expect(said).toContain(part);
  db.run(`INSERT INTO conversation_participants (conversation_id, member_id, role) VALUES (?, ?, 'member')`, [c.id, BEN]);
  expect(P.projectForTurn(ANNA, c.id)).toBeNull();
  expect(P.projectForTurn(BEN, c.id)).toBeNull();
  // The other participant is not even told there is one.
  expect(convos.getConversation(c.id, BEN)!.project_id).toBeNull();
});

test("finished and taken up again: its conversations and documents stay", () => {
  const p = project("A");
  const c = convos.createConversation(ANNA);
  P.setConversationProject(ANNA, c.id, p.id);
  const done = P.updateProject(p.id, ANNA, { state: "done" }) as Project;
  expect(done).toMatchObject({ state: "done", conversations: 1 });
  expect(done.ended_at).toBeTruthy();
  expect(P.projectForTurn(ANNA, c.id)!.id).toBe(p.id);
  expect((P.updateProject(p.id, ANNA, { state: "active" }) as Project).ended_at).toBeNull();
});

test("a suggestion changes nothing until the yes, and then leaves what was filed elsewhere", () => {
  const [c1, c2] = [convos.createConversation(ANNA), convos.createConversation(ANNA)];
  const his = convos.createConversation(BEN);
  const s = P.proposeProject(ANNA, { name: "S" }, [c1.id, c2.id, his.id]);
  expect(s).toMatchObject({ state: "proposed", conversations: 2 });
  expect(P.projectForTurn(ANNA, c1.id)).toBeNull();
  expect(convos.getConversation(c1.id, ANNA)!.project_id).toBeNull();
  expect(P.setConversationProject(ANNA, c1.id, s.id)).toBe(false);
  const mine = project("Mine");
  P.setConversationProject(ANNA, c1.id, mine.id);
  P.updateProject(s.id, ANNA, { state: "active" });
  expect(convos.getConversation(c1.id, ANNA)!.project_id).toBe(mine.id);
  expect(convos.getConversation(c2.id, ANNA)!.project_id).toBe(s.id);
  const no = P.proposeProject(ANNA, { name: "No" }, [c1.id]);
  P.updateProject(no.id, ANNA, { state: "dismissed" });
  expect(P.listProjects(ANNA).map((x) => x.name)).not.toContain("No");
});

test("a deleted conversation leaves the project, a deleted project leaves the conversation", () => {
  const p = project("A");
  const [c1, c2] = [convos.createConversation(ANNA), convos.createConversation(ANNA)];
  for (const c of [c1, c2]) P.setConversationProject(ANNA, c.id, p.id);
  convos.deleteConversation(c1.id, ANNA);
  expect(P.getProject(p.id, ANNA)!.conversations).toBe(1);
  P.deleteProject(p.id, ANNA);
  expect(convos.getConversation(c2.id, ANNA)!.project_id).toBeNull();
});
