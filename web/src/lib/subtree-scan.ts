import fs from "node:fs";
import path from "node:path";
import { sectionDir, type NoteSection } from "./garden";
// @ts-ignore — a plain .mjs remark plugin, with no types of its own
import { resolveWikiTarget } from "../plugins/remark-cross-ref.mjs";

export interface SubtreeNode {
  slug: string;
  title: string;
  isMoc: boolean;
  icon?: string;
  url: string;
  missing?: boolean;
  children: SubtreeNode[];
}

const WIKI_RE = /\[\[([a-z0-9-]+)(?:\|[^\]]+)?\]\]/g;

interface Frontmatter {
  title: string;
  flags: string[];
  isMoc: boolean;
  icon?: string;
}

function parseFlags(val: string): string[] {
  // Flow style: [public, moc, encrypted]
  const flow = val.match(/^\[([^\]]*)\]$/);
  if (flow) {
    return flow[1].split(",").map(s => s.trim()).filter(Boolean);
  }
  return [];
}

function parseFrontmatter(raw: string): { fm: Frontmatter; body: string } | null {
  const match = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return null;
  const lines = match[1].split("\n");
  let title = "";
  let flags: string[] = [];
  let icon: string | undefined;
  for (const line of lines) {
    const kv = line.match(/^(\w+):\s*(.+)$/);
    if (!kv) continue;
    const [, key, val] = kv;
    if (key === "title") title = val.replace(/^["']|["']$/g, "");
    else if (key === "flags") flags = parseFlags(val.trim());
    else if (key === "icon") icon = val.replace(/^["']|["']$/g, "").trim();
  }
  // Also handle block-style flags (- moc)
  const blockFlagsMatch = match[1].match(/^flags:\s*\n((?:\s*-\s*.+\n?)*)/m);
  if (blockFlagsMatch) {
    flags = blockFlagsMatch[1].match(/^\s*-\s*(.+)$/gm)?.map(l => l.replace(/^\s*-\s*/, "").trim()) ?? [];
  }
  const isMoc = flags.includes("moc");
  return { fm: { title, flags, isMoc, icon: icon || undefined }, body: match[2] };
}

function resolveFile(contentBase: string, locale: string, slug: string): string | null {
  for (const ext of [".md", ".mdx"]) {
    const p = path.join(contentBase, locale, `${slug}${ext}`);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** What a visitor may be told of: published, and not an encrypted note. */
const named = (flags: string[]) => flags.includes("public") && !flags.includes("encrypted");

function buildNode(
  slug: string,
  locale: string,
  contentBase: string,
  visited: Set<string>,
  owner: boolean,
  section: NoteSection = "notes",
): SubtreeNode | null {
  if (visited.has(slug)) {
    return { slug, title: slug, isMoc: false, url: `/${locale}/${section}/${slug}`, children: [] };
  }
  visited.add(slug);

  const filePath = resolveFile(contentBase, locale, slug);
  if (!filePath) {
    // Not a note: a fiche or a card of another collection, as the body's own
    // links resolve it (the mail index lists the people's fiches, which live
    // in people/). Its address is that collection's, its title its own.
    const elsewhere = resolveWikiTarget(slug, locale, path.join(contentBase, locale, `${slug}.md`));
    if (elsewhere && elsewhere.hit.collection !== section) {
      let title = slug;
      let flags: string[] = [];
      try {
        const file = path.join(path.dirname(contentBase), elsewhere.hit.collection, elsewhere.hit.locale, `${slug}.md`);
        const fm = parseFrontmatter(fs.readFileSync(file, "utf-8"))?.fm;
        title = fm?.title || slug;
        flags = fm?.flags ?? [];
      } catch {
        // The index saw it a moment ago; the name it was linked by will do.
      }
      if (!owner && !named(flags)) return null;
      return { slug, title, isMoc: false, url: elsewhere.url, children: [] };
    }
    // A name that leads nowhere is still a name the owner wrote.
    if (!owner) return null;
    return { slug, title: slug, isMoc: false, url: `/${locale}/${section}/${slug}`, missing: true, children: [] };
  }

  const raw = fs.readFileSync(filePath, "utf-8");
  const parsed = parseFrontmatter(raw);
  if (!parsed) {
    return owner ? { slug, title: slug, isMoc: false, url: `/${locale}/${section}/${slug}`, children: [] } : null;
  }

  const { fm, body } = parsed;
  // A visitor's tree holds what was published; a private note under a
  // published map is not named, and nothing below it is followed.
  if (!owner && !named(fm.flags)) return null;
  const node: SubtreeNode = {
    slug,
    title: fm.title,
    isMoc: fm.isMoc,
    icon: fm.icon,
    url: `/${locale}/${section}/${slug}`,
    children: [],
  };

  // Only recurse into children for MOCs
  if (fm.isMoc) {
    const childSlugs: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = WIKI_RE.exec(body)) !== null) {
      if (!childSlugs.includes(m[1])) childSlugs.push(m[1]);
    }
    node.children = childSlugs
      .map((s) => buildNode(s, locale, contentBase, visited, owner, section))
      .filter((n): n is SubtreeNode => n !== null);
  }

  return node;
}

/** `owner`: the garden's owner is reading; anyone else gets the published part of the tree. */
export function scanSubtree(rootSlug: string, locale: string, owner = false, section: NoteSection = "notes"): SubtreeNode | null {
  const contentBase = sectionDir(section);
  if (!resolveFile(contentBase, locale, rootSlug)) return null;
  return buildNode(rootSlug, locale, contentBase, new Set(), owner, section);
}

export function countNodes(node: SubtreeNode): number {
  return 1 + node.children.reduce((sum, c) => sum + countNodes(c), 0);
}
