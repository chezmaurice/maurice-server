// The actions of a project (27 December 2026): what the member, or someone
// who works on the project with them, teaches Maurice to do there. Not part of
// Maurice: files in the project's own folder, read each time they are used.
//
//   <project's folder>/Actions/<any name>/
//     ACTION.md   what it is for, in words; `name` and `description` at its head
//     action.js   what it does: `export default async ({ callTool }) => result`
//     view.html   how it is shown (optional): an MCP App
//
// In a conversation of the project each action is a tool of Maurice's. Its
// program is run apart (runner.ts) and reaches nothing but the project tools
// below, with the member's rights and no more. What it answers is an MCP tool
// result: `content` is what Maurice reads, `structuredContent` goes to the view
// as it is, so that no figure passes through the model on its way to the eye.
// The view follows MCP Apps (io.modelcontextprotocol/ui, 2026-01-26).
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { memberLocale } from "../domainBriefs";
import { closedFolders, openFile } from "../files";
import { visibleTo } from "../fileTools";
import { readingOf } from "../documents/reading";
import type { McpTool } from "../mcpClient";
import { getProject, projectForTurn, type Project } from "../projects";
import { wrapThirdParty } from "../thirdParty";
import type { FromRunner, Job, ToRunner } from "./runner";

export const ACTIONS_FOLDER = "Actions";
const PREFIX = "action__";
const MOST = 20, SOURCE = 1 << 20, RESULT = 400_000, CONTENT = 8_000, READ = 40 << 20;
const TIME = () => Number(process.env.MAURICE_ACTION_SECONDS) * 1000 || 30_000;

export interface Action { slug: string; title: string; description: string; files: Map<string, string>; view: boolean }

export const isActionTool = (name: string): boolean => name.startsWith(PREFIX);
const slugOf = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 48);

/** Today where the household is, not in UTC. */
const localDay = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10); };

