/**
 * Maurice in the member's files: finding, reading and tidying them.
 *
 * Offered only in a conversation the member holds alone with Maurice — what
 * is in their files is not for a room to hear — and only when there is
 * something to see. He holds the member's own rights and no more
 * (services/files.ts), less two things: he deletes no file, and a move that
 * lets more people see an item is refused until it is asked for by name. What
 * he arranged in one call is undone in one call (services/fileBatches.ts).
 *
 * What another member shares, or added to a shared folder, goes to the turn's
 * provider only on that member's own yes (INV-IA-01); otherwise Maurice is
 * told that something is withheld, not what.
 */
import db from "../db";
import { aiAllowed } from "./aiConsent";
import { apartFolders, attachmentsView } from "./attachments";
import {
  audience, clearEmpty, closedFolders, createFolder, hashOf, isClosed, itemNow, libraryView, openFile, taught, updateFile, updateFolder, writerOf,
  DiskRefused, LibraryUnavailable, QuotaExceeded,
  type FileRow, type FolderRow,
} from "./files";
import { copiesOf } from "./copies";
import { keepBatch, listBatches, undoBatch, type Done } from "./fileBatches";
import { canExtract, extract, isPicture } from "./documents/extract";
import { findByContent, MAX_SCAN_PAGES, mayRead, readingOf, scanText, shortCards } from "./documents/reading";
import { ownersSeenBy, upToDate } from "./libraryWatch";
import { ACCOUNTING_KINDS, KINDS } from "./documents/kinds";
import { adoptFolder, chooseKinds, gather, setProjectFolder } from "./projectFiles";
import type { McpTool } from "./mcpClient";
import { wrapThirdParty } from "./thirdParty";
import { getUser } from "./users";

export const BROWSE_FILES_TOOL = "browse_files";
export const READ_FILE_TOOL = "read_file";
export const ARRANGE_FILES_TOOL = "arrange_files";
export const DUPLICATE_FILES_TOOL = "duplicate_files";
export const SHOW_FILE_TOOL = "show_file";
export const GATHER_FILES_TOOL = "gather_for_project";
const NAMES = new Set([GATHER_FILES_TOOL, SHOW_FILE_TOOL, BROWSE_FILES_TOOL, READ_FILE_TOOL, ARRANGE_FILES_TOOL, DUPLICATE_FILES_TOOL]);
export const isFileTool = (name: string): boolean => NAMES.has(name);

const MAX_LISTED = 250;
const MAX_CHARS = 30_000;
const MAX_STEPS = 100;
const MAX_ITEMS = 3000;
const HASH_MS = 45_000;
const MAX_PDF_BYTES = 25 * 1024 * 1024;

type Item = { kind: "folder" | "file"; id: string; name: string; up: string | null; owner: string; row: FolderRow | FileRow };

/** What the member sees, by id, less what may not go to this provider (null: to none). */
export function visibleTo(memberId: string, provider: string | null): { items: Map<string, Item>; withheld: number } {
  const v = libraryView(memberId);
  const all: Item[] = [
    ...v.folders.map((f) => ({ kind: "folder" as const, id: f.id, name: f.name, up: f.parent_id, owner: memberId, row: f })),
    ...v.files.map((f) => ({ kind: "file" as const, id: f.id, name: f.name, up: f.folder_id, owner: memberId, row: f })),
    ...v.shared.folders.map((f) => ({ kind: "folder" as const, id: f.id, name: f.name, up: f.parent_id, owner: f.owner_id, row: f })),
    ...v.shared.files.map((f) => ({ kind: "file" as const, id: f.id, name: f.name, up: f.folder_id, owner: f.owner_id, row: f })),
  ];
  const yes = new Map<string, boolean>([[memberId, true]]);
  const may = (who: string | null) => {
    if (!who || provider === null) return true;
    if (!yes.has(who)) yes.set(who, aiAllowed(who, provider));
    return yes.get(who)!;
  };
  // Whoever wrote last says yes for their words, in whosever folder they are.
  const writers = new Map([...new Set(all.map((x) => x.owner))].flatMap(writersIn));
  const kept = all.filter((x) => may(x.owner) && may(writers.get(x.id) ?? null));
  return { items: new Map(kept.map((x) => [x.id, x])), withheld: all.length - kept.length };
}

/** Who last wrote each item of an owner's library, where it is known. */
function writersIn(ownerId: string): [string, string][] {
  return (db.query(
    `SELECT id, COALESCE(content_by, added_by) AS who FROM files WHERE user_id = ?1 AND COALESCE(content_by, added_by) IS NOT NULL
     UNION ALL SELECT id, added_by AS who FROM folders WHERE user_id = ?1 AND added_by IS NOT NULL`,
  ).all(ownerId) as { id: string; who: string }[]).map((r) => [r.id, r.who]);
}

/** The tools, when the member has files or is shared some. */
export function fileToolsFor(memberId: string): McpTool[] {
  const some = db.query(
    `SELECT 1 FROM files WHERE user_id = ?1 AND trashed_at IS NULL UNION ALL SELECT 1 FROM folders WHERE user_id = ?1 AND trashed_at IS NULL
     UNION ALL SELECT 1 FROM library_shares WHERE member_id = ?1 LIMIT 1`,
  ).get(memberId);
  if (!some) return [];
  const projects = db.query(`SELECT 1 FROM projects WHERE member_id = ? AND state = 'active' LIMIT 1`).get(memberId);
  return projects ? [...TOOLS, GATHER_TOOL] : TOOLS;
}

