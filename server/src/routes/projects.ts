import { Hono } from "hono";
import { requireAuth, viaApiToken } from "../middleware/auth";
import {
  createProject, deleteProject, fileNote, getProject, isProjectState, listProjects,
  projectConversations, setEverywhere, takeOutNote, updateProject, type ProjectInput,
} from "../services/projects";
import { chooseKinds, gather, moveGathered, setProjectFolder } from "../services/projectFiles";
import { DiskRefused, LibraryUnavailable } from "../services/files";
import { actionsOf, allActions, approveActions, build, openScreen, publishNow, runAction, screensOf, toPublish, viewLibrary, type Action } from "../services/actions";
import { believed, missing, sendHeld, switchOn, switchedOn, toolsOf, usesOf } from "../services/actions/tools";
import { databaseState, inTurn, restoreDatabase } from "../services/actions/database";
import { planOf, runNow, schedulesOf, setSchedule } from "../services/actions/schedules";
import { askNow, deleteRequest, requestsOf, saveRequest, TEXT } from "../services/projectRequests";
import { requestOrigin } from "../../lib/requestOrigin";
import { takeOutNotes } from "../services/actions/notes";
import { provider } from "../services/documents/reading";
import { answer, changesOf, gone, invitations, invite, isShared, peopleOf, takeOut } from "../services/projectMembers";
import { accept as acceptVersion, latest, newsFor, setDeveloping } from "../services/projectVersions";
import { authorOf, proposalsOf, publishProposal, refuse, seeProposal, tryProposal } from "../services/projectProposals";
import { tellVersion } from "../services/projectNews";
import { pushToUser } from "../services/push";
import { t } from "../services/i18n";
import { memberLocale } from "../services/domainBriefs";
import { upToDate } from "../services/libraryWatch";

// The member's projects (services/projects.ts). Private to whoever made them
// and those they share them with, who use them and change nothing of what they
// are (403): anyone else gets the 404 of an id that does not exist. Filing a conversation
// is PATCH /api/conversations/:id/project.

const projects = new Hono();
projects.use("/*", requireAuth);

const LIMITS = { name: 120, goal: 2_000, instructions: 20_000 } as const;

/** What is wrong with the body, or null. */
function problem(body: ProjectInput): string | null {
  for (const [field, max] of Object.entries(LIMITS)) {
    const v = body[field as keyof typeof LIMITS];
    if (v !== undefined && typeof v !== "string") return `${field} must be text`;
    if (typeof v === "string" && v.length > max) return `${field} is too long`;
  }
  if (body.name !== undefined && !body.name.trim()) return "name cannot be empty";
  if (body.context !== undefined && !Array.isArray(body.context)) return "context must be a list";
  if (body.actions_everywhere !== undefined && typeof body.actions_everywhere !== "boolean") return "actions_everywhere must be true or false";
  if (body.state !== undefined && !isProjectState(body.state)) return "unknown state";
  return null;
}

projects.get("/", (c) => c.json(listProjects(c.get("userId"))));

// What others ask them into, and what they answer (services/projectMembers.ts).
const shown = (a: Action) => ({ id: a.id, name: a.title, description: a.description, hash: a.hash, approved: a.approved, notes: a.notes, tools: a.tools, files: [...a.sources].map(([name, text]) => ({ name, text })) });
/** What a version brings, for whoever is to say yes to it. */
const news = (projectId: string, memberId: string) => { const n = newsFor(projectId, memberId, build); return n && { ...n, actions: n.actions.map(shown) }; };
projects.get("/invitations", (c) => c.json({ invitations: invitations(c.get("userId")).map((i) => ({ ...i, version: news(i.id, c.get("userId")) })) }));
projects.post("/invitations/:id", async (c) => {
  const { accept, version } = (await c.req.json().catch(() => null)) ?? {}, me = c.get("userId"), id = c.req.param("id");
  if (typeof accept !== "boolean") return c.json({ error: "accept must be true or false" }, 400);
  const did = answer(me, id, accept, provider());
  if (did === "provider") return c.json({ error: "provider", provider: provider() }, 409);
  // One yes for both, to the version they were shown; to a later one it is asked again.
  if (did === "ok" && accept && typeof version === "number") acceptVersion(id, me, version);
  return did === "ok" ? c.json({ project: accept ? getProject(id, me) : null }) : c.json({ error: "Not found" }, 404);
});