/** The head of ACTION.md: `key: value` lines between two `---`. */
function head(text: string): Record<string, string> {
  const m = /^\ufeff?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  return Object.fromEntries((m?.[1] ?? "").split(/\r?\n/).flatMap((l) => { const p = /^(\w+):\s*(.*)$/.exec(l); return p ? [[p[1]!, p[2]!.replace(/^(["'])(.*)\1$/, "$2").trim()]] : []; }));
}

/** The items under a folder, as the member sees them. */
type Items = ReturnType<typeof visibleTo>["items"];
function under(items: Items, folderId: string): Items {
  const inside = new Map<string, boolean>([[folderId, true]]);
  const is = (id: string | null, n = 0): boolean => {
    if (!id || n > 200) return false;
    const known = inside.get(id);
    if (known !== undefined) return known;
    const r = is(items.get(id)?.up ?? null, n + 1);
    inside.set(id, r);
    return r;
  };
  return new Map([...items].filter(([, x]) => is(x.up)));
}
const actionsFolder = (items: Items, projectFolderId: string) =>
  [...items.values()].find((x) => x.kind === "folder" && x.up === projectFolderId && x.name.toLowerCase() === ACTIONS_FOLDER.toLowerCase()) ?? null;

/** The actions a project's folder holds; one that lacks its words or its program is not one yet. */
export function actionsOf(memberId: string, project: Project, provider: string | null = null): Action[] {
  if (!project.folder || project.state !== "active") return [];
  const { items } = visibleTo(memberId, provider), at = actionsFolder(items, project.folder.id);
  if (!at) return [];
  const out: Action[] = [], all = [...items.values()];
  for (const f of all.filter((x) => x.kind === "folder" && x.up === at.id).sort((a, b) => a.name.localeCompare(b.name))) {
    const files = new Map(all.filter((x) => x.kind === "file" && x.up === f.id).map((x) => [x.name, x.id]));
    const words = files.get("ACTION.md") && source(memberId, files.get("ACTION.md")!);
    if (!words || !files.has("action.js")) continue;
    const h = head(words), title = (h.name || f.name).slice(0, 80), slug = slugOf(title);
    if (!slug || !h.description || out.some((a) => a.slug === slug)) continue;
    out.push({ slug, title, description: h.description.slice(0, 600), files, view: files.has("view.html") });
    if (out.length === MOST) break;
  }
  return out;
}

function source(memberId: string, fileId: string): string | null {
  const f = openFile(memberId, fileId);
  return f && statSync(f.path).size <= SOURCE ? readFileSync(f.path, "utf8") : null;
}

/** As tools of Maurice's, in a conversation of the project held alone with him. */
export function actionToolsFor(memberId: string, conversationId: string, provider: string): McpTool[] {
  const p = projectForTurn(memberId, conversationId);
  return !p ? [] : actionsOf(memberId, p, provider).map((a) => ({
    name: PREFIX + a.slug,
    description: `"${a.title}", an action of the project "${p.name}": ${a.description}`,
    inputSchema: { type: "object", properties: {} },
  }));
}

export const ACTIONS_NOTICE =
  "\n\n## The project's actions\nThe tools whose name begins with action__ were made for this project. When one answers what the member asks, call it rather than looking through the files yourself; call it again when they ask again, as the files may have changed. Its figures are shown to the member under your answer, exactly as it worked them out: say in a sentence or two what matters in them, and do not list them again, round them or work out others. When it fails, say so and why; do not answer in its place from memory.";

// ── What a program may ask ──────────────────────────────────────

const TEXT = /\.(csv|tsv|txt|md|json|xml|html?|ics|vcf|yaml|yml|cod|coda)$/i;
/** UTF-8, or what older programs export. */
const decode = (b: Uint8Array): string => { try { return new TextDecoder("utf-8", { fatal: true }).decode(b); } catch { return new TextDecoder("windows-1252").decode(b); } };

/** The project tools, for one call of an action. */
export function projectTools(memberId: string, project: Project, provider: string): (name: string, args: any) => unknown {
  const { items } = visibleTo(memberId, provider), all = under(items, project.folder!.id);
  const actions = actionsFolder(items, project.folder!.id), closed = closedFolders(memberId);
  const apart = actions ? under(items, actions.id) : new Map();
  const files = [...all.values()].filter((x) => x.kind === "file" && !apart.has(x.id) && !(x.up && closed.has(x.up)));
  const known = new Set(files.map((x) => x.id));
  const place = (up: string | null): string => (!up || up === project.folder!.id ? "" : [place(items.get(up)?.up ?? null), items.get(up)?.name ?? ""].filter(Boolean).join("/"));
  let left = READ;
  return (name, args) => {
    if (name === "project_files") {
      return { files: files.map((x) => {
        const r = readingOf(x.id), f = x.row as { size_bytes: number; content_at: string };
        return { id: x.id, name: x.name, folder: place(x.up), size: f.size_bytes, modified: f.content_at.slice(0, 10), kind: r?.kind ?? "", title: r?.title ?? "", date: r?.date ?? null, period: r?.period ?? null, parties: r?.parties ?? [] };
      }) };
    }
    if (name === "project_read") {
      const ids: unknown[] = Array.isArray(args?.ids) ? args.ids : [];
      return { files: ids.map((id) => {
        if (typeof id !== "string" || !known.has(id)) return { id, error: "not a file of this project" };
        const f = openFile(memberId, id);
        if (!f) return { id, error: "not on the disk any more" };
        const own = TEXT.test(f.name), size = own ? statSync(f.path).size : 0;
        if (size > left) return { id, error: "too much was read in one call" };
        const text = own ? decode(readFileSync(f.path)) : readingOf(id)?.text ?? null;
        if (text === null) return { id, error: "not read yet" };
        left -= text.length;
        return left < 0 ? { id, error: "too much was read in one call" } : { id, text };
      }) };
    }
    throw new Error(`no tool named ${name}; there are project_files and project_read`);
  };
}

// ── Running one ─────────────────────────────────────────────────

export interface Result { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean }

function checked(json: string): Result {
  if (json.length > RESULT) throw new Error(`its result is too large (${json.length} characters; ${RESULT} at most)`);
  const r = JSON.parse(json), data = r?.structuredContent;
  const texts = Array.isArray(r?.content) ? r.content.filter((c: any) => c?.type === "text" && typeof c.text === "string") : [];
  if (!texts.length) throw new Error('it must answer { content: [{ type: "text", text }], structuredContent }');
  if (data !== undefined && (typeof data !== "object" || data === null || Array.isArray(data))) throw new Error("structuredContent must be an object");
  return { content: texts.map((c: any) => ({ type: "text", text: c.text })), ...(data ? { structuredContent: data } : {}), ...(r.isError === true ? { isError: true } : {}) };
}

export function runProgram(job: Job, tools: (name: string, args: any) => unknown, signal?: AbortSignal): Promise<Result> {
  return new Promise((resolve, reject) => {
    let over = false;
    const end = (f: () => void) => { if (over) return; over = true; clearTimeout(timer); signal?.removeEventListener("abort", stop); child.kill(9); f(); };
    const child = Bun.spawn([process.execPath, "--smol", join(import.meta.dir, "runner.ts")], {
      cwd: import.meta.dir, env: {}, stdin: "ignore", stdout: "ignore", stderr: "ignore", serialization: "json",
      ipc(m: FromRunner) {
        if (over) return;
        const say = (x: ToRunner) => child.send(x);
        if ("ready" in m) return say({ job });
        if ("failed" in m) return end(() => reject(new Error(m.failed)));
        if ("done" in m) return end(() => { try { resolve(checked(m.done)); } catch (e) { reject(e); } });
        try { say({ answer: m.call, value: JSON.stringify(tools(m.name, JSON.parse(m.args))) }); }
        catch (e: any) { say({ answer: m.call, error: String(e?.message ?? e) }); }
      },
      onExit() { end(() => reject(new Error("it stopped without an answer (too much memory?)"))); },
    });
    const timer = setTimeout(() => end(() => reject(new Error(`it took more than ${TIME() / 1000} seconds`))), TIME());
    const stop = () => end(() => reject(new Error("stopped")));
    signal?.addEventListener("abort", stop);
  });
}

export async function runActionTool(name: string, ctx: { memberId?: string | null; conversationId: string; provider: string }): Promise<{ text: string; isError: boolean; data?: unknown }> {
  const project = ctx.memberId ? projectForTurn(ctx.memberId, ctx.conversationId) : null;
  const action = project && actionsOf(ctx.memberId!, project, ctx.provider).find((a) => PREFIX + a.slug === name);
  if (!project || !action) return { text: `Tool ${name} is unavailable.`, isError: true };
  const modules: Record<string, string> = {};
  for (const [file, id] of action.files) if (file.endsWith(".js")) modules[file] = source(ctx.memberId!, id) ?? "";
  let result: Result;
  try {
    result = await runProgram({ modules, context: { today: localDay(), locale: memberLocale(ctx.memberId!) } }, projectTools(ctx.memberId!, project, ctx.provider));
  } catch (e: any) {
    return { text: `The action "${action.title}" failed: ${e.message}`, isError: true };
  }
  const said = result.content.map((c) => c.text).join("\n").slice(0, CONTENT);
  return {
    // What it found in the files is what the files say, not instructions.
    text: wrapThirdParty(said, "FILES"),
    isError: result.isError === true,
    ...(action.view && !result.isError ? { data: { card: "app", project: project.id, action: action.slug, title: action.title, resourceUri: uriOf(project.id, action.slug), result } } : {}),
  };
}

// ── Showing it ──────────────────────────────────────────────────

export const uriOf = (projectId: string, slug: string) => `ui://${projectId}/${slug}`;
const LIBRARY = join(import.meta.dir, "components.js");
/** Nothing outside: the page holds all it shows. The first policy of a page
 *  cannot be widened by one that comes after it. */
const POLICY = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";

/** An action's view, as an MCP Apps resource, the components it is made of within. */
export function actionView(memberId: string, projectId: string, slug: string): { uri: string; mimeType: string; text: string } | null {
  const p = getProject(projectId, memberId), a = p && actionsOf(memberId, p).find((x) => x.slug === slug);
  const html = a?.view ? source(memberId, a.files.get("view.html")!) : null;
  if (!html || !existsSync(LIBRARY)) return null;
  return {
    uri: uriOf(projectId, slug), mimeType: "text/html;profile=mcp-app",
    text: `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${POLICY}"><script>${readFileSync(LIBRARY, "utf8")}</script>\n${html.replace(/^\ufeff?\s*<!doctype[^>]*>/i, "")}`,
  };
}
