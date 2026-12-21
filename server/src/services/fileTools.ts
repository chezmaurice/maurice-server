/**
 * Maurice in the member's files: finding, reading and tidying them.
 *
 * Offered only in a conversation the member holds alone with Maurice — what
 * is in their files is not for a room to hear — and only when there is
 * something to see. He holds the member's own rights and no more
 * (services/files.ts), less two things: he deletes nothing, and a move that
 * lets more people see an item is refused until it is asked for by name.
 *
 * What another member shares, or added to a shared folder, goes to the turn's
 * provider only on that member's own yes (INV-IA-01); otherwise Maurice is
 * told that something is withheld, not what.
 */
import { readFileSync, statSync } from "node:fs";
import { extractText, getDocumentProxy } from "unpdf";
import db from "../db";
import { aiAllowed } from "./aiConsent";
import {
  audience, createFolder, libraryView, openFile, updateFile, updateFolder, QuotaExceeded,
  type FileRow, type FolderRow,
} from "./files";
import type { McpTool } from "./mcpClient";
import { wrapThirdParty } from "./thirdParty";
import { getUser } from "./users";

export const BROWSE_FILES_TOOL = "browse_files";
export const READ_FILE_TOOL = "read_file";
export const ARRANGE_FILES_TOOL = "arrange_files";
const NAMES = new Set([BROWSE_FILES_TOOL, READ_FILE_TOOL, ARRANGE_FILES_TOOL]);
export const isFileTool = (name: string): boolean => NAMES.has(name);

const MAX_LISTED = 250;
const MAX_CHARS = 30_000;
const MAX_STEPS = 100;
const MAX_PDF_BYTES = 25 * 1024 * 1024;

type Item = { kind: "folder" | "file"; id: string; name: string; up: string | null; owner: string; row: FolderRow | FileRow };

/** What the member sees, by id, less what may not go to this provider. */
function visible(memberId: string, provider: string): { items: Map<string, Item>; withheld: number } {
  const v = libraryView(memberId);
  const all: (Item & { added_by: string | null })[] = [
    ...v.folders.map((f) => ({ kind: "folder" as const, id: f.id, name: f.name, up: f.parent_id, owner: memberId, row: f, added_by: null })),
    ...v.files.map((f) => ({ kind: "file" as const, id: f.id, name: f.name, up: f.folder_id, owner: memberId, row: f, added_by: null })),
    ...v.shared.folders.map((f) => ({ kind: "folder" as const, id: f.id, name: f.name, up: f.parent_id, owner: f.owner_id, row: f, added_by: f.added_by })),
    ...v.shared.files.map((f) => ({ kind: "file" as const, id: f.id, name: f.name, up: f.folder_id, owner: f.owner_id, row: f, added_by: f.added_by })),
  ];
  const yes = new Map<string, boolean>([[memberId, true]]);
  const may = (who: string | null) => {
    if (!who) return true;
    if (!yes.has(who)) yes.set(who, aiAllowed(who, provider));
    return yes.get(who)!;
  };
  // In one's own folders, what someone else added is theirs to say yes for too.
  const adders = new Map(v.files.length || v.folders.length ? addersIn(memberId) : []);
  const kept = all.filter((x) => may(x.owner) && may(x.added_by ?? adders.get(x.id) ?? null));
  return { items: new Map(kept.map(({ added_by, ...x }) => [x.id, x])), withheld: all.length - kept.length };
}

/** Who last wrote each item of an owner's library, where it is known. */
function addersIn(ownerId: string): [string, string][] {
  return (db.query(
    `SELECT id, COALESCE(content_by, added_by) AS who FROM files WHERE user_id = ?1 AND COALESCE(content_by, added_by) IS NOT NULL
     UNION ALL SELECT id, added_by AS who FROM folders WHERE user_id = ?1 AND added_by IS NOT NULL`,
  ).all(ownerId) as { id: string; who: string }[]).map((r) => [r.id, r.who]);
}

/** The three tools, when the member has files or is shared some. */
export function fileToolsFor(memberId: string): McpTool[] {
  const some = db.query(
    `SELECT 1 FROM files WHERE user_id = ?1 AND trashed_at IS NULL UNION ALL SELECT 1 FROM folders WHERE user_id = ?1 AND trashed_at IS NULL
     UNION ALL SELECT 1 FROM library_shares WHERE member_id = ?1 LIMIT 1`,
  ).get(memberId);
  return some ? TOOLS : [];
}