projects.get("/:id", (c) => {
  const p = getProject(c.req.param("id"), c.get("userId"));
  if (!p) return c.json({ error: "Not found" }, 404);
  return c.json({ ...p, items: projectConversations(p.id, c.get("userId")) });
});

projects.post("/", async (c) => {
  const body = ((await c.req.json().catch(() => null)) ?? {}) as ProjectInput;
  if (body.name === undefined) return c.json({ error: "name required" }, 400);
  const wrong = problem(body);
  if (wrong) return c.json({ error: wrong }, 400);
  const { name, goal, instructions, context } = body;
  const res = createProject(c.get("userId"), { name, goal, instructions, context });
  if ("errors" in res) return c.json({ error: "invalid context", details: res.errors }, 400);
  return c.json(res, 201);
});

// `state` accepts a suggestion (`active`), refuses it (`dismissed`), finishes
// a project (`done`) or takes it up again (`active`).
projects.patch("/:id", async (c) => {
  const body = ((await c.req.json().catch(() => null)) ?? {}) as ProjectInput;
  const wrong = problem(body);
  if (wrong) return c.json({ error: wrong }, 400);
  if (body.state === "proposed") return c.json({ error: "unknown state" }, 400);
  const me = c.get("userId"), id = c.req.param("id"), seen = getProject(id, me);
  if (seen && !seen.mine) {
    if (body.actions_everywhere === undefined || Object.keys(body).length !== 1) return c.json({ error: "only its owner changes it" }, 403);
    return c.json(setEverywhere(id, me, body.actions_everywhere));
  }
  const res = updateProject(c.req.param("id"), c.get("userId"), body);
  if (!res) return c.json({ error: "Not found" }, 404);
  if ("errors" in res) return c.json({ error: "invalid context", details: res.errors }, 400);
  return c.json(res);
});

// A note of the member's, filed in a project of theirs or taken out of it.
projects.put("/:id/notes/:slug", (c) => {
  const p = fileNote(c.req.param("id"), c.get("userId"), c.req.param("slug"));
  return p ? c.json(p) : c.json({ error: "Not found" }, 404);
});
projects.delete("/:id/notes/:slug", (c) => {
  const p = takeOutNote(c.req.param("id"), c.get("userId"), c.req.param("slug"));
  return p ? c.json(p) : c.json({ error: "Not found" }, 404);
});

// Who it is shared with. The owner asks someone in; they, or the one asked,
// take them out. A guest too, when the two may reach each other.
projects.post("/:id/people", async (c) => {
  const me = c.get("userId"), id = c.req.param("id"), who = String(((await c.req.json().catch(() => null)) ?? {}).member_id ?? "");
  const did = invite(me, id, who);
  if (did === "not_found") return c.json({ error: "Not found" }, 404);
  if (did === "unknown") return c.json({ error: "Unknown member" }, 400);
  if (did === "no_folder") return c.json({ error: "no_folder" }, 409);
  const p = getProject(id, me)!;
  if (did === "invited") void pushToUser(who, { title: p.name, body: t(memberLocale(who).slice(0, 2), "push.entry_shared", p.owner.name), app: "maurice" });
  return c.json(p);
});
projects.delete("/:id/people/:member", (c) => {
  const me = c.get("userId"), id = c.req.param("id");
  return takeOut(me, id, c.req.param("member")) ? c.json({ project: getProject(id, me) }) : c.json({ error: "Not found" }, 404);
});
// The notes of someone who is no longer in it, taken out by its owner.
projects.delete("/:id/people/:member/notes", async (c) => {
  const me = c.get("userId"), p = getProject(c.req.param("id"), me), who = c.req.param("member");
  if (!p?.mine || !gone(p, provider()).some((x) => x.id === who)) return c.json({ error: "Not found" }, 404);
  // What they wrote with others: its owner says so, or it waits.
  const said = c.req.query("together"), together = said === "keep" || said === "erase" ? said : "wait";
  return (await takeOutNotes(me, p.id, who, together)) ? c.json({ ok: true }) : c.json({ error: "failed" }, 500);
});
projects.get("/:id/changes", (c) => {
  const p = getProject(c.req.param("id"), c.get("userId"));
  return p ? c.json({ changes: changesOf(p.id, c.get("userId")) }) : c.json({ error: "Not found" }, 404);
});