const TOOLS: McpTool[] = [
  {
    name: BROWSE_FILES_TOOL,
    description:
      "List the member's files and folders — their own, and those other members share with them — as a tree with each item's id, size and date. " +
      "Give `query` to find items by name and, for the documents you have read before, by what they are: their type, the people and firms in them, their matter, their words. Try a synonym when nothing fits. `folder_id` shows one folder only; with neither, the whole library, in parts when it is long (ask again with `from`). A document you have read before is followed by what it is: → type · title · its date · the period it covers. " +
      "Before arranging a large library, start with `overview: true`: how many files of which types and years, and what each folder holds, without the list of files.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to look for: \"articles of association Duval\", \"electricity bill March\"." },
        folder_id: { type: "string", description: "Only what this folder holds." },
        overview: { type: "boolean", description: "Counts by type, year and folder instead of the files." },
        from: { type: "number", description: "The line to start from, as given at the end of the previous part." },
      },
    },
  },
  {
    name: READ_FILE_TOOL,
    description:
      "Read one of the member's files, by its id from browse_files: text, PDF, Word, Excel, PowerPoint, OpenDocument, and the text of a scan or a photo. " +
      "A long file comes in parts: ask again with `from`. What is marked [private] cannot be read: the member closed it to you.",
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
      "Tidy the member's files: make folders, move and rename. These are real folders on a disk. Steps run in order and each says how it went. It deletes no file. " +
      "`move_all` moves many files at once by type, year or words of the name: prefer it to a move per file. Give a folder that is a program's own or a code repository (marked [kept whole]) a place as it is. " +
      "Once a sorting is done, `clear_empty` sends the folders left with nothing in them to the trash. To take back all that was arranged for one request of the member's, call again with only `undo`: `last`, or the number the answer gave. " +
      "What is marked [attachments] holds what was attached to conversations, a folder for each: it empties itself. Leave it out of a sorting unless the member asks; a file worth keeping is kept by moving it out of there. " +
      "Use it when the member asks you to file, sort or rename. For more than a few items, first tell them in the thread how you mean to arrange things and wait for their yes; what a document is, browse_files says after its name once you have read it; read those it says nothing of, rather than guess from a name that does not tell. " +
      "A move that would let more people see an item is refused until you add `visible_to_others: true`: do so only when the member themselves asked for that destination.",
    inputSchema: {
      type: "object",
      properties: {
        undo: { type: "string", description: "The number of a former call to take back, given alone." },
        steps: {
          type: "array",
          description: `Up to ${MAX_STEPS} steps.`,
          items: {
            type: "object",
            properties: {
              do: { type: "string", enum: ["new_folder", "move", "move_all", "rename", "clear_empty"] },
              id: { type: "string", description: "The file or folder to move or rename; for clear_empty, the folder to look under (itself included), or \"root\"." },
              name: { type: "string", description: "The new folder's name, or the new name. Keep a file's extension." },
              to: { type: "string", description: "Where: a folder's id, the `as` of a folder made in an earlier step, or \"root\" for the top of the member's own library." },
              as: { type: "string", description: "For new_folder: a short name by which later steps of this call refer to it." },
              visible_to_others: { type: "boolean" },
              in: { type: "string", description: "For move_all: the folder whose files are meant, or \"root\"." },
              deep: { type: "boolean", description: "For move_all: also the files of the folders below it." },
              types: { type: "array", items: { type: "string" }, description: "For move_all: extensions, such as [\"pdf\", \"docx\"]." },
              words: { type: "string", description: "For move_all: words that are all in the name." },
              year: { type: "number", description: "For move_all: the year the content was last written." },
            },
            required: ["do"],
          },
        },
      },
    },
  },
  {
    name: DUPLICATE_FILES_TOOL,
    description:
      "Find the member's files that are the same byte for byte, under whatever names. It compares and removes nothing: which copy to keep is the member's to say, and they send the others to the trash themselves, in the app: Settings → Library → Spare copies, which proposes which one stays: that one comes first here, marked [kept]; a set with none so marked is not proposed there. [other number] marks one whose name bears another number for the same content, as 28.pdf with the content of 27.pdf: the document it should hold may be missing, so say it before anything is thrown away. On a Mac that holds the library in a folder of its own, the spare ones carry a Finder tag.",
    inputSchema: { type: "object", properties: { folder_id: { type: "string", description: "Only among what this folder holds." } } },
  },
];

const GATHER_TOOL: McpTool = {
  name: GATHER_FILES_TOOL,
  description:
    "Find what of the member's library belongs in a project's folder, by kinds of document: it answers at once from what you read before, whatever the names, and moves nothing. Use it when they ask to put in a project all that has to do with something — accounts, insurance, a tenancy — rather than browse the whole library. " +
    "A folder nearly all of whose documents are of those kinds comes as one, to be moved as it is; the others come one by one. Tell the member what you propose, folder by folder, with what else a folder holds and how much of it is not read, and wait for their yes; then do it with arrange_files: one move per line of this list the member agreed to, with the id given there, and nothing else. A folder takes along all below it, in the order the member gave it: never move its subfolders or files as well. " +
    "They have the same list, to tick and move themselves, in the app: the project's page → Folder. With `make_folder`, a project without a folder is given one that bears its name: only when the member asked for it.",
  inputSchema: {
    type: "object",
    properties: {
      project: { type: "string", description: "The project's name; without it, the one this conversation is in." },
      kinds: { type: "array", items: { type: "string", enum: KINDS }, description: `The kinds of document that belong there. For accounts: ${[...ACCOUNTING_KINDS].join(", ")}. Without it, the kinds last chosen.` },
      make_folder: { type: "boolean" },
    },
  },
};

