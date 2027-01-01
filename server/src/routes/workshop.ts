import { Hono } from "hono";
import { join } from "node:path";
import { createMiddleware } from "hono/factory";
import { memberLocale } from "../services/domainBriefs";
import { inTurn } from "../services/actions/database";
import { toldOf } from "../services/actions/tools";
import { t } from "../services/i18n";
import { upToDate } from "../services/libraryWatch";
import { getProject, listProjects, type Project } from "../services/projects";
import { latest } from "../services/projectVersions";
import { build } from "../services/actions";
import { proposalsOf, propose, withdraw } from "../services/projectProposals";
import { pushToUser } from "../services/push";
import { endTerminal, memberOfTerminal } from "../services/terminals";
import { getUser, householdInfo } from "../services/users";
import { databaseFor, documentPath, documentsOf, heldActions, sha } from "../services/workshop";

// What a terminal signed in from elsewhere reaches (docs/terminal.md), and all
// it reaches: the projects of its member and those shared with them, to be
// copied; and a place to put down a change for the project's owner to look at.
// Nothing here writes in a project, publishes or runs anything. Only a token of
// scope `projects` opens it, and that token opens nothing else.

const workshop = new Hono();
workshop.use("/*", createMiddleware(async (c, next) => {
  const auth = c.req.header("Authorization") ?? "", who = auth.startsWith("Bearer ") ? await memberOfTerminal(auth.slice(7)) : null;
  const user = who && getUser(who.member);
  if (!who || !user) return c.json({ error: "sign in again" }, 401);
  c.set("userId", who.member); c.set("userRole", user.role as "admin" | "standard" | "guest"); c.set("deviceId", null); c.set("apiTokenScope", "projects");
  c.header("Cache-Control", "no-store");
  await next();
}));

const open = (p: Project | null): p is Project => !!p?.folder && p.state === "active";
const mayRead = (c: any): Project | null => { const p = getProject(c.req.param("id"), c.get("userId")); return open(p) ? p : null; };

workshop.get("/", (c) => c.json({ member: getUser(c.get("userId"))!.display_name, household: householdInfo().name,
  projects: listProjects(c.get("userId")).filter(open).map((p) => ({ id: p.id, name: p.name, owner: p.owner.name, mine: p.mine })) }));

/** What its actions run on here, for the copy to run them the same way. */
workshop.get("/engine", async (c) => c.json({ files: Object.fromEntries(await Promise.all(["runner.ts", "authors.ts", "components.js"].map(async (n) => [n, await Bun.file(join(import.meta.dir, "../services/actions", n)).text()]))) }));

workshop.get("/projects/:id", async (c) => {
  const me = c.get("userId"), p = mayRead(c);
  if (!p) return c.json({ error: "Not found" }, 404);
  await upToDate([p.owner.id]);
  const documents = documentsOf(p, me);
  if (!documents) return c.json({ error: "closed" }, 403);
  const base = databaseFor(p, me);
  return c.json({
    id: p.id, name: p.name, owner: p.owner.name, mine: p.mine, version: latest(p.id, build)?.number ?? null, documents,
    actions: [...heldActions(p).actions].map(([folder, h]) => ({ folder, files: Object.fromEntries([...h.files].map(([n, f]) => [n, f.text])) })),
    database: base instanceof Uint8Array ? sha(base) : null, database_withheld: base === "withheld",
    proposals: proposalsOf({ ...p, mine: false }, me),
    // What the actions may call beyond the project, described and never called from there.
    tools: toldOf(p.id),
  });
});
workshop.get("/projects/:id/documents/:file", (c) => {
  const p = mayRead(c), at = p && documentPath(p, c.get("userId"), c.req.param("file"));
  return at ? new Response(Bun.file(at), { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" } }) : c.json({ error: "Not found" }, 404);
});
workshop.get("/projects/:id/database", async (c) => {
  const p = mayRead(c), b = p && (await inTurn(p.id, async () => databaseFor(p, c.get("userId"))));
  return b instanceof Uint8Array ? new Response(b as any, { headers: { "Content-Type": "application/octet-stream" } }) : c.json({ error: "Not found" }, 404);
});

workshop.post("/projects/:id/proposals", async (c) => {
  const me = c.get("userId"), p = mayRead(c);
  if (!p) return c.json({ error: "Not found" }, 404);
  if (Number(c.req.header("Content-Length") ?? 0) > 16 << 20) return c.json({ error: "too_large" }, 413);
  const body = (await c.req.json().catch(() => null)) ?? {};
  await upToDate([p.owner.id]);
  const did = propose(p, me, body.note, body.actions);
  if ("error" in did) return c.json(did, did.error === "changed" ? 409 : 400);
  if (!p.mine) void pushToUser(p.owner.id, { title: p.name, body: t(memberLocale(p.owner.id).slice(0, 2), "push.project_proposal", getUser(me)!.display_name), app: "maurice", project: p.id });
  return c.json(did, 201);
});
workshop.delete("/projects/:id/proposals/:proposal", (c) => {
  const p = mayRead(c);
  return p && withdraw(p.id, c.get("userId"), c.req.param("proposal")) ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404);
});

/** The terminal signs itself out. */
workshop.delete("/session", async (c) => {
  const who = (await memberOfTerminal((c.req.header("Authorization") ?? "").slice(7)))!;
  return c.json({ ok: endTerminal(who.member, who.id) });
});

export default workshop;