// Its folder: `"new"` for one that bears its name, the id of one the member
// has, or null for none.
projects.put("/:id/folder", async (c) => {
  const folder = ((await c.req.json().catch(() => null)) ?? {}).folder;
  if (folder !== null && typeof folder !== "string") return c.json({ error: "folder must be an id, \"new\" or null" }, 400);
  await upToDate([c.get("userId")]);
  const id = c.req.param("id"), did = setProjectFolder(c.get("userId"), id, folder);
  if (did === "not_found") return c.json({ error: "Not found" }, 404);
  if (did === "refused") return c.json({ error: "not a folder a project can have" }, 409);
  return c.json(getProject(id, c.get("userId")));
});

// What of the library belongs there, by the kinds of document chosen.
projects.get("/:id/gather", async (c) => {
  await upToDate([c.get("userId")]);
  const g = await gather(c.get("userId"), c.req.param("id"));
  return g ? c.json(g) : c.json({ error: "Not found" }, 404);
});
projects.put("/:id/gather", async (c) => {
  const kinds = ((await c.req.json().catch(() => null)) ?? {}).kinds;
  if (!Array.isArray(kinds)) return c.json({ error: "kinds must be a list" }, 400);
  if (!chooseKinds(c.get("userId"), c.req.param("id"), kinds)) return c.json({ error: "Not found" }, 404);
  return c.json(await gather(c.get("userId"), c.req.param("id")));
});
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
projects.post("/:id/gather/move", async (c) => {
  const body = (await c.req.json().catch(() => null)) ?? {};
  await upToDate([c.get("userId")]);
  const r = await moveGathered(c.get("userId"), c.req.param("id"), ids(body.items), ids(body.skip));
  if (r === "not_found") return c.json({ error: "Not found" }, 404);
  if (r === "no_folder") return c.json({ error: "no_folder" }, 409);
  return c.json(r);
});

projects.onError((e, c) => {
  if (e instanceof LibraryUnavailable) return c.json({ error: "library_unavailable" }, 503);
  if (e instanceof DiskRefused) return c.json({ error: "disk_refused" }, 409);
  throw e;
});

// What a view draws with (services/actions): Chart.js and D3, as published.
projects.get("/libraries/:name", (c) => {
  const js = viewLibrary(c.req.param("name"));
  return js ? c.body(js, 200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "private, max-age=31536000, immutable" }) : c.json({ error: "Not found" }, 404);
});

// Its versions (services/projectVersions.ts). To its owner: the last one, what
// waits to be published, and who left notes behind them. To the others: what
// waits for their yes.
projects.get("/:id/version", async (c) => {
  const me = c.get("userId"), p = getProject(c.req.param("id"), me);
  if (!p) return c.json({ error: "Not found" }, 404);
  await upToDate([me]);
  const last = latest(p.id, build), version = last && { number: last.number, note: last.note, published_at: last.published_at };
  return c.json(p.mine
    ? { version, pending: toPublish(me, p), waiting: null, shared: isShared(p.id), gone: gone(p, provider()) }
    : { version: p.waiting ? null : version, pending: null, waiting: news(p.id, me), shared: true, gone: [] });
});
projects.post("/:id/version", async (c) => {
  const me = c.get("userId"), p = getProject(c.req.param("id"), me), { hash, note = "" } = (await c.req.json().catch(() => null)) ?? {};
  if (!p) return c.json({ error: "Not found" }, 404);
  if (!p.mine) return c.json({ error: "only its owner publishes it" }, 403);
  if (typeof hash !== "string" || typeof note !== "string" || note.length > 1_000) return c.json({ error: "hash required, note of 1000 characters at most" }, 400);
  await upToDate([me]);
  const did = publishNow(me, p, hash, note);
  if (typeof did === "string") return c.json({ error: did }, 409);
  void tellVersion(p);
  return c.json({ number: did });
});
projects.post("/:id/version/accept", async (c) => {
  const me = c.get("userId"), p = getProject(c.req.param("id"), me), { number } = (await c.req.json().catch(() => null)) ?? {};
  if (!p) return c.json({ error: "Not found" }, 404);
  return acceptVersion(p.id, me, Number(number)) ? c.json(getProject(p.id, me)) : c.json({ error: "changed" }, 409);
});
// Its owner's turns run the files as they are, for a few hours.
projects.put("/:id/developing", async (c) => {
  const me = c.get("userId"), p = getProject(c.req.param("id"), me), { on, hash } = (await c.req.json().catch(() => null)) ?? {};
  if (!p) return c.json({ error: "Not found" }, 404);
  if (!p.mine) return c.json({ error: "only its owner does" }, 403);
  if (typeof on !== "boolean") return c.json({ error: "on must be true or false" }, 400);
  // What will run without having been published is shown to them first.
  if (on && !p.developing_until) {
    await upToDate([me]);
    const waits = toPublish(me, p);
    if (waits && waits.hash !== hash) return c.json({ error: "changed", pending: waits }, 409);
  }
  await inTurn(p.id, async () => setDeveloping(me, p.id, on));
  return c.json(getProject(p.id, me));
});

