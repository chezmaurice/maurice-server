import { Hono } from "hono";
import { requireAuth } from "../middleware/auth";
import {
  createProject, deleteProject, getProject, isProjectState, listProjects,
  projectConversations, updateProject, type ProjectInput,
} from "../services/projects";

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
  const res = updateProject(c.req.param("id"), c.get("userId"), body);
  if (!res) return c.json({ error: "Not found" }, 404);
  if ("errors" in res) return c.json({ error: "invalid context", details: res.errors }, 400);
  return c.json(res);
});

projects.delete("/:id", (c) =>
  deleteProject(c.req.param("id"), c.get("userId")) ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404));

export default projects;