async function gatherFor(memberId: string, provider: string, input: any, here?: string | null): Promise<FileToolOutcome> {
  const mine = db.query(`SELECT id, name FROM projects WHERE member_id = ? AND state = 'active' ORDER BY name`).all(memberId) as { id: string; name: string }[];
  const asked = fold(String(input?.project ?? "").trim());
  const p = asked ? mine.find((x) => fold(x.name) === asked) ?? (() => { const near = mine.filter((x) => fold(x.name).includes(asked)); return near.length === 1 ? near[0] : undefined; })() : mine.find((x) => x.id === here);
  if (!p) return { text: `Say which project with \`project\`. The member's projects: ${mine.map((x) => `"${x.name}"`).join(", ")}. A new one is made by the member, in the app: Projects → New project.`, isError: true };
  if (Array.isArray(input?.kinds)) chooseKinds(memberId, p.id, input.kinds);
  let g = (await gather(memberId, p.id))!;
  if (!g.folder && input?.make_folder === true && setProjectFolder(memberId, p.id, "new", true) !== "ok") return { text: "The folder could not be made, or one of that name has an Actions folder in it: then the member chooses it on the project's page.", isError: true };
  // Less what may not go to this provider.
  const { items } = visibleTo(memberId, provider);
  g = (await gather(memberId, p.id, (id) => items.has(id)))!;
  if (!g.reading) return { text: "The member has not turned on the reading of their documents (Settings → Library → Maurice reads your documents): you do not know what they are. Say so; browse_files still shows the names.", isError: true };
  const to = g.folder ? `The folder of "${p.name}": "${[...g.folder.path, g.folder.name].join(" / ")}" — ${g.folder.id}, ${g.folder.files} file(s)${g.folder.shared_with.length ? `; SHARED with ${g.folder.shared_with.join(", ")}, who will see all that goes in: say so` : ""}.`
    : `"${p.name}" has no folder yet: offer to make it, and on their yes call this again with make_folder: true.`;
  const on = g.kinds.filter((k) => k.on);
  if (!on.length) return { text: `${to}\nNo kind of document was chosen. Found outside it: ${g.kinds.map((k) => `${k.kind} ${k.count}`).join(", ") || "nothing read yet"}.`, isError: false };
  const lines = g.items.slice(0, MAX_LISTED).map((x) => {
    const where = x.path.length ? ` — in ${x.path.join(" / ")}` : "", marks = `${x.copy ? " [spare copy: leave it]" : ""}${x.skipped ? " [left aside by the member]" : ""}`;
    if (x.is === "file") return `${x.name} — ${x.id}${where} → ${x.what}${marks}`;
    return `[folder] ${x.name} — ${x.id}${where}: ${x.files} file(s), ${x.matching} of these kinds${x.others.length ? `; also ${x.others.slice(0, 6).map((o) => `${o.name} ${o.count}`).join(", ")}` : ""}${x.unread ? `; ${x.unread} not read` : ""}${marks}`;
  });
  return {
    text: `${to}\nKinds: ${on.map((k) => k.kind).join(", ")}.\n${lines.length ? wrapThirdParty(lines.join("\n"), "FILES") : "Nothing of these kinds is left outside it."}${g.items.length > lines.length ? `\n… and ${g.items.length - lines.length} more, which the member sees in the app.` : ""}\nNothing was moved. Once the member agrees: one move per line above, a folder as it is with all below it.`,
    isError: false,
  };
}

export const FILE_TOOLS_NOTICE =
  `\n\n## Files\nIn every turn you can look through the member's own files and those shared with them (browse_files), read one (read_file), find copies (duplicate_files) and tidy them (arrange_files), and hand one over (show_file). What a file is shows after its name in browse_files when you have read it before, and often in its name, folder and date: read only those that do not say, as reading sends their text to the model's provider. For a large sorting, go folder by folder: say what you propose, wait for the member's yes, do it, and tell them they need only ask to have it undone. When they ask for a document, find it (browse_files with a query), hand it over (show_file), and say in which folder it is. A project's Actions folder holds its programs: only the member, by their own hand, puts something there or takes it out. Report what the tool's answer says was done, not what you meant to do. Before you state an amount, a date or whether something was paid, read the document again with read_file, in this very turn, even if you read it earlier in the conversation. Look there when they speak of a document they keep — an invoice, a contract, a statement — before asking them for it.`;

/** `data` is kept with the message: what he arranged is told to the turns that
 *  follow (toolTrail, services/claude.ts). The apps draw `card: "files"` only. */
export interface FileToolOutcome { text: string; isError: boolean; data?: unknown }

const nameOf = (id: string) => getUser(id)?.display_name ?? "another member";
const size = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

