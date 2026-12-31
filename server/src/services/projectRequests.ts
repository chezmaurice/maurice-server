// Requests asked again by themselves (31 December 2026): what a member wrote,
// in their own words, asked of Maurice in their name at the hours they chose,
// and answered in a conversation of the project. Unlike an action
// (actions/schedules.ts) each one is a turn of the model.
//
// They belong to the member who wrote them, as the conversation does: in a
// shared project nobody else sees them. Nobody is there to stop a wrong move,
// so the turn reads and does not write (claude.ts, `alone`), but for the
// project's own actions and the conversation's documents. And nobody may be
// there to read either: after a few answers left unopened, it stops by itself.
import db from "../db";
import { nextAfter, type Plan } from "./actions/schedules";
import { recordSpend } from "./budget";
import { streamResponse, type StreamEvent } from "./claude";
import { addMessage, countParticipants, createConversation, getConversation, isMuted, type Message } from "./conversations";
import { memberLocale } from "./domainBriefs";
import { t } from "./i18n";
import { indexConversationInBackground } from "./mcpClient";
import { preview, titleFrom } from "./openedConversations";
import type { TurnUsage } from "./pricing";
import { getProject } from "./projects";
import { pushToUser } from "./push";
import { takeReview } from "./reviewFooter";
import { publishToRoom, publishToUser, userHasSocket } from "./roomBus";
import { beginTurn, endTurn, recordEvent, type Turn, type TurnEvent } from "./turns";
import { getUser } from "./users";

export const TEXT = 2_000, MOST = 20;
/** Answers in one conversation before a new one is begun: each turn sends what came before. */
const RUNS = 30;
/** Answers nobody opened before it stops. */
const UNOPENED = 5;
const RETRY_MS = 15 * 60_000, LIMIT_MS = 10 * 60_000, SAID = 300;

export interface Request {
  id: string; text: string; plan: Plan; on: boolean;
  /** Turned off by Maurice: its answers were not opened. */
  paused: boolean;
  /** ISO, UTC. */
  next_at: string | null; last_at: string | null; last_ok: boolean | null;
  /** The beginning of the answer, or why there was none. */
  last_said: string;
  conversation_id: string | null;
}
interface Row {
  id: string; project_id: string; member_id: string; text: string; every: Plan["every"]; days: string; at: string; is_on: number; paused: number;
  next_at: string | null; last_at: string | null; last_ok: number | null; last_said: string; conversation_id: string | null;
  /** Answers in that conversation. */ runs: number;
  /** The question of a run not over: one a restart cut short left it. */ asking: string | null;
  /** The last try failed, and another is due. */ retrying: number;
  /** Where the member reached the household, for the links of the footer. */ origin: string;
}

const planIn = (r: Row): Plan => ({ every: r.every, days: JSON.parse(r.days), at: r.at });
const stated = (r: Row): Request => ({
  id: r.id, text: r.text, plan: planIn(r), on: r.is_on === 1, paused: r.paused === 1, next_at: r.is_on ? r.next_at : null,
  last_at: r.last_at, last_ok: r.last_ok === null ? null : r.last_ok === 1, last_said: r.last_said,
  conversation_id: r.conversation_id && getConversation(r.conversation_id, r.member_id) ? r.conversation_id : null,
});
const rowOf = (id: string) => db.query(`SELECT * FROM project_requests WHERE id = ?`).get(id) as Row | null;
const mine = (projectId: string, memberId: string, id: string) => db.query(`SELECT * FROM project_requests WHERE id = ? AND project_id = ? AND member_id = ?`).get(id, projectId, memberId) as Row | null;

export function requestsOf(projectId: string, memberId: string): Request[] {
  return (db.query(`SELECT * FROM project_requests WHERE project_id = ? AND member_id = ? ORDER BY rowid`).all(projectId, memberId) as Row[]).map(stated);
}