// What others propose to change in its actions (services/projectProposals.ts):
// to its owner what waits for their answer, and all there is to see of one;
// to the others what became of their own.
projects.get("/:id/proposals", async (c) => {
  const me = c.get("userId"), p = getProject(c.req.param("id"), me);
  return p ? c.json({ proposals: proposalsOf(p, me) }) : c.json({ error: "Not found" }, 404);
});
projects.get("/:id/proposals/:proposal", async (c) => {
  const me = c.get("userId"), p = getProject(c.req.param("id"), me);
  await upToDate([me]);
  const seen = p && seeProposal(p, c.req.param("proposal"));
  return seen ? c.json(seen) : c.json({ error: "Not found" }, 404);
});
// Their owner's word, given in the app and not by a connected tool.
projects.post("/:id/proposals/:proposal/:what{try|publish|refuse}", async (c) => {
  const me = c.get("userId"), p = getProject(c.req.param("id"), me), id = c.req.param("proposal"), what = c.req.param("what");
  if (viaApiToken(c)) return c.json({ error: "session_required" }, 403);
  if (!p?.mine) return c.json({ error: "Not found" }, 404);
  const body = (await c.req.json().catch(() => null)) ?? {}, who = authorOf(p.id, id);
  const tell = (key: string) => { if (who && who !== me) void pushToUser(who, { title: p.name, body: t(memberLocale(who).slice(0, 2), key as any, p.owner.name), app: "maurice" }); };
  await upToDate([me]);
  if (what === "try") return (await inTurn(p.id, async () => tryProposal(p, id, body.on === true))) ? c.json(getProject(p.id, me)) : c.json({ error: "Not found" }, 404);
  if (what === "refuse") {
    if (!(await inTurn(p.id, async () => refuse(p, id, body.why)))) return c.json({ error: "Not found" }, 404);
    tell("push.project_proposal_refused");
    return c.json(getProject(p.id, me));
  }
  if (typeof body.also_hash !== "string" || (body.note !== undefined && (typeof body.note !== "string" || body.note.length > 1_000))) return c.json({ error: "also_hash required" }, 400);
  const did = await inTurn(p.id, async () => publishProposal(p, id, body.also_hash, body.note ?? ""));
  if (typeof did === "string") return c.json({ error: did }, did === "gone" ? 404 : did === "failed" ? 500 : 409);
  // Whoever is in the project is told a version waits, its author like the others.
  void tellVersion(p);
  return c.json({ number: did });
});

// The actions: to its owner those in its folder, published or not; to the
// others those they said yes to. And the way of the app's build 102 to publish.
projects.get("/:id/actions", async (c) => {
  const me = c.get("userId"), p = getProject(c.req.param("id"), me);
  if (!p) return c.json({ error: "Not found" }, 404);
  await upToDate([me]);
  return c.json({ actions: (p.mine ? allActions(me, p).map((a) => ({ ...shown(a), missing: missing(p.id, a.tools) })) : actionsOf(me, p).map(shown)) });
});
projects.put("/:id/approvals", async (c) => {
  const me = c.get("userId"), p = getProject(c.req.param("id"), me);
  if (!p) return c.json({ error: "Not found" }, 404);
  if (!p.mine) return c.json({ error: "only its owner publishes it" }, 403);
  const given = ((await c.req.json().catch(() => null)) ?? {}).actions;
  if (!Array.isArray(given) || !given.length || given.length > 1_000 || !given.every((a) => typeof a?.id === "string" && typeof a.hash === "string")) return c.json({ error: "actions required" }, 400);
  await upToDate([me]);
  const was = latest(p.id, build)?.number;
  if (!approveActions(me, p, given)) return c.json({ error: "changed" }, 409);
  if (latest(p.id, build)?.number !== was) void tellVersion(p);
  return c.json({ ok: true });
});

