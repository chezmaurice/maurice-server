// Actions that run by themselves (30 December 2026): at the hour the owner of
// a project chose for them on its page, in the household's time. No model is
// called: it is the action's program and nothing else, held as at any other
// run, at its owner's word and with their rights.
//
// An action may suggest its hour (`schedule:` in ACTION.md); nothing runs until
// the owner turns it on, in the app, and Maurice has no hand in it. What it has
// to say goes in `notify`, sent to the owner alone; without it, it is silent.
import db from "../../db";
import { memberLocale } from "../domainBriefs";
import { provider } from "../documents/reading";
import { t } from "../i18n";
import { upToDate } from "../libraryWatch";
import { isShared, notAgreed } from "../projectMembers";
import { getProject, type Project } from "../projects";
import { pushToUser } from "../push";
import { actionsOf, publishedActions, runAction, takesNothing, type Action } from "./index";

/** `days`: of the week, 1 Monday to 7 Sunday, or one day of the month, 31
 *  being the last of a shorter one; none for every day. */
export interface Plan { every: "day" | "week" | "month"; days: number[]; at: string }
export interface Schedule {
  action: string;
  plan: Plan | null;
  on: boolean;
  /** What the action's author suggests. */
  suggested: Plan | null;
  /** ISO, UTC. */
  next_at: string | null;
  last_at: string | null;
  last_ok: boolean | null;
  /** What it said then, or why it failed. */
  last_said: string;
}
interface Row { project_id: string; action_id: string; /** Empty: run by hand only, no hour was chosen. */ every: Plan["every"]; days: string; at: string; is_on: number; next_at: string | null; last_at: string | null; last_ok: number | null; last_said: string }

const SAID = 300;
const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];

/** As the app sends it; null when it is not one. */
export function planOf(v: any): Plan | null {
  const at = v?.at, days = v?.days ?? [];
  if (typeof at !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(at) || !Array.isArray(days)) return null;
  const all = [...new Set(days as number[])].sort((a, b) => a - b), within = (most: number) => all.every((d) => Number.isInteger(d) && d >= 1 && d <= most);
  if (v.every === "day") return { every: "day", days: [], at };
  if (v.every === "week") return all.length && within(7) ? { every: "week", days: all, at } : null;
  if (v.every === "month") return all.length === 1 && within(31) ? { every: "month", days: all, at } : null;
  return null;
}

/** As an author writes it: `every day 08:00`, `every monday thursday 07:30`, `every month 5 08:00`. */
export function planFrom(words: string): Plan | null {
  const w = words.toLowerCase().split(/[\s,]+/).filter(Boolean), at = w.pop();
  if (w.shift() !== "every" || !w.length) return null;
  if (w[0] === "day") return w.length === 1 ? planOf({ every: "day", at }) : null;
  if (w[0] === "month") return w.length === 2 ? planOf({ every: "month", days: [Number(w[1])], at }) : null;
  return planOf({ every: "week", days: w.map((d) => DAYS.indexOf(d) + 1), at });
}

/** The first time after `from`, where the household is. */
export function nextAfter(p: Plan, from: Date): Date {
  const [h, m] = p.at.split(":").map(Number) as [number, number];
  for (let i = 0; i <= 62; i++) {
    const d = new Date(from.getFullYear(), from.getMonth(), from.getDate() + i, h, m);
    if (d <= from) continue;
    // The day looked at, not that of `d`: an hour the clocks skip may move it.
    const day = new Date(from.getFullYear(), from.getMonth(), from.getDate() + i, 12), last = new Date(day.getFullYear(), day.getMonth() + 1, 0).getDate();
    if (p.every === "day" || (p.every === "week" ? p.days.includes(day.getDay() || 7) : day.getDate() === Math.min(p.days[0]!, last))) return d;
  }
  throw new Error("no such time");
}

const rowOf = (projectId: string, actionId: string) => db.query(`SELECT * FROM project_schedules WHERE project_id = ? AND action_id = ?`).get(projectId, actionId) as Row | null;
const planIn = (r: Row): Plan => ({ every: r.every, days: JSON.parse(r.days), at: r.at });

/** One that waits to be told something cannot run alone; one whose fields may
 *  all be left out can, if its author says so by suggesting an hour. */
const alone = (a: Action) => takesNothing(a, planFrom(a.schedule ?? "") !== null);
const stated = (a: Action, r: Row | null): Schedule => ({
  action: a.id, plan: r?.every ? planIn(r) : null, on: r?.is_on === 1, suggested: planFrom(a.schedule ?? ""), next_at: r?.is_on ? r.next_at : null,
  last_at: r?.last_at ?? null, last_ok: r?.last_ok == null ? null : r.last_ok === 1, last_said: r?.last_said ?? "",
});

/** Of each published action that can run by itself. */
export const schedulesOf = (project: Project): Schedule[] =>
  !project.mine ? [] : publishedActions(project.owner.id, project).filter(alone).map((a) => stated(a, rowOf(project.id, a.id)));
const one = (project: Project, actionId: string) => schedulesOf(project).find((s) => s.action === actionId) ?? null;

export function setSchedule(project: Project, actionId: string, plan: Plan, on: boolean, now = new Date()): Schedule | null {
  if (!one(project, actionId)) return null;
  db.run(`INSERT INTO project_schedules (project_id, action_id, every, days, at, is_on, next_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (project_id, action_id) DO UPDATE SET every = excluded.every, days = excluded.days, at = excluded.at, is_on = excluded.is_on, next_at = excluded.next_at`,
    [project.id, actionId, plan.every, JSON.stringify(plan.days), plan.at, Number(on), on ? nextAfter(plan, now).toISOString() : null]);
  return one(project, actionId);
}

