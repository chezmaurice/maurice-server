/**
 * A household may link pages of its own into src/pages from outside the
 * repository — a private overlay, for the engine it runs at home. None of it
 * belongs on a published site: a build that is not the engine's drops every
 * page that came from such a link, whatever the page does or shows.
 */
import type { AstroIntegration } from "astro";
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The route of every link under a pages directory: `fr/reves` for
 *  `fr/reves` → elsewhere, `tasks` for `tasks.astro` → elsewhere. A link is
 *  not followed: what is behind it is the overlay's business. */
export function overlayRoutes(pagesDir: string, under = ""): string[] {
  const out: string[] = [];
  let names: string[] = [];
  try { names = readdirSync(join(pagesDir, under)); } catch { return out; }
  for (const name of names) {
    const rel = under ? `${under}/${name}` : name;
    const stat = lstatSync(join(pagesDir, rel));
    if (stat.isSymbolicLink()) out.push(rel.replace(/\.(astro|md|mdx|html|ts|js)$/, ""));
    else if (stat.isDirectory()) out.push(...overlayRoutes(pagesDir, rel));
  }
  return out;
}

export default function privateOverlay(): AstroIntegration {
  let pagesDir = "";
  return {
    name: "private-overlay",
    hooks: {
      "astro:config:done": ({ config }) => {
        pagesDir = join(fileURLToPath(config.srcDir), "pages");
      },
      "astro:build:done": ({ dir, logger }) => {
        // The engine (WEB_SSR) serves the household itself, behind its sign-in.
        if (process.env.WEB_SSR === "1") return;
        const dist = fileURLToPath(dir);
        const routes = overlayRoutes(pagesDir);
        for (const route of routes) {
          rmSync(join(dist, route), { recursive: true, force: true });
          rmSync(join(dist, `${route}.html`), { force: true });
        }
        if (routes.length) logger.info(`withheld ${routes.length} private page(s) from the published site`);
      },
    },
  };
}
