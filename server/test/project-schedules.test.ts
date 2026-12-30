// Actions that run at the hour their project's owner chose. Every name here is invented.
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

process.env.MAURICE_DATA_DIR ||= fs.mkdtempSync(path.join(tmpdir(), "maurice-schedules-"));
const db = (await import("../src/db")).default;
const lib = await import("../src/services/files");
const disk = await import("../src/services/libraryDisk");
const P = await import("../src/services/projects");
const G = await import("../src/services/projectFiles");
const A = await import("../src/services/actions");
const S = await import("../src/services/actions/schedules");
const routes = (await import("../src/routes/projects")).default;
const { createSession } = await import("../src/services/auth");

const ADA = "sc-ada", BEN = "sc-ben";
const wipe = () => { for (const id of [ADA, BEN]) { const l = disk.libraryOf(id); if (l) fs.rmSync(l.root, { recursive: true, force: true }); disk.forgetRoot(id); db.run(`DELETE FROM users WHERE id = ?`, [id]); } };
afterAll(wipe);

let project = "", actions = "";
const ids: Record<string, string> = {};
const put = (folder: string, name: string, text: string) => lib.saveFile(ADA, folder, name, Buffer.from(text));
const make = (name: string, program: string, head = "", more: Record<string, string> = {}) => {
  const f = (ids[name] = lib.createFolder(ADA, actions, name)!.id);
  put(f, "ACTION.md", `---\nname: ${name}\ndescription: Does it.\n${head}---\n`); put(f, "action.js", program);
  for (const [k, v] of Object.entries(more)) put(f, k, v);
};
const publish = () => { const p = P.getProject(project, ADA)!; A.approveActions(ADA, p, A.allActions(ADA, p).map((a) => ({ id: a.id, hash: a.hash }))); };
const of = (name: string) => S.schedulesOf(P.getProject(project, ADA)!).find((s) => s.action === ids[name]);
const call = async (who: string, method: string, at: string, body?: unknown) => { const r = await routes.request(`/${project}/schedules${at}`, { method, headers: { Authorization: `Bearer ${createSession(who).token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: r.status, json: (await r.json()) as any }; };
const answers = (more: string) => `export default ({ db, scheduled }) => { db.run("CREATE TABLE IF NOT EXISTS runs (n)"); db.run("INSERT INTO runs VALUES (1)"); const n = db.query("SELECT count(*) AS n FROM runs")[0].n; ${more} };`;

beforeAll(() => {
  wipe();
  for (const id of [ADA, BEN]) db.run(`INSERT INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, id]);
  db.run(`INSERT INTO user_preferences (user_id, locale) VALUES (?, 'en')`, [ADA]);
  project = (P.createProject(ADA, { name: "Accounts" }) as { id: string }).id;
  G.setProjectFolder(ADA, project, "new");
  actions = lib.createFolder(ADA, P.getProject(project, ADA)!.folder!.id, "Actions")!.id;
  make("Count", answers(`return { content: [{ type: "text", text: "run " + n + " " + scheduled }], notify: n % 2 ? "  odd:\\n" + n : "" }`), "screen: Count\nschedule: every monday 08:00\n", { "view.html": "<p></p>" });
  make("Fails", `export default () => { throw new Error("no statement"); }`);
  const fields = (required: string[]) => ({ "input.json": JSON.stringify({ type: "object", properties: { ref: { type: "string" } }, required }) });
  make("Told", answers(`return {}`), "", fields(["ref"]));
  make("Maybe", answers(`return {}`), "", fields([]));
  make("Meant", answers(`return {}`), "schedule: every day 06:15\n", fields([]));
  make("Required", answers(`return {}`), "schedule: every day 06:15\n", fields(["ref"]));
});

test("an hour, as an author writes it and as the app sends it", () => {
  expect(S.planFrom("every day 08:00")).toEqual({ every: "day", days: [], at: "08:00" });
  expect(S.planFrom("Every thursday, monday 07:30")).toEqual({ every: "week", days: [1, 4], at: "07:30" });
  expect(S.planFrom("every month 5 08:00")).toEqual({ every: "month", days: [5], at: "08:00" });
  for (const no of ["", "every day", "every day 25:00", "every day 8:00", "every moonday 08:00", "every month 08:00", "every month 32 08:00", "monday 08:00", "every 08:00"]) expect(S.planFrom(no)).toBeNull();
  for (const no of [null, {}, { every: "week", days: [], at: "08:00" }, { every: "week", days: [0], at: "08:00" }, { every: "month", days: [1, 2], at: "08:00" }, { every: "hour", at: "08:00" }, { every: "week", days: "1", at: "08:00" }]) expect(S.planOf(no)).toBeNull();
});

test("the next time: strictly after, the last day of a short month, across a year", () => {
  const next = (words: string, y: number, m: number, d: number, h = 0, min = 0) => { const n = S.nextAfter(S.planFrom(words)!, new Date(y, m - 1, d, h, min)); return [n.getFullYear(), n.getMonth() + 1, n.getDate(), n.getHours(), n.getMinutes()]; };
  expect(next("every day 08:00", 2026, 12, 31, 7)).toEqual([2026, 12, 31, 8, 0]);
  expect(next("every day 08:00", 2026, 12, 31, 8)).toEqual([2027, 1, 1, 8, 0]);
  expect(next("every monday 08:00", 2026, 12, 31, 8)).toEqual([2027, 1, 4, 8, 0]);
  expect(next("every sunday 08:00", 2027, 1, 3, 9)).toEqual([2027, 1, 10, 8, 0]);
  expect(next("every month 31 08:00", 2027, 1, 31, 9)).toEqual([2027, 2, 28, 8, 0]);
  expect(next("every month 5 08:00", 2027, 1, 5, 9)).toEqual([2027, 2, 5, 8, 0]);
});