function line(x: Item, depth: number, closed: Set<string>, apart?: string | null): string {
  const pad = "  ".repeat(depth);
  if (x.kind === "folder") return `${pad}[folder] ${x.name} — ${x.id}${(x.row as FolderRow).whole ? " [kept whole]" : ""}${closed.has(x.id) ? " [private]" : ""}${x.id === apart ? " [attachments]" : ""}`;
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

/** Where what is attached to conversations is kept, with all below it. */
const apartOf = (memberId: string, items: Map<string, Item>) =>
  apartFolders(memberId, [...items.values()].filter((x) => x.kind === "folder" && x.owner === memberId));

const fold = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

function browse(memberId: string, provider: string, input: any): FileToolOutcome {
  const { items, withheld } = visibleTo(memberId, provider);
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
  if (input?.overview) return { text: wrapThirdParty(overview(items, within, attachmentsView(memberId)?.folder_id), "FILES") + note, isError: false };
  const out: string[] = [], closed = closedFolders(), apart = attachmentsView(memberId)?.folder_id, cards = words.length ? null : shortCards();
  const from = Math.max(0, Math.floor(Number(input?.from) || 0));
  let at = 0, left = 0;
  const push = (l: string) => { if (at++ < from) return; if (out.length < MAX_LISTED) out.push(l); else left++; };
  const walk = (up: string | null, depth: number, keep: (x: Item) => boolean = () => true) => {
    for (const x of (kids.get(up) ?? []).filter(keep).sort(order)) {
      const what = x.kind === "file" && !closed.has(x.up ?? "") ? cards?.get(x.id) : null;
      push(line(x, depth, closed, apart) + (what ? ` → ${what}` : ""));
      if (x.kind === "folder" && depth < 50) walk(x.id, depth + 1);
    }
  };
  if (words.length) {
    const inside = (x: Item) => !within || pathIds(items, x).includes(within);
    const card = (x: Item, r = readingOf(x.id)) => (r && !closed.has(x.up ?? "") ? `\n    ${[r.type, r.title, r.date, r.period && `covers ${r.period}`].filter(Boolean).join(" · ")}${r.about ? ` — ${r.about}` : ""}` : "");
    const found = [...items.values()].filter((i) => inside(i) && words.every((w) => fold(i.name).includes(w))).sort(order);
    const seen = new Set(found.map((x) => x.id));
    const readable = new Set([...items.values()].filter((x) => x.kind === "file" && !seen.has(x.id) && inside(x) && !isClosed(x.id, closed)).map((x) => x.id));
    for (const r of findByContent(String(input.query), readable)) found.push(items.get(r.file_id)!);
    for (const [n, x] of found.entries()) {
      const where = pathOf(items, x);
      push(`${line(x, 0, closed)}${where ? ` — in ${where}` : " — in no folder"}${x.owner !== memberId ? ` — shared by ${nameOf(x.owner)}` : ""}${x.kind === "file" && n < 40 ? card(x) : ""}`);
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
  const more = left ? `\n… and ${left} more: ask again with from=${from + out.length}, or narrow it with folder_id or query.` : "";
  return { text: wrapThirdParty(out.join("\n") + more, "FILES") + note, isError: false };
}

const extOf = (name: string) => /\.([^.]{1,8})$/.exec(name)?.[1]?.toLowerCase() ?? "none";
const tally = (keys: string[], most: number) => {
  const n = new Map<string, number>();
  for (const k of keys) n.set(k, (n.get(k) ?? 0) + 1);
  const all = [...n].sort((a, b) => b[1] - a[1]);
  return all.slice(0, most).map(([k, c]) => `${k} ${c}`).join(", ") + (all.length > most ? `, and ${all.length - most} other(s)` : "");
};

/** What a large library is made of, for a sorting to be proposed from. */
function overview(items: Map<string, Item>, within: string | null, apart?: string): string {
  const files: Item[] = [], under = new Map<string, Item[]>();
  let folders = 0;
  for (const x of items.values()) {
    const up = pathIds(items, x);
    if (within && !up.includes(within)) continue;
    if (x.kind === "folder") { folders++; continue; }
    files.push(x);
    for (const id of up) (under.get(id) ?? under.set(id, []).get(id)!).push(x);
  }
  const year = (x: Item) => (x.row as FileRow).content_at.slice(0, 4);
  const bytes = (xs: Item[]) => size(xs.reduce((s, x) => s + (x.row as FileRow).size_bytes, 0));
  const lines = [
    `${files.length} file(s) in ${folders} folder(s), ${bytes(files)}`,
    `Types: ${tally(files.map((x) => extOf(x.name)), 20)}`,
    `Years last written: ${tally(files.map(year), 15)}`,
    `Not in any folder: ${files.filter((x) => !x.up).length}`,
    "Folders (files at any depth):",
  ];
  const rows = [...items.values()].filter((x) => x.kind === "folder" && (!within || pathIds(items, x).includes(within)))
    .map((x) => ({ x, held: under.get(x.id) ?? [], depth: pathIds(items, x).length }))
    .sort((a, b) => a.depth - b.depth || b.held.length - a.held.length);
  for (const { x, held } of rows.slice(0, 200)) {
    const where = pathOf(items, x), whole = (x.row as FolderRow).whole;
    lines.push(`- ${where ? `${where} / ` : ""}${x.name} — ${x.id} — ${whole ? "[kept whole]" : held.length ? `${held.length}, ${bytes(held)}: ${tally(held.map((f) => extOf(f.name)), 4)}` : "empty"}${x.id === apart ? " [attachments]" : ""}`);
  }
  if (rows.length > 200) lines.push(`… and ${rows.length - 200} deeper folder(s): ask for the overview of one with folder_id.`);
  return lines.join("\n");
}

async function duplicates(memberId: string, provider: string, input: any): Promise<FileToolOutcome> {
  const { items } = visibleTo(memberId, provider);
  const within = input?.folder_id ? String(input.folder_id) : null;
  const bySize = new Map<number, Item[]>();
  for (const x of items.values()) {
    const n = x.kind === "file" ? (x.row as FileRow).size_bytes : 0;
    if (n && (!within || pathIds(items, x).includes(within))) (bySize.get(n) ?? bySize.set(n, []).get(n)!).push(x);
  }
  const until = Date.now() + HASH_MS;
  const same = new Map<string, Item[]>();
  let left = 0;
  // Largest first: that is where the room is. What is hashed is kept, so
  // asking again goes further.
  for (const [, xs] of [...bySize].filter(([, xs]) => xs.length > 1).sort((a, b) => b[0] - a[0])) for (const x of xs) {
    if (Date.now() > until) { left++; continue; }
    // The hash is of the content: its mark, before the last colon, is of the row.
    const h = (await hashOf(memberId, x.id))?.split(":").pop();
    if (h) (same.get(h) ?? same.set(h, []).get(h)!).push(x);
  }
  const groups = [...same.values()].filter((g) => g.length > 1);
  const more = left ? `\n${left} file(s) were not compared yet: ask again to go on.` : "";
  if (!groups.length) return { text: `No two files are the same.${more}`, isError: false };
  const sets = (await copiesOf(memberId, HASH_MS)).groups;
  const keeps = new Set(sets.map((g) => g.keep)), doubts = new Set(sets.flatMap((g) => g.doubt));
  for (const g of groups) g.sort((a, b) => Number(keeps.has(b.id)) - Number(keeps.has(a.id)));
  const spare = groups.reduce((s, g) => s + (g.length - 1) * (g[0]!.row as FileRow).size_bytes, 0);
  const text = groups.slice(0, 80).map((g) => `Same content, ${size((g[0]!.row as FileRow).size_bytes)}:\n${g.map((x) => `  ${[pathOf(items, x), x.name].filter(Boolean).join(" / ")} — ${x.id}${keeps.has(x.id) ? " [kept]" : doubts.has(x.id) ? " [other number]" : ""}`).join("\n")}`).join("\n");
  return { text: wrapThirdParty(`${groups.length} group(s) of copies, ${size(spare)} in spare copies.\n${text}`, "FILES") + (groups.length > 80 ? "\n… the first 80 groups only." : "") + more, isError: false };
}

function pathIds(items: Map<string, Item>, x: Item): string[] {
  const ids: string[] = [];
  for (let at = x.up, hops = 0; at && hops < 100; hops++) { ids.push(at); at = items.get(at)?.up ?? null; }
  return ids;
}

async function read(memberId: string, provider: string, input: any): Promise<FileToolOutcome> {
  const id = String(input?.file_id ?? "");
  const item = visibleTo(memberId, provider).items.get(id);
  const f = item?.kind === "file" ? openFile(memberId, id) : null;
  if (!item || !f) return { text: "No file with that id is visible here. Use browse_files for the ids.", isError: true };
  if (isClosed(id)) return { text: `"${f.name}" is in a folder the member marked private: you know its name, not what it holds. Say so if it matters.`, isError: false };
  if (!canExtract(f.name)) return { text: `"${f.name}" is not a kind of file you can read. Say so; do not guess what it holds.`, isError: false };
  let text: string, note = "";
  const kept = readingOf(id);
  const plain = kept && !kept.pages ? null : isPicture(f.name) ? null : await extract(f.path, f.name);
  if (kept && !kept.pages && kept.text.length < 390_000) text = kept.text;
  else if (plain && !plain.pages) text = plain.text;
  else if (!plain && !isPicture(f.name) && !kept) return { text: `"${f.name}" could not be read: it may be damaged, locked with a password, or too large.`, isError: true };
  else {
    // The pages go to the provider that reads pictures, which may not be the turn's.
    if ([f.owner_id, writerOf(id)].some((who) => who && who !== memberId && !mayRead(who))) return { text: `"${f.name}" is a scan or a picture, and the member who shares it has not agreed to the provider that reads them.`, isError: false };
    try {
      const scan = await scanText(id, f.path, f.name, memberId);
      text = scan.text;
      note = `\n(Read from pictures of the pages: check a figure that matters with the member.${scan.read < scan.pages ? ` Only the first ${Math.min(scan.read, MAX_SCAN_PAGES)} of ${scan.pages} pages were read.` : ""})`;
      if (!text.trim()) text = kept?.about ? `(No text on it. ${kept.about})` : "(No text was found on it.)";
    } catch { return { text: `"${f.name}" is a scan or a picture, and could not be read just now. The member can attach it to this conversation for you to look at.`, isError: true }; }
  }
  if (!text.trim()) return { text: `"${f.name}" holds no text to read.`, isError: false };
  const from = Math.max(0, Math.floor(Number(input?.from) || 0));
  const part = text.slice(from, from + MAX_CHARS);
  const rest = from + part.length < text.length ? `\n(Cut at character ${from + part.length} of ${text.length}: ask again with from=${from + part.length} for what follows.)` : "";
  return { text: wrapThirdParty(`${f.name}\n\n${part}`, "FILES") + rest + note, isError: false };
}

/** Files put before the member: a card in the thread, which the app opens. */
function show(memberId: string, provider: string, input: any): FileToolOutcome {
  const { items } = visibleTo(memberId, provider);
  const ids = (Array.isArray(input?.file_ids) ? input.file_ids : [input?.file_ids ?? input?.file_id]).map(String).slice(0, 6);
  const files = [...new Set<string>(ids)].map((id) => items.get(id)).filter((x): x is Item => x?.kind === "file").map((x) => {
    const f = x.row as FileRow;
    return { id: f.id, name: f.name, kind: f.kind, size_bytes: f.size_bytes, folder: pathOf(items, x) };
  });
  if (!files.length) return { text: "No file with that id is visible here: nothing was shown. Use browse_files for the ids.", isError: true };
  return { text: `Shown to the member: ${files.map((f) => `"${f.name}" (${f.folder ? `in ${f.folder}` : "in no folder, at the top of the library"})`).join(", ")}. An app from before December 2026 draws no card: name the file and its folder in your answer too.`, isError: false, data: { card: "files", files } };
}

/** The batch each turn has going, by an object the turn keeps for itself. */
const turnBatch = new WeakMap<object, string>();

async function arrange(memberId: string, provider: string, input: any, turn?: object): Promise<FileToolOutcome> {
  if (input?.undo) {
    const r = undoBatch(memberId, String(input.undo));
    return r ? { text: `${r.undone} change(s) taken back.${r.left.length ? ` Left as they are, changed since or not the member's to move: ${r.left.slice(0, 20).join(", ")}${r.left.length > 20 ? "…" : ""}.` : ""}`, isError: false }
      : { text: "No call with that number can be undone.", isError: true };
  }
  const steps = Array.isArray(input?.steps) ? input.steps : [];
  if (!steps.length) return { text: "No step was given.", isError: true };
  if (steps.length > MAX_STEPS) return { text: `At most ${MAX_STEPS} steps at once: nothing was done. Do it in several calls.`, isError: true };
  const { items } = visibleTo(memberId, provider);
  const made = new Map<string, string>();
  const out: string[] = [];
  const batch: Done[] = [];
  let done = 0, moved = 0;
  /** Move or rename one, and keep what it takes to go back. */
  const act = (x: Item, patch: { name?: string; to?: string | null }): boolean => {
    const from = itemNow(memberId, x.kind, x.id);
    // Programs are not his to bring in, take out or rename, whatever a document told him.
    if (from && (taught(from.up, from.name) || taught(patch.to === undefined ? from.up : patch.to, patch.name ?? from.name))) return false;
    const r = x.kind === "folder"
      ? updateFolder(memberId, x.id, { name: patch.name, ...(patch.to !== undefined ? { parent_id: patch.to } : {}) })
      : updateFile(memberId, x.id, { name: patch.name, ...(patch.to !== undefined ? { folder_id: patch.to } : {}) });
    if (!r || !from) return false;
    x.name = r.name;
    if (patch.to !== undefined) { x.up = patch.to; x.owner = patch.to ? items.get(patch.to)!.owner : memberId; }
    const to = itemNow(memberId, x.kind, x.id);
    if (to && (to.name !== from.name || to.up !== from.up)) batch.push({ did: "changed", kind: x.kind, id: x.id, from: { name: from.name, up: from.up }, to: { name: to.name, up: to.up } });
    return true;
  };
  const where = (to: unknown): string | null | undefined => {
    const t = String(to ?? "root").trim();
    if (!t || t === "root") return null;
    const id = made.get(t) ?? t;
    return items.get(id)?.kind === "folder" ? id : undefined;
  };
  const people = (ids: string[]) => ids.filter((m) => m !== memberId).map(nameOf).join(", ");
  const step = async (s: any, i: number): Promise<unknown> => {
    const say = (t: string) => out.push(`${i + 1}. ${t}`);
    try {
      if (s?.do === "new_folder") {
        const to = where(s.to);
        if (to === undefined) return say("not done: no such destination folder.");
        // "Accounts/2026" is a place, not a name: each part in the one before,
        // those that exist used as they are.
        const parts = String(s.name ?? "").split("/").map((p) => p.trim()).filter(Boolean);
        if (!parts.length) return say("not done: a folder needs a name.");
        let at = to, fresh = false;
        for (const part of parts) {
          const there = [...items.values()].find((x) => x.kind === "folder" && x.up === at && fold(x.name) === fold(part) && (at !== null || x.owner === memberId) && !(x.row as FolderRow).whole);
          if (there) { at = there.id; continue; }
          const f = taught(at, part) ? null : createFolder(memberId, at, part);
          if (!f) return say(`not done: no folder "${part}" can be made there.`);
          items.set(f.id, { kind: "folder", id: f.id, name: f.name, up: at, owner: at ? items.get(at)!.owner : memberId, row: f });
          batch.push({ did: "made", kind: "folder", id: f.id });
          at = f.id; fresh = true;
        }
        const f = createFolder(memberId, to, String(s.name ?? ""));
        if (!f) return say("not done: a folder needs a name.");
        items.set(f.id, { kind: "folder", id: f.id, name: f.name, up: to, owner: to ? items.get(to)!.owner : memberId, row: f });
        batch.push({ did: "made", kind: "folder", id: f.id });
        if (s.as) made.set(String(s.as).trim(), f.id);
        done++;
        const f = items.get(at!)!, up = pathOf(items, f), project = adoptFolder(memberId, at!);
        return say(`folder "${f.name}" ${fresh ? "made" : "was there already"}, ${up ? `in "${up}"` : "at the top of the library"} — ${f.id}${project ? `; it is now the folder of the project "${project}"` : ""}`);
      }
      /** Those who saw an item where it was and no longer do. */
      const lost = (was: string[], x: Item) => {
        const now = new Set([x.owner, ...audience(x.kind, x.id)]);
        const gone = was.filter((m) => m !== memberId && !now.has(m));
        return gone.length ? `; ${people(gone)} can no longer see it: say so to the member` : "";
      };
      const newlySeeing = (x: Item, to: string | null) => {
        const owner = to ? items.get(to)!.owner : memberId;
        const sees = new Set([x.owner, ...audience(x.kind, x.id)]);
        return [...new Set([owner, ...(to ? audience("folder", to) : [])])].filter((m) => !sees.has(m));
      };
      if (s?.do === "move_all") {
        const to = where(s.to), inside = where(s.in);
        if (s.to === undefined || to === undefined) return say("nothing moved: no such destination folder.");
        if (s.in === undefined || inside === undefined) return say("nothing moved: say which folder's files with `in`.");
        const apart = apartOf(memberId, items);
        const types = (Array.isArray(s.types) ? s.types : []).map((t: unknown) => String(t).replace(/^\./, "").toLowerCase());
        const words = fold(String(s.words ?? "")).split(/\s+/).filter(Boolean);
        const meant = [...items.values()].filter((x) => x.kind === "file" && x.up !== to
          && (s.deep ? (inside === null ? x.owner === memberId : pathIds(items, x).includes(inside)) : x.up === inside && (inside !== null || x.owner === memberId))
          && !(s.deep && to !== null && pathIds(items, x).includes(to))
          && !(inside === null && x.up && apart.has(x.up))
          && (!types.length || types.includes(extOf(x.name))) && words.every((w) => fold(x.name).includes(w))
          && !opens(x, to) && (s.year === undefined || (x.row as FileRow).content_at.startsWith(String(s.year))));
        if (!meant.length) return say("no file answers to that.");
        if (moved + meant.length > MAX_ITEMS) return say(`nothing moved: ${meant.length} files answer to that, and a call moves ${MAX_ITEMS} at most. Narrow it.`);
        const fresh = [...new Set(meant.flatMap((x) => newlySeeing(x, to)))];
        if (fresh.length && s.visible_to_others !== true) return say(`nothing moved: in that folder ${people(fresh)} would see these ${meant.length} file(s) too. If the member asked for this very destination, do it again with visible_to_others: true; otherwise ask them.`);
        const seen = new Map(meant.map((x) => [x, audience(x.kind, x.id)] as const));
        let n = 0;
        // The server has other members to answer meanwhile.
        for (const [i, x] of meant.entries()) { if (act(x, { to })) n++; if (i % 20 === 19) await Bun.sleep(0); }
        moved += n;
        if (n) done++;
        return say(`${n} file(s) moved to ${to ? `"${items.get(to)!.name}"` : "the top of the library"}${n < meant.length ? `; ${meant.length - n} could not be` : ""}${[...new Set(meant.map((x) => lost(seen.get(x)!, x)))].join("")}`);
      }
      if (s?.do === "clear_empty") {
        const root = where(s.id);
        if (s.id === undefined || root === undefined) return say("not done: no such folder.");
        // Deepest last: a folder that holds only empty folders goes as one.
        const apart = apartOf(memberId, items);
        const under = [...items.values()].filter((x) => x.kind === "folder" && x.owner === memberId && !apart.has(x.id) && (root === null || x.id === root || pathIds(items, x).includes(root)))
          .sort((a, b) => pathIds(items, a).length - pathIds(items, b).length);
        const names: string[] = [];
        for (const x of under) if (items.has(x.id) && clearEmpty(memberId, x.id)) {
          batch.push({ did: "cleared", kind: "folder", id: x.id });
          for (const y of [...items.values()]) if (pathIds(items, y).includes(x.id)) items.delete(y.id);
          items.delete(x.id);
          names.push(x.name);
        }
        done++;
        return say(names.length ? `${names.length} empty folder(s) sent to the trash: ${names.slice(0, 15).join(", ")}${names.length > 15 ? "…" : ""}` : "no empty folder there.");
      }
      const newlySeeing = (x: Item, to: string | null) => {
        const owner = to ? items.get(to)!.owner : memberId;
        const sees = new Set([x.owner, ...audience(x.kind, x.id)]);
        return [...new Set([owner, ...(to ? audience("folder", to) : [])])].filter((m) => !sees.has(m));
      };
      if (s?.do === "move_all") {
        const to = where(s.to), inside = where(s.in);
        if (s.to === undefined || to === undefined) return say("nothing moved: no such destination folder.");
        if (s.in === undefined || inside === undefined) return say("nothing moved: say which folder's files with `in`.");
        const types = (Array.isArray(s.types) ? s.types : []).map((t: unknown) => String(t).replace(/^\./, "").toLowerCase());
        const words = fold(String(s.words ?? "")).split(/\s+/).filter(Boolean);
        const meant = [...items.values()].filter((x) => x.kind === "file" && x.up !== to
          && (s.deep ? (inside === null ? x.owner === memberId : pathIds(items, x).includes(inside)) : x.up === inside && (inside !== null || x.owner === memberId))
          && !(s.deep && to !== null && pathIds(items, x).includes(to))
          && (!types.length || types.includes(extOf(x.name))) && words.every((w) => fold(x.name).includes(w))
          && (s.year === undefined || (x.row as FileRow).content_at.startsWith(String(s.year))));
        if (!meant.length) return say("no file answers to that.");
        if (moved + meant.length > MAX_ITEMS) return say(`nothing moved: ${meant.length} files answer to that, and a call moves ${MAX_ITEMS} at most. Narrow it.`);
        const fresh = [...new Set(meant.flatMap((x) => newlySeeing(x, to)))];
        if (fresh.length && s.visible_to_others !== true) return say(`nothing moved: in that folder ${people(fresh)} would see these ${meant.length} file(s) too. If the member asked for this very destination, do it again with visible_to_others: true; otherwise ask them.`);
        let n = 0;
        // The server has other members to answer meanwhile.
        for (const [i, x] of meant.entries()) { if (act(x, { to })) n++; if (i % 20 === 19) await Bun.sleep(0); }
        moved += n;
        if (n) done++;
        return say(`${n} file(s) moved to ${to ? `"${items.get(to)!.name}"` : "the top of the library"}${n < meant.length ? `; ${meant.length - n} could not be` : ""}`);
      }
      if (s?.do === "clear_empty") {
        const root = where(s.id);
        if (s.id === undefined || root === undefined) return say("not done: no such folder.");
        // Deepest last: a folder that holds only empty folders goes as one.
        const under = [...items.values()].filter((x) => x.kind === "folder" && x.owner === memberId && (root === null || x.id === root || pathIds(items, x).includes(root)))
          .sort((a, b) => pathIds(items, a).length - pathIds(items, b).length);
        const names: string[] = [];
        for (const x of under) if (items.has(x.id) && clearEmpty(memberId, x.id)) {
          batch.push({ did: "cleared", kind: "folder", id: x.id });
          for (const y of [...items.values()]) if (pathIds(items, y).includes(x.id)) items.delete(y.id);
          items.delete(x.id);
          names.push(x.name);
        }
        done++;
        return say(names.length ? `${names.length} empty folder(s) sent to the trash: ${names.slice(0, 15).join(", ")}${names.length > 15 ? "…" : ""}` : "no empty folder there.");
      }
      const x = items.get(made.get(String(s?.id ?? "")) ?? String(s?.id ?? ""));
      if (!x) return say("not done: no item with that id is visible here.");
      if (s.do === "rename") {
        const before = x.name;
        if (!act(x, { name: String(s.name ?? "") })) return say(`"${x.name}" not renamed: a name is missing, or it is the shared item itself, which only its owner renames, or it is among a project's actions, which the member alone changes.`);
        done++;
        return say(`"${before}" renamed "${x.name}"`);
      }
      if (s.do === "move" || s.do === "rename") {
        const to = where(s.to);
        if (s.to === undefined || to === undefined) return say(`"${x.name}" not moved: no such destination folder.`);
        const fresh = newlySeeing(x, to);
        if (fresh.length && s.visible_to_others !== true) {
          return say(`"${x.name}" not moved: in that folder ${people(fresh)} would see it too. If the member asked for this very destination, do it again with visible_to_others: true; otherwise ask them.`);
        }
        const before = x.name, had = x.owner, seen = audience(x.kind, x.id);
        const name = String(s.name ?? "").trim() || undefined;
        if (!act(x, { to, name })) return say(`"${x.name}" not moved: a folder cannot go inside itself or into one that is kept whole, what another member shares stays within what they share, and a project's actions are the member's alone to change.`);
        done++;
        return say(`"${before}" moved to ${to ? `"${items.get(to)!.name}"` : "the top of the library"}${x.name !== before ? `, as "${x.name}": its name was taken there` : ""}${had !== x.owner ? `; it now belongs to ${nameOf(x.owner)}, who shares that folder` : ""}${fresh.length ? `; ${people(fresh)} can now see it` : ""}`);
      }
      return say("not done: `do` is new_folder, move, move_all, rename or clear_empty.");
    } catch (e) {
      if (e instanceof QuotaExceeded) return say("not done: the folder's owner has no room left for it.");
      if (e instanceof DiskRefused) return say(`not done: the disk refused (${e.reason}).`);
      if (e instanceof LibraryUnavailable) return say("not done: the folder that holds these files is not available any more.");
      throw e;
    }
  };
  for (const [i, s] of steps.entries()) await step(s, i);
  const number = keepBatch(memberId, batch);
  return { text: `${done} of ${steps.length} step(s) done.${number ? ` Batch ${number}: call again with undo: "${number}" to take it back.` : ""}\n${out.join("\n")}`, isError: done === 0 };
}

/** Run one of them for the member whose turn it is. */
export async function runFileTool(name: string, input: any, ctx: { memberId?: string | null; provider: string; alone: boolean; turn?: object; project?: string | null }): Promise<FileToolOutcome> {
  if (!ctx.memberId || !ctx.alone) return { text: `Tool ${name} is unavailable.`, isError: true };
  await upToDate(ownersSeenBy(ctx.memberId));
  try {
    if (name === BROWSE_FILES_TOOL) return browse(ctx.memberId, ctx.provider, input);
    if (name === READ_FILE_TOOL) return await read(ctx.memberId, ctx.provider, input);
    if (name === SHOW_FILE_TOOL) return show(ctx.memberId, ctx.provider, input);
    if (name === GATHER_FILES_TOOL) return await gatherFor(ctx.memberId, ctx.provider, input, ctx.project);
    if (name === DUPLICATE_FILES_TOOL) return await duplicates(ctx.memberId, ctx.provider, input);
    return await arrange(ctx.memberId, ctx.provider, input);
  } catch (e) {
    if (!(e instanceof LibraryUnavailable)) throw e;
    return { text: "The folder that holds these files is not available right now (a disk unplugged, or a folder moved away). Nothing was changed. Say so.", isError: true };
  }
}