// ── Running them ────────────────────────────────────────────────

type Notice = { title: string; body: string; project: string; screen?: string };
/** What the world is made of, replaceable by a test. */
export interface Deps { now: () => Date; tell: (memberId: string, n: Notice) => unknown }
const real: Deps = { now: () => new Date(), tell: (id, n) => pushToUser(id, { ...n, app: "maurice" }) };

/** What it would run as: the published version. While its owner makes it, and
 *  is alone in it, their files, as in their own turns: a former program would
 *  find a database a later one has changed. */
const runnable = (project: Project, to: string) => (isShared(project.id) ? publishedActions : actionsOf)(project.owner.id, project, to);

/** Run one now, and keep how it went. `asked`: by its owner's hand, who is
 *  looking: nothing is sent, and the program is not told it is its hour, so
 *  that it does not keep as said what nobody was sent. */
async function pass(project: Project, actionId: string, asked: boolean, deps: Deps): Promise<void> {
  const owner = project.owner.id, to = provider() ?? "", before = rowOf(project.id, actionId);
  let ok = false, said = "", notice = "", action: Action | undefined;
  try {
    await upToDate([owner]);
    action = runnable(project, to).find((a) => a.id === actionId);
    if (!action || !alone(action)) throw new Error("the action is not available");
    if (notAgreed(project, to, owner).length) throw new Error("someone in the project has not agreed to the AI provider");
    const r = await runAction(owner, project, action, {}, to, { scheduled: !asked });
    ok = !r.isError;
    notice = r.notify ?? "";
    said = notice || r.content.map((c) => c.text).join("\n");
  } catch (e: any) { said = String(e?.message ?? e).split("\n")[0]!.replace(/^Error: /, ""); }
  // Asked for before any hour was set: there is a line to keep it on all the same.
  db.run(`INSERT INTO project_schedules (project_id, action_id, every, days, at, last_at, last_ok, last_said) SELECT ?1, ?2, '', '[]', '', ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM projects WHERE id = ?1)
      ON CONFLICT (project_id, action_id) DO UPDATE SET last_at = excluded.last_at, last_ok = excluded.last_ok, last_said = excluded.last_said`,
    [project.id, actionId, deps.now().toISOString(), Number(ok), said.trim().slice(0, SAID)]);
  if (asked) return;
  const place = { title: project.name, project: project.id, ...(action?.screen ? { screen: action.slug } : {}) };
  if (ok && notice) await deps.tell(owner, { ...place, body: notice });
  // Told once, until it has worked again.
  if (!ok && before?.last_ok !== 0) await deps.tell(owner, { ...place, body: t(memberLocale(owner).slice(0, 2), "push.action_failed", action?.title ?? "?") });
}

export async function runNow(project: Project, actionId: string): Promise<Schedule | null> {
  if (!one(project, actionId)) return null;
  await pass(project, actionId, true, real);
  return one(project, actionId);
}

/** Its folder is no longer among the project's actions, by someone's hand; one
 *  that is only out of reach (a disk that is away) is not gone. */
function takenAway(project: Project, actionId: string): boolean {
  const f = db.query(`SELECT a.trashed_at AS t, b.trashed_at AS u, b.parent_id AS root FROM folders a LEFT JOIN folders b ON b.id = a.parent_id WHERE a.id = ?`).get(actionId) as { t: string | null; u: string | null; root: string | null } | null;
  return !f || !!f.t || !!f.u || (!!project.folder && f.root !== project.folder.id);
}

/** Those whose time has come, one after the other. However long the machine
 *  was off, each runs once. */
export async function runDue(deps: Deps = real): Promise<number> {
  const due = db.query(`SELECT s.*, p.member_id FROM project_schedules s JOIN projects p ON p.id = s.project_id WHERE s.is_on = 1 AND s.next_at <= ? ORDER BY s.next_at`).all(deps.now().toISOString()) as (Row & { member_id: string })[];
  let ran = 0;
  for (const { project_id, action_id, member_id } of due) {
    try {
      const project = getProject(project_id, member_id);
      if (project && takenAway(project, action_id)) { db.run(`UPDATE project_schedules SET is_on = 0, next_at = NULL WHERE project_id = ? AND action_id = ?`, [project_id, action_id]); continue; }
      // One that is over keeps its hours, for the day it is taken up again.
      if (project?.state === "active") { await pass(project, action_id, false, deps); ran++; }
    } catch (e) { console.error(`[schedules] ${(e as Error).message}`); }
    finally {
      // From what is set now: its owner may have changed it meanwhile. After the
      // run, so that one a restart cut short is done again.
      const r = rowOf(project_id, action_id);
      if (r?.is_on && r.next_at && r.next_at <= deps.now().toISOString()) db.run(`UPDATE project_schedules SET next_at = ? WHERE project_id = ? AND action_id = ?`, [nextAfter(planIn(r), deps.now()).toISOString(), project_id, action_id]);
    }
  }
  return ran;
}

export function startSchedules(): void {
  let busy = false;
  const look = async () => { if (busy) return; busy = true; try { await runDue(); } catch (e) { console.error(`[schedules] ${(e as Error).message}`); } finally { busy = false; } };
  // Not at once: the library is looked at first.
  setInterval(() => void look(), 30_000).unref?.();
}