test("only a published action that waits for nothing, and nothing runs until its owner says so", async () => {
  expect((await call(ADA, "GET", "")).json).toEqual({ schedules: [] });
  publish();
  const { schedules } = (await call(ADA, "GET", "")).json;
  expect(schedules.map((s: any) => s.action).sort()).toEqual([ids.Count, ids.Fails, ids.Meant].sort());
  expect(of("Count")).toEqual({ action: ids.Count!, plan: null, on: false, suggested: { every: "week", days: [1], at: "08:00" }, next_at: null, last_at: null, last_ok: null, last_said: "" });
  expect(await S.runDue({ now: () => new Date(2040, 1, 1), tell: () => {} })).toBe(0);
  const plan = { every: "day", days: [], at: "08:00", on: true };
  expect((await call(ADA, "PUT", `/${ids.Told}`, plan)).status).toBe(404);
  expect((await call(ADA, "PUT", `/${ids.Count}`, { ...plan, at: "8h" })).status).toBe(400);
  for (const [m, at, b] of [["GET", "", undefined], ["PUT", `/${ids.Count}`, plan], ["POST", `/${ids.Count}/run`, undefined]] as const) expect((await call(BEN, m, at, b)).status).toBe(404);
  const set = await call(ADA, "PUT", `/${ids.Count}`, plan);
  expect(set.json).toMatchObject({ on: true, plan: { every: "day", at: "08:00" } });
  expect(new Date(set.json.next_at).getTime()).toBeGreaterThan(Date.now());
});

test("run once however late, told only when it has something to say, and a failure told once", async () => {
  const told: any[] = []; let now = new Date(2030, 0, 1, 7);
  const deps = { now: () => now, tell: (who: string, n: unknown) => { told.push([who, n]); } }, p = () => P.getProject(project, ADA)!;
  S.setSchedule(p(), ids.Count!, S.planFrom("every day 08:00")!, true, now);
  S.setSchedule(p(), ids.Fails!, S.planFrom("every day 08:01")!, true, now);
  expect(await S.runDue(deps)).toBe(0);
  now = new Date(2030, 0, 20, 9);
  expect(await S.runDue(deps)).toBe(2);
  expect(told).toEqual([[ADA, { title: "Accounts", project, screen: "count", body: "odd: 1" }], [ADA, { title: "Accounts", project, body: "\"Fails\" could not run" }]]);
  expect(of("Count")).toMatchObject({ last_ok: true, last_said: "odd: 1", next_at: new Date(2030, 0, 21, 8).toISOString() });
  expect(of("Fails")).toMatchObject({ last_ok: false, last_said: "no statement" });
  expect(A.screensOf(ADA, p(), "")[0]).toMatchObject({ slug: "count", stale: false });
  expect(await S.runDue(deps)).toBe(0);
  now = new Date(2030, 0, 21, 9);
  expect(await S.runDue(deps)).toBe(2);
  expect(told).toHaveLength(2);
  expect(of("Count")).toMatchObject({ last_said: "run 2 true" });
});

test("now, by its owner's hand: nothing is sent and its hour does not move", async () => {
  const next = of("Count")!.next_at, r = await call(ADA, "POST", `/${ids.Count}/run`);
  expect(r.json).toMatchObject({ last_ok: true, last_said: "odd: 3", next_at: next });
  expect((await call(ADA, "POST", `/${ids.Told}/run`)).status).toBe(404);
  await call(ADA, "POST", `/${ids.Count}/run`);
  expect(of("Count")!.last_said).toBe("run 4 false");
  // Tried before any hour was chosen: none is made up.
  expect((await call(ADA, "POST", `/${ids.Meant}/run`)).json).toMatchObject({ plan: null, on: false, last_ok: false });
});

test("a finished project waits, one taken away is turned off, and the hours go with the project", async () => {
  const now = new Date(2031, 0, 1, 9), deps = { now: () => now, tell: () => {} };
  P.updateProject(project, ADA, { state: "done" });
  expect(await S.runDue(deps)).toBe(0);
  P.updateProject(project, ADA, { state: "active" });
  expect(of("Count")).toMatchObject({ on: true, next_at: new Date(2031, 0, 2, 8).toISOString() });
  db.run(`UPDATE folders SET trashed_at = datetime('now') WHERE id = ?`, [ids.Fails!]);
  db.run(`UPDATE folders SET missing_at = datetime('now') WHERE id = ?`, [ids.Count!]);
  expect(await S.runDue({ ...deps, now: () => new Date(2031, 0, 3, 9) })).toBe(1);
  const on = (id: string) => (db.query(`SELECT is_on, last_ok FROM project_schedules WHERE action_id = ?`).get(id) as any);
  expect(on(ids.Fails!)).toMatchObject({ is_on: 0 });
  // A disk that is away: it failed, and will be tried again.
  expect(on(ids.Count!)).toEqual({ is_on: 1, last_ok: 0 });
  P.deleteProject(project, ADA);
  expect(on(ids.Count!)).toBeNull();
});