// A view of the project's runs one of its actions (services/actions): the
// answer goes back to it as an MCP tool result, a failure included.
projects.post("/:id/actions/:slug", async (c) => {
  const me = c.get("userId"), p = getProject(c.req.param("id"), me);
  await upToDate([me]);
  // What another member shares and keeps from the AI provider stays out here
  // too: the database these actions fill is read by those Maurice calls.
  const to = provider() ?? "", a = p && actionsOf(me, p, to).find((x) => x.slug === c.req.param("slug"));
  if (!p || !a) return c.json({ error: "Not found" }, 404);
  const body = await c.req.json().catch(() => ({}));
  try { return c.json(await runAction(me, p, a, body?.input, to, { pressed: body?.pressed === true && !viaApiToken(c) })); }
  catch (e: any) { return c.json({ content: [{ type: "text", text: String(e?.message ?? e) }], isError: true }); }
});

// Its screens: their titles and badges, and one as it is now. A screen that
// fails is a 200 whose result says why, as for a view's actions.
projects.get("/:id/screens", async (c) => {
  const me = c.get("userId"), p = getProject(c.req.param("id"), me);
  if (!p) return c.json({ error: "Not found" }, 404);
  await upToDate([me]);
  return c.json({ screens: screensOf(me, p, provider() ?? "") });
});
projects.post("/:id/screens/:slug", async (c) => {
  const me = c.get("userId"), p = getProject(c.req.param("id"), me);
  await upToDate([me]);
  const s = p && (await openScreen(me, p, c.req.param("slug"), provider() ?? ""));
  return s ? c.json(s) : c.json({ error: "Not found" }, 404);
});

// When its actions run by themselves: its owner's to see and to set.
const owned = (c: any) => { const p = getProject(c.req.param("id"), c.get("userId")); return p?.mine ? p : null; };
projects.get("/:id/schedules", async (c) => {
  const p = owned(c);
  if (!p) return c.json({ error: "Not found" }, 404);
  await upToDate([c.get("userId")]);
  return c.json({ schedules: schedulesOf(p) });
});
projects.put("/:id/schedules/:action", async (c) => {
  const p = owned(c), body = await c.req.json().catch(() => null), plan = planOf(body);
  if (!p) return c.json({ error: "Not found" }, 404);
  if (!plan || typeof body.on !== "boolean") return c.json({ error: "every (day, week, month), days, at (HH:MM) and on required" }, 400);
  const s = setSchedule(p, c.req.param("action"), plan, body.on);
  return s ? c.json(s) : c.json({ error: "Not found" }, 404);
});
projects.post("/:id/schedules/:action/run", async (c) => {
  const p = owned(c), s = p && (await runNow(p, c.req.param("action")));
  return s ? c.json(s) : c.json({ error: "Not found" }, 404);
});

// They said yes, in the app's own window, to a message an action put forward.
projects.post("/:id/sends/:token", async (c) => {
  if (viaApiToken(c)) return c.json({ error: "session_required" }, 403);
  const me = c.get("userId"), p = getProject(c.req.param("id"), me);
  return p ? c.json(await sendHeld(me, p, c.req.param("token"))) : c.json({ error: "Not found" }, 404);
});