/** Write one down, or change it (`id`). Null: no such one, or too many. */
export function saveRequest(projectId: string, memberId: string, id: string | null, v: { text: string; plan: Plan; on: boolean; origin: string }, now = new Date()): Request | null {
  const next = v.on ? nextAfter(v.plan, now).toISOString() : null, set = [v.text, v.plan.every, JSON.stringify(v.plan.days), v.plan.at, Number(v.on), next, v.origin];
  if (id) {
    if (!mine(projectId, memberId, id)) return null;
    db.run(`UPDATE project_requests SET text = ?, every = ?, days = ?, at = ?, is_on = ?, next_at = ?, origin = ?, paused = 0, retrying = 0 WHERE id = ?`, [...set, id]);
  } else {
    if (requestsOf(projectId, memberId).length >= MOST) return null;
    db.run(`INSERT INTO project_requests (id, project_id, member_id, text, every, days, at, is_on, next_at, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [(id = crypto.randomUUID()), projectId, memberId, ...set]);
  }
  return stated(rowOf(id)!);
}

/** Its conversation stays. */
export const deleteRequest = (projectId: string, memberId: string, id: string): boolean =>
  !!mine(projectId, memberId, id) && db.run(`DELETE FROM project_requests WHERE id = ?`, [id]).changes > 0;

// ── Asking ──────────────────────────────────────────────────────

const NOTHING = "[nothing]";
/** Said to Maurice at the end of what he is given. */
const aloneNote = (name: string, asked: boolean) =>
  `${name} wrote the request above once, to have it asked again by itself at set times: this is one of them${asked ? ", tried by hand" : ", and they are not there"}. Answer it whole, now, for someone who will read it later. Ask nothing back: do what can be done, and say what is missing. ` +
  `Look things up again rather than rely on your former answers in this conversation, and say first what is new since the last one. You can read, and change nothing of the member's notes, files or mail: if the request needs that, say so. ` +
  `If it asks to be told only in some case, and that is not the case, answer with exactly ${NOTHING} and nothing else.`;

type Answer = { text: string; data: { tool: string; data: unknown }[]; usage: TurnUsage | null; error: string | null };
type Ask = (conversationId: string, name: string, profile: string | null | undefined, memberId: string, signal: AbortSignal, alone: string) => AsyncIterable<StreamEvent>;
/** What the world is made of, replaceable by a test. */
export interface Deps { now: () => Date; ask: Ask; push: (memberId: string, p: { title: string; body: string; conversationId?: string; project?: string }) => unknown }
const real: Deps = { now: () => new Date(), ask: streamResponse, push: (id, p) => pushToUser(id, { ...p, app: "maurice" }) };

/** Where it is answered: the conversation it has, while it is still the
 *  member's alone, in this project and not too long; else a new one. */
function place(r: Row): { id: string; made: boolean } {
  const c = r.conversation_id ? getConversation(r.conversation_id, r.member_id) : null;
  if (c && r.runs < RUNS && !c.read_only && c.project_id === r.project_id && countParticipants(c.id) === 1) return { id: c.id, made: false };
  const id = createConversation(r.member_id).id;
  db.run(`UPDATE conversations SET title = ? WHERE id = ?`, [titleFrom(r.text), id]);
  db.run(`INSERT INTO project_conversations (project_id, conversation_id, member_id) VALUES (?, ?, ?)`, [r.project_id, id, r.member_id]);
  db.run(`UPDATE project_requests SET conversation_id = ?, runs = 0 WHERE id = ?`, [id, r.id]);
  return { id, made: true };
}

/** Everything the model says, handed to whoever looks on. What may turn out
 *  to be "nothing to say" is held until it is clear that it is not. */
async function hear(turn: Turn, r: Row, asked: boolean, deps: Deps): Promise<Answer> {
  const a: Answer = { text: "", data: [], usage: null, error: null }, user = getUser(r.member_id), name = user?.display_name || "User";
  let shown = 0;
  const show = (e: TurnEvent) => recordEvent(turn.conversationId, e);
  for await (const e of deps.ask(turn.conversationId, name, user?.profile_text, r.member_id, turn.controller.signal, aloneNote(name, asked))) {
    if (e.type === "text_delta" && e.text) {
      a.text += e.text;
      if (NOTHING.startsWith(a.text.trim().toLowerCase())) continue;
      show({ type: "text_delta", text: a.text.slice(shown) }); shown = a.text.length;
    } else if (e.type === "error") a.error = e.message ?? "";
    else if (e.type !== "done") {
      if (e.type === "tool_data" && e.data != null) a.data.push({ tool: e.tool ?? "tool", data: e.data });
      // Its cost is not for the member to weigh here.
      if (e.type === "usage") { if (e.usage) a.usage = e.usage; } else show(e as TurnEvent);
    }
  }
  return a;
}

/** One run, from the question to the answer kept and told. The question stays
 *  out of sight, but for its owner trying it, until there is an answer. */
async function answer(r: Row, turn: Turn, made: boolean, question: Message, before: string, asked: boolean, deps: Deps): Promise<void> {
  let late = false;
  const id = turn.conversationId, lang = memberLocale(r.member_id).slice(0, 2), limit = setTimeout(() => { late = true; turn.controller.abort(); }, LIMIT_MS);
  let a: Answer = { text: "", data: [], usage: null, error: null };
  try { a = await hear(turn, r, asked, deps); } catch (e) { a.error = (e as Error).message || "?"; } finally { clearTimeout(limit); }
  const stopped = turn.controller.signal.aborted, silent = a.text.trim().toLowerCase() === NOTHING;
  let error = a.error ?? (stopped || !a.text.trim() ? t(lang, "chat.empty_reply") : null);
  let kept: Message | null = null;
  try {
    // Changed while it was being answered, or gone: the answer is to what was asked all the same.
    if (error === null && (!silent || asked)) {
      const review = silent ? null : takeReview(id, r.member_id, r.origin, memberLocale(r.member_id));
      if (review) { a.data.push({ tool: "review", data: review.block }); recordEvent(id, { type: "tool_data", tool: "review", data: review.block }); recordEvent(id, { type: "text_delta", text: review.text }); }
      const text = silent ? t(lang, "chat.nothing_to_say") : a.text + (review?.text ?? "");
      if (silent) recordEvent(id, { type: "text_delta", text });
      kept = addMessage(id, "assistant", text, { data: a.data.length ? a.data : null, usage: a.usage, spenderId: r.member_id });
    } else recordSpend(a.usage, r.member_id, null, "chat");
  } catch (e) { error = (e as Error).message; }
  const said = (error ?? (silent ? "" : preview(a.text))).slice(0, SAID), ok = error === null;
  // A question without its answer is taken back: nothing of the run remains.
  const back = !kept && !asked;
  if (back) {
    db.run(`DELETE FROM messages WHERE id = ?`, [question.id]);
    db.run(`UPDATE conversations SET updated_at = ? WHERE id = ?`, [before, id]);
    if (made) db.run(`DELETE FROM conversations WHERE id = ? AND NOT EXISTS (SELECT 1 FROM messages WHERE conversation_id = ?1)`, [id]);
  }
  db.run(`UPDATE project_requests SET last_at = ?, last_ok = ?, last_said = ?, asking = NULL, runs = runs + ?, answered_at = CASE WHEN ? THEN datetime('now') ELSE answered_at END WHERE id = ?`,
    [deps.now().toISOString(), Number(ok), said, Number(!!kept), Number(!!kept && !asked), r.id]);
  recordEvent(id, kept ? { type: "done", message_id: kept.id } : { type: "error", message: error ?? t(lang, "chat.nothing_to_say") });
  endTurn(id);
  if (kept) {
    indexConversationInBackground(r.member_id, id);
    if (!asked) publishToRoom(id, { type: "message", message: question });
    publishToRoom(id, { type: "message", message: kept });
  }
  if (asked) return;

  const title = titleFrom(r.text);
  if (kept) {
    const unopened = (db.query(`SELECT COUNT(*) AS n FROM messages m JOIN conversation_participants p ON p.conversation_id = m.conversation_id AND p.member_id = ?
        WHERE m.conversation_id = ? AND m.role = 'assistant' AND (p.last_read_at IS NULL OR m.created_at > p.last_read_at)`).get(r.member_id, id) as { n: number }).n;
    const over = unopened >= UNOPENED;
    if (over) db.run(`UPDATE project_requests SET is_on = 0, next_at = NULL, paused = 1 WHERE id = ?`, [r.id]);
    const muted = isMuted(id, r.member_id), body = over ? t(lang, "push.request_paused") : preview(a.text), name = getConversation(id, r.member_id)?.title || title;
    publishToUser(r.member_id, { type: made ? "conversation_opened" : "activity", conversationId: id, title: name, author: "Maurice", preview: body, ...(muted ? { muted: true } : {}) });
    if (!userHasSocket(r.member_id) && !muted) await deps.push(r.member_id, { title: name, body: `Maurice: ${body}`, conversationId: id });
  } else if (!ok) {
    // Once more a little later; told if that fails too, and once until it works again.
    if (stopped && !late) return; // By their hand.
    if (!r.retrying && r.last_ok !== 0) db.run(`UPDATE project_requests SET retrying = 1 WHERE id = ?`, [r.id]);
    else if (r.retrying) await deps.push(r.member_id, { title, body: t(lang, "push.request_failed"), project: r.project_id });
  }
}

/** Put the question in the conversation and have it answered. Null when
 *  Maurice is busy answering there. `done` ends with the answer. */
function start(r: Row, asked: boolean, deps: Deps): { conversation_id: string; done: Promise<void> } | null {
  // What a restart left behind.
  if (r.asking) db.run(`DELETE FROM messages WHERE id = ? AND rowid = (SELECT MAX(rowid) FROM messages WHERE conversation_id = ?)`, [r.asking, r.conversation_id]);
  const { id, made } = place(r), turn = beginTurn(id, { mauriceId: null, startedBy: r.member_id });
  if (!turn) return null;
  const before = (db.query(`SELECT updated_at AS at FROM conversations WHERE id = ?`).get(id) as { at: string }).at;
  const question = addMessage(id, "user", r.text, { authorId: r.member_id });
  db.run(`UPDATE project_requests SET asking = ? WHERE id = ?`, [question.id, r.id]);
  if (asked) publishToUser(r.member_id, { type: "conversations_changed", conversationId: id, change: made ? "created" : "renamed" });
  const done = answer(rowOf(r.id)!, turn, made, question, before, asked, deps).catch((e) => console.error(`[requests] ${(e as Error).message}`)).finally(() => endTurn(id));
  return { conversation_id: id, done };
}

/** Asked by its owner's hand: they go and see it answered. */
export function askNow(projectId: string, memberId: string, id: string, deps: Deps = real): { conversation_id: string; done: Promise<void> } | "busy" | null {
  const r = mine(projectId, memberId, id);
  return r ? (start(r, true, deps) ?? "busy") : null;
}

/** Those whose time has come, one after the other. However long the machine
 *  was off, each is asked once. */
export async function askDue(deps: Deps = real): Promise<number> {
  const due = db.query(`SELECT id FROM project_requests WHERE is_on = 1 AND next_at <= ? ORDER BY next_at`).all(deps.now().toISOString()) as { id: string }[];
  let ran = 0;
  for (const { id } of due) {
    const r = rowOf(id), now = deps.now();
    if (!r?.is_on || !r.next_at || r.next_at > now.toISOString()) continue;
    const project = getProject(r.project_id, r.member_id);
    // Its member left the project: what they asked of it has no place left.
    if (!project) { db.run(`DELETE FROM project_requests WHERE id = ?`, [id]); continue; }
    const next = nextAfter(planIn(r), now).toISOString();
    // One that is over keeps its hours, for the day it is taken up again.
    if (project.state !== "active") { db.run(`UPDATE project_requests SET next_at = ? WHERE id = ?`, [next, id]); continue; }
    try {
      const run = start(r, false, deps);
      if (!run) continue; // Maurice is answering there: at the next look.
      ran++;
      await run.done;
    } catch (e) { console.error(`[requests] ${(e as Error).message}`); }
    // After the run, so that one a restart cut short is asked again; from what
    // is set now, which its owner may have changed meanwhile.
    const after = rowOf(id);
    if (!after?.is_on) continue;
    const again = after.retrying === 1 && r.retrying === 0;
    if (!again) db.run(`UPDATE project_requests SET retrying = 0 WHERE id = ?`, [id]);
    if (after.next_at && after.next_at <= deps.now().toISOString()) {
      const soon = new Date(deps.now().getTime() + RETRY_MS).toISOString(), then = nextAfter(planIn(after), deps.now()).toISOString();
      db.run(`UPDATE project_requests SET next_at = ? WHERE id = ?`, [again && soon < then ? soon : then, id]);
    }
  }
  return ran;
}

export function startRequests(): void {
  let busy = false;
  const look = async () => { if (busy) return; busy = true; try { await askDue(); } catch (e) { console.error(`[requests] ${(e as Error).message}`); } finally { busy = false; } };
  setInterval(() => void look(), 30_000).unref?.();
}