const TOOLS: McpTool[] = [
  {
    name: BROWSE_FILES_TOOL,
    description:
      "List the member's files and folders — their own, and those other members share with them — as a tree with each item's id, size and date. " +
      "Give `query` to find items by name, `folder_id` to see one folder only; with neither, the whole library, cut when it is long.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words of the name to look for." },
        folder_id: { type: "string", description: "Only what this folder holds." },
      },
    },
  },
  {
    name: READ_FILE_TOOL,
    description:
      "Read the text of one of the member's files, by its id from browse_files: text, Markdown, CSV and PDF with a text layer. " +
      "A long file comes in parts: ask again with `from`. A picture or a scan cannot be read this way; the member can attach it to the conversation for you to look at.",
    inputSchema: {
      type: "object",
      properties: {
        file_id: { type: "string" },
        from: { type: "number", description: "The character to start from, as given at the end of the previous part." },
      },
      required: ["file_id"],
    },
  },
  {
    name: ARRANGE_FILES_TOOL,
    description:
      "Tidy the member's files: make folders, move and rename. Steps run in order and each says how it went. It deletes nothing. " +
      "Use it when the member asks you to file, sort or rename. For more than a few items, first tell them in the thread how you mean to arrange things and wait for their yes; to know what a document is, read it rather than guess from its name. " +
      "A move that would let more people see an item is refused until you add `visible_to_others: true`: do so only when the member themselves asked for that destination.",
    inputSchema: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          description: `Up to ${MAX_STEPS} steps.`,
          items: {
            type: "object",
            properties: {
              do: { type: "string", enum: ["new_folder", "move", "rename"] },
              id: { type: "string", description: "The file or folder to move or rename." },
              name: { type: "string", description: "The new folder's name, or the new name. Keep a file's extension." },
              to: { type: "string", description: "Where: a folder's id, the `as` of a folder made in an earlier step, or \"root\" for the top of the member's own library." },
              as: { type: "string", description: "For new_folder: a short name by which later steps of this call refer to it." },
              visible_to_others: { type: "boolean" },
            },
            required: ["do"],
          },
        },
      },
      required: ["steps"],
    },
  },
];

export const FILE_TOOLS_NOTICE =
  `\n\n## Files\nYou can also look through the member's own files and those shared with them (browse_files), read one (read_file) and tidy them (arrange_files). Look there when they speak of a document they keep — an invoice, a contract, a statement — before asking them for it.`;

export interface FileToolOutcome { text: string; isError: boolean }

const nameOf = (id: string) => getUser(id)?.display_name ?? "another member";
const size = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

function line(x: Item, depth: number): string {
  const pad = "  ".repeat(depth);
  if (x.kind === "folder") return `${pad}[folder] ${x.name} — ${x.id}`;
  const f = x.row as FileRow;
  return `${pad}${x.name} — ${x.id} — ${size(f.size_bytes)}, ${f.content_at.slice(0, 10)}`;
}

function pathOf(items: Map<string, Item>, x: Item): string {
  const parts: string[] = [];
  for (let at = x.up ? items.get(x.up) : undefined, hops = 0; at && hops < 100; hops++) {
    parts.unshift(at.name);
    at = at.up ? items.get(at.up) : undefined;
  }
  return parts.join(" / ");
}

const fold = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