// The functions of its owner's tools its actions may call (services/actions/
// tools.ts), each switched on by name, with the actions that say they use it;
// and what was changed with them. The owner's to see, and to say in the app:
// not for a connected tool.
projects.get("/:id/tools", async (c) => {
  const p = owned(c);
  if (!p) return c.json({ error: "Not found" }, 404);
  await upToDate([c.get("userId")]);
  const uses = allActions(p.owner.id, p), on = switchedOn(p.id), trusted = believed(p.id), all = await toolsOf(p.owner.id).catch(() => null);
  const by = (name: string) => uses.filter((a) => a.tools.includes(name)).map((a) => a.title), there = new Set(all?.flatMap((t) => t.functions.map((f) => f.name)));
  return c.json({
    available: all !== null, shared: isShared(p.id), on,
    tools: (all ?? []).map((t) => ({ ...t, functions: t.functions.map((f) => ({ name: f.name, description: f.description, changes: f.changes && !trusted.includes(f.name), ...(f.says ? { says: true } : {}), on: on.includes(f.name), used_by: by(f.name) })) })),
    // Switched on or asked for, and not there now.
    away: [...new Set([...on, ...uses.flatMap((a) => a.tools)])].filter((n) => !there.has(n)).map((name) => ({ name, on: on.includes(name), used_by: by(name) })),
    uses: usesOf(p.id),
  });
});
projects.put("/:id/tools", async (c) => {
  const p = owned(c), body = (await c.req.json().catch(() => null)) ?? {}, given = body.on, names = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 1_000 && v.every((n) => typeof n === "string");
  if (!p) return c.json({ error: "Not found" }, 404);
  if (viaApiToken(c)) return c.json({ error: "session_required" }, 403);
  if (!names(given) || (body.believe !== undefined && !names(body.believe))) return c.json({ error: "on required: the names of the functions" }, 400);
  try { await switchOn(p, given, body.believe); } catch { return c.json({ error: "unavailable" }, 503); }
  return c.json({ on: switchedOn(p.id) });
});

// What a member has Maurice asked again by itself: each their own, in a
// project they are in, and seen by nobody else.
const within = (c: any) => { const p = getProject(c.req.param("id"), c.get("userId")); return p && (p.state === "active" || p.state === "done") ? p : null; };
projects.get("/:id/requests", (c) => {
  const p = within(c);
  return p ? c.json({ requests: requestsOf(p.id, c.get("userId")) }) : c.json({ error: "Not found" }, 404);
});
const saveOne = async (c: any) => {
  const p = within(c), body = await c.req.json().catch(() => null), plan = planOf(body), text = typeof body?.text === "string" ? body.text.trim() : "";
  if (!p) return c.json({ error: "Not found" }, 404);
  if (!plan || typeof body.on !== "boolean" || !text || text.length > TEXT) return c.json({ error: `text (${TEXT} characters at most), every (day, week, month), days, at (HH:MM) and on required` }, 400);
  const id = c.req.param("request") ?? null, r = saveRequest(p.id, c.get("userId"), id, { text, plan, on: body.on, origin: requestOrigin(c.req) });
  return r ? c.json(r) : id ? c.json({ error: "Not found" }, 404) : c.json({ error: "Too many requests in this project" }, 409);
};
projects.post("/:id/requests", saveOne);
projects.put("/:id/requests/:request", saveOne);
projects.delete("/:id/requests/:request", (c) =>
  deleteRequest(c.req.param("id"), c.get("userId"), c.req.param("request")) ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404));
// The answer is read in the conversation, as it comes.
projects.post("/:id/requests/:request/run", (c) => {
  const p = within(c), run = p && askNow(p.id, c.get("userId"), c.req.param("request"));
  if (run === "busy") return c.json({ error: "A reply is already in progress" }, 409);
  return run ? c.json({ conversation_id: run.conversation_id }) : c.json({ error: "Not found" }, 404);
});

// What the actions keep: how large it is, the copies made of it, and the way back to one.
projects.get("/:id/database", (c) => {
  const p = getProject(c.req.param("id"), c.get("userId"));
  return p?.mine ? c.json({ database: databaseState(c.get("userId"), p.id) }) : c.json({ error: "Not found" }, 404);
});
projects.post("/:id/database/restore", async (c) => {
  const me = c.get("userId"), p = getProject(c.req.param("id"), me), { copy } = await c.req.json().catch(() => ({}));
  const done = p?.mine && typeof copy === "string" && (await inTurn(p.id, async () => restoreDatabase(me, p.id, copy)));
  return done ? c.json({ database: databaseState(me, p.id) }) : c.json({ error: "Not found" }, 404);
});

projects.delete("/:id", (c) =>
  deleteProject(c.req.param("id"), c.get("userId")) ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404));

export default projects;
