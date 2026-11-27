/**
 * The routes the server mounts, read from index.ts: every `app.route(prefix,
 * router)` with the router's own table, and every route index.ts declares
 * itself. Read from the source so that a route added tomorrow is in the list
 * without anyone remembering to add it to a test.
 */
import fs from "node:fs";
import path from "node:path";

export type MountedRoute = { method: string; path: string; from: string };

const INDEX = path.resolve(import.meta.dir, "../index.ts");

export async function mountedRoutes(): Promise<{ routes: MountedRoute[]; unresolved: string[] }> {
  const src = fs.readFileSync(INDEX, "utf8");
  // name → module, for default and named imports alike.
  const modules = new Map<string, { file: string; exported: string }>();
  for (const m of src.matchAll(/^import\s+(\w+)\s+from\s+"(\.[^"]+)"/gm)) modules.set(m[1]!, { file: m[2]!, exported: "default" });
  for (const m of src.matchAll(/^import\s+(?:\w+\s*,\s*)?\{([^}]+)\}\s+from\s+"(\.[^"]+)"/gm)) {
    for (const part of m[1]!.split(",")) {
      const [exported, local] = part.trim().split(/\s+as\s+/);
      if (exported) modules.set((local ?? exported).trim(), { file: m[2]!, exported: exported.trim() });
    }
  }
  const routes: MountedRoute[] = [];
  const unresolved: string[] = [];
  for (const m of src.matchAll(/^app\.route\(\s*"([^"]*)"\s*,\s*(\w+)\s*\)/gm)) {
    const [, prefix, name] = m as unknown as [string, string, string];
    const mod = modules.get(name);
    if (!mod) { unresolved.push(`${prefix} (${name})`); continue; }
    const router = (await import(path.resolve(path.dirname(INDEX), mod.file)))[mod.exported];
    if (!router?.routes) { unresolved.push(`${prefix} (${name})`); continue; }
    for (const r of router.routes as { method: string; path: string }[]) {
      if (r.method === "ALL" && r.path.endsWith("*")) continue; // a middleware, not an endpoint
      const full = (prefix === "/" ? "" : prefix) + (r.path === "/" ? "" : r.path);
      routes.push({ method: r.method, path: full || "/", from: mod.file });
    }
  }
  for (const m of src.matchAll(/^app\.(get|post|put|patch|delete|all)\(\s*"([^"]+)"/gm)) {
    routes.push({ method: m[1]!.toUpperCase(), path: m[2]!, from: "index.ts" });
  }
  const seen = new Set<string>();
  return {
    routes: routes.filter((r) => { const k = `${r.method} ${r.path}`; if (seen.has(k)) return false; seen.add(k); return true; }),
    unresolved,
  };
}