function browse(memberId: string, provider: string, input: any): FileToolOutcome {
  const { items, withheld } = visible(memberId, provider);
  const note = withheld ? `\n(${withheld} item(s) shared by or with members who have not agreed to this model's provider are withheld from you. If asked, say so.)` : "";
  const words = fold(String(input?.query ?? "")).split(/\s+/).filter(Boolean);
  const within = input?.folder_id ? String(input.folder_id) : null;
  if (within && items.get(within)?.kind !== "folder") return { text: "No folder with that id is visible here.", isError: true };
  const kids = new Map<string | null, Item[]>();
  for (const x of items.values()) {
    // A parent that is withheld or out of view: the item stands at the top.
    const up = x.up && items.has(x.up) ? x.up : null;
    (kids.get(up) ?? kids.set(up, []).get(up)!).push(x);
  }
  const order = (a: Item, b: Item) => (a.kind !== b.kind ? (a.kind === "folder" ? -1 : 1) : a.name.localeCompare(b.name));
  const out: string[] = [];
  let left = 0;
  const push = (l: string) => { if (out.length < MAX_LISTED) out.push(l); else left++; };
  const walk = (up: string | null, depth: number, keep: (x: Item) => boolean = () => true) => {
    for (const x of (kids.get(up) ?? []).filter(keep).sort(order)) {
      push(line(x, depth));
      if (x.kind === "folder" && depth < 50) walk(x.id, depth + 1);
    }
  };
  if (words.length) {
    const inside = (x: Item) => !within || pathIds(items, x).includes(within);
    for (const x of [...items.values()].filter((i) => inside(i) && words.every((w) => fold(i.name).includes(w))).sort(order)) {
      const where = pathOf(items, x);
      push(`${line(x, 0)}${where ? ` — in ${where}` : ""}${x.owner !== memberId ? ` — shared by ${nameOf(x.owner)}` : ""}`);
    }
  } else if (within) {
    walk(within, 0);
  } else {
    push("The member's own files:");
    walk(null, 1, (x) => x.owner === memberId);
    for (const owner of new Set([...items.values()].map((x) => x.owner).filter((o) => o !== memberId))) {
      push(`Shared by ${nameOf(owner)}:`);
      walk(null, 1, (x) => x.owner === owner);
    }
  }
  if (!out.length) return { text: `Nothing found.${note}`, isError: false };
  const more = left ? `\n… and ${left} more: narrow it with folder_id or query.` : "";
  return { text: wrapThirdParty(out.join("\n") + more, "FILES") + note, isError: false };
}

function pathIds(items: Map<string, Item>, x: Item): string[] {
  const ids: string[] = [];
  for (let at = x.up, hops = 0; at && hops < 100; hops++) { ids.push(at); at = items.get(at)?.up ?? null; }
  return ids;
}

