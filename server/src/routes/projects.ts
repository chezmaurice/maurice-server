import { Hono } from "hono";
import { requireAuth } from "../middleware/auth";
import {
  createProject, deleteProject, getProject, isProjectState, listProjects,
  projectConversations, updateProject, type ProjectInput,
} from "../services/projects";
import { chooseKinds, gather, moveGathered, setProjectFolder } from "../services/projectFiles";
import { DiskRefused, LibraryUnavailable } from "../services/files";
import { upToDate } from "../services/libraryWatch";
import { BANK_SCREEN, bankScreen, projectScreens } from "../services/bankScreen";

// The member's projects (services/projects.ts). Private to whoever made them:
// anyone else gets the 404 of an id that does not exist. Filing a conversation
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
  if (body.state !== undefined && !isProjectState(body.state)) return "unknown state";
  return null;
}

projects.get("/", (c) => c.json(listProjects(c.get("userId"))));

projects.get("/:id", (c) => {
  const p = getProject(c.req.param("id"), c.get("userId"));
  if (!p) return c.json({ error: "Not found" }, 404);
  return c.json({ ...p, items: projectConversations(p.id, c.get("userId")), screens: projectScreens(c.get("userId"), p.folder?.id ?? null) });
});

// A screen of the project (services/bankScreen.ts): a page complete in itself,
// which reaches nothing and is told its colours by the app showing it.
projects.get("/:id/screens/:screen", async (c) => {
  const me = c.get("userId");
  await upToDate([me]);
  const p = getProject(c.req.param("id"), me);
  const page = p && c.req.param("screen") === BANK_SCREEN ? bankScreen(me, p.folder?.id ?? null, { bg: c.req.query("bg"), ink: c.req.query("ink"), accent: c.req.query("accent") }) : null;
  if (!page) return c.json({ error: "Not found" }, 404);
  c.header("Content-Security-Policy", page.policy);
  c.header("Cache-Control", "private, no-store");
  return c.html(page.html);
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
  const res = updateProject(c.req.param("id"), c.get("userId"), body);
  if (!res) return c.json({ error: "Not found" }, 404);
  if ("errors" in res) return c.json({ error: "invalid context", details: res.errors }, 400);
  return c.json(res);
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

projects.delete("/:id", (c) =>
  deleteProject(c.req.param("id"), c.get("userId")) ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404));

export default projects;