async function read(memberId: string, provider: string, input: any): Promise<FileToolOutcome> {
  const id = String(input?.file_id ?? "");
  const item = visible(memberId, provider).items.get(id);
  const f = item?.kind === "file" ? openFile(memberId, id) : null;
  if (!item || !f) return { text: "No file with that id is visible here. Use browse_files for the ids.", isError: true };
  let text: string;
  if (f.kind === "text") {
    text = readFileSync(f.path, "utf8");
  } else if (f.kind === "pdf") {
    if (statSync(f.path).size > MAX_PDF_BYTES) return { text: `"${f.name}" is too large a PDF to read here.`, isError: true };
    try {
      const pdf = await getDocumentProxy(new Uint8Array(readFileSync(f.path)));
      try {
        const pages = (await extractText(pdf, { mergePages: false })).text as string[];
        text = pages.map((t, i) => (pages.length > 1 && t.trim() ? `## Page ${i + 1}\n\n${t}` : t).replace(/[ \t]+/g, " ").trim()).filter(Boolean).join("\n\n");
      } finally { await Promise.resolve((pdf as any).cleanup?.()).catch(() => {}); }
    } catch { return { text: `"${f.name}" could not be read as a PDF.`, isError: true }; }
    if (text.replace(/## Page \d+/g, "").trim().length < 20) {
      return { text: `"${f.name}" holds pictures of pages, with no text to read (a scan). The member can attach it to this conversation for you to look at.`, isError: false };
    }
  } else {
    return { text: `"${f.name}" is not a kind of file you can read here (text, Markdown, CSV and PDF are). ${f.kind === "img" ? "The member can attach the picture to this conversation for you to look at." : "Say so; do not guess what it holds."}`, isError: false };
  }
  const from = Math.max(0, Math.floor(Number(input?.from) || 0));
  const part = text.slice(from, from + MAX_CHARS);
  const rest = from + part.length < text.length ? `\n(Cut at character ${from + part.length} of ${text.length}: ask again with from=${from + part.length} for what follows.)` : "";
  return { text: wrapThirdParty(`${f.name}\n\n${part}`, "FILES") + rest, isError: false };
}

function arrange(memberId: string, provider: string, input: any): FileToolOutcome {
  const steps = Array.isArray(input?.steps) ? input.steps : [];
  if (!steps.length) return { text: "No step was given.", isError: true };
  if (steps.length > MAX_STEPS) return { text: `At most ${MAX_STEPS} steps at once: nothing was done. Do it in several calls.`, isError: true };
  const { items } = visible(memberId, provider);
  const made = new Map<string, string>();
  const out: string[] = [];
  let done = 0;
  const where = (to: unknown): string | null | undefined => {
    const t = String(to ?? "root").trim();
    if (!t || t === "root") return null;
    const id = made.get(t) ?? t;
    return items.get(id)?.kind === "folder" ? id : undefined;
  };
  const people = (ids: string[]) => ids.filter((m) => m !== memberId).map(nameOf).join(", ");
  steps.forEach((s: any, i: number) => {
    const say = (t: string) => out.push(`${i + 1}. ${t}`);
    try {
      if (s?.do === "new_folder") {
        const to = where(s.to);
        if (to === undefined) return say("not done: no such destination folder.");
        const f = createFolder(memberId, to, String(s.name ?? ""));
        if (!f) return say("not done: a folder needs a name.");
        items.set(f.id, { kind: "folder", id: f.id, name: f.name, up: to, owner: to ? items.get(to)!.owner : memberId, row: f });
        if (s.as) made.set(String(s.as).trim(), f.id);
        done++;
        return say(`folder "${f.name}" made — ${f.id}`);
      }
      const x = items.get(made.get(String(s?.id ?? "")) ?? String(s?.id ?? ""));
      if (!x) return say("not done: no item with that id is visible here.");
      if (s.do === "rename") {
        const r = x.kind === "folder" ? updateFolder(memberId, x.id, { name: String(s.name ?? "") }) : updateFile(memberId, x.id, { name: String(s.name ?? "") });
        if (!r) return say(`"${x.name}" not renamed: a name is missing, or it is the shared item itself, which only its owner renames.`);
        const before = x.name;
        x.name = r.name;
        done++;
        return say(`"${before}" renamed "${r.name}"`);
      }
      if (s.do === "move") {
        const to = where(s.to);
        if (s.to === undefined || to === undefined) return say(`"${x.name}" not moved: no such destination folder.`);
        const owner = to ? items.get(to)!.owner : memberId;
        const sees = new Set([x.owner, ...audience(x.kind, x.id)]);
        const fresh = [...new Set([owner, ...(to ? audience("folder", to) : [])])].filter((m) => !sees.has(m));
        if (fresh.length && s.visible_to_others !== true) {
          return say(`"${x.name}" not moved: in that folder ${people(fresh)} would see it too. If the member asked for this very destination, do it again with visible_to_others: true; otherwise ask them.`);
        }
        const r = x.kind === "folder" ? updateFolder(memberId, x.id, { parent_id: to }) : updateFile(memberId, x.id, { folder_id: to });
        if (!r) return say(`"${x.name}" not moved: a folder cannot go inside itself, and what another member shares stays within what they share.`);
        const handed = owner !== x.owner;
        x.up = to;
        x.owner = owner;
        done++;
        return say(`"${x.name}" moved to ${to ? `"${items.get(to)!.name}"` : "the top of the library"}${handed ? `; it now belongs to ${nameOf(owner)}, who shares that folder` : ""}${fresh.length ? `; ${people(fresh)} can now see it` : ""}`);
      }
      return say("not done: `do` is new_folder, move or rename.");
    } catch (e) {
      if (e instanceof QuotaExceeded) return say("not done: the folder's owner has no room left for it.");
      throw e;
    }
  });
  return { text: `${done} of ${steps.length} step(s) done.\n${out.join("\n")}`, isError: done === 0 };
}

/** Run one of the three for the member whose turn it is. */
export async function runFileTool(name: string, input: any, ctx: { memberId?: string | null; provider: string; alone: boolean }): Promise<FileToolOutcome> {
  if (!ctx.memberId || !ctx.alone) return { text: `Tool ${name} is unavailable.`, isError: true };
  if (name === BROWSE_FILES_TOOL) return browse(ctx.memberId, ctx.provider, input);
  if (name === READ_FILE_TOOL) return read(ctx.memberId, ctx.provider, input);
  return arrange(ctx.memberId, ctx.provider, input);
}
