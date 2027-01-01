import db from "../db";
import { McpSession } from "./mcpClient";
import { getUser } from "./users";
import { memberToolFamilies } from "./memberTools";
import { declaredFamilies } from "./toolFamilyManifests";

// Tool families group the ~127 MCP tools by their server prefix (the `prefix__`
// in `calendar__get_events`). A turn exposes only the selected families, so a
// small local model isn't handed the whole arsenal. `web` is a synthetic family
// for the built-in web_search tool.

export interface ToolFamily {
  id: string;
  title: string;
  icon: string;   // SF Symbol hint for the iOS picker
  blurb: string;
  count: number;
  group: "core" | "garden" | "experimental"; // picker section
  alwaysOn: boolean;                          // core families: not user-toggleable
}

// Always available, every turn, regardless of persona/conversation selection —
// not shown as options in the picker.
//
// `corpus` joined them on 20 September 2026. It is Maurice's memory of what the
// member has already said and kept — the garden, the conversations, the books
// and articles — and a memory you have to remember to switch on is not one:
// until then it was experimental, off by default, and absent from every
// conversation the owner held, so a question that fell squarely into a domain
// could not be followed up even though the index held the answer. It is the
// only always-on family that is private to the member, hence PRIVATE_ONLY
// below.
export const ALWAYS_ON = ["web", "corpus"];

// Families withheld the moment a conversation has a second participant. The
// corpus is one member's whole indexed life: in a room the turn is taken on
// behalf of whoever spoke, so an unguarded search would read their private
// conversations out to everyone else present. Same rule as the domain briefs
// (services/claude.ts): never in a room, never for another member. The
// member's mailboxes are the same case: the tool sees who asked, not who else
// is listening.
//
// These are the families this repository ships. A tool folder somebody added
// says so itself (`"rooms": "never"` in its family.json), and one that says
// nothing at all is treated the same way: the server cannot know what it
// reads, so a room never holds it (toolFamilyManifests.ts).
export const PRIVATE_ONLY = ["corpus", "email"];

/** What a conversation of several may hold of a family: never, on the own
 *  choice of the member the turn runs for, or like the web. */
export function roomRule(family: string): "never" | "own_choice" | "shared" {
  if (PRIVATE_ONLY.includes(family)) return "never";
  if (SHARED_IN_ROOM.includes(family)) return "shared";
  // The notes, the domain proposals, and a member's own servers (memberTools.ts;
  // a tool folder cannot take that prefix — toolFamilyManifests.ts skips it).
  if (family === "garden" || family.startsWith("garden-") || family === "domains" || family.startsWith("x_")) return "own_choice";
  return declaredFamilies()[family]?.rooms ?? "never";
}

/** True for a tool whose family may not be handed to a turn with more than one
 *  participant. */
export function isPrivateOnlyTool(toolName: string): boolean {
  return roomRule(familyOf(toolName)) === "never";
}

// ── Whose choice opens whose data, in a room ─────────────────────────────────
//
// A turn runs on the data of whoever summoned Maurice: their calendar, their
// contacts, their notes, their mail. Alone, whoever chose the families and
// whoever is read are one person. In a room they are not: one member switches
// Calendar on, another asks Maurice something, and that other member's
// agenda would be read out to everyone present on a choice they never made.
//
// So in a room a family that reads the member's own data is held by a turn
// only when the member it runs for switched it on themselves, in this
// conversation: whoever opened it by the conversation's own choice, anyone
// else by the choice kept with their participation. Not the household's
// default, not the persona's, not another participant's. What belongs to
// nobody in particular stays: the web, and a tool that declares itself shared
// (the household's library). PRIVATE_ONLY above is stricter still and comes
// first — those families are never held in a room, chosen or not.
export const SHARED_IN_ROOM = ["web"];

/** The families a room holds whoever chose them: the web, and those that
 *  declare themselves shared. */
export function sharedInRoom(): string[] {
  // Through roomRule, so a folder named after one of the server's own families
  // cannot declare itself shared.
  const declared = Object.keys(declaredFamilies()).filter((id) => !SHARED_IN_ROOM.includes(id) && roomRule(id) === "shared");
  return [...SHARED_IN_ROOM, ...declared];
}

/** The families `memberId` switched on for themselves in this conversation. */
export function roomChoice(conversationId: string, memberId: string | undefined): string[] {
  if (!memberId) return [];
  const row = db
    .query(
      `SELECT c.user_id, c.tool_families AS conv, p.tool_families AS own
       FROM conversations c JOIN conversation_participants p ON p.conversation_id = c.id AND p.member_id = ?
       WHERE c.id = ?`,
    )
    .get(memberId, conversationId) as { user_id: string; conv: string | null; own: string | null } | null;
  if (!row) return [];
  return parse(row.user_id === memberId ? row.conv : row.own) ?? [];
}

/** In a conversation of several, may the turn taken for `memberId` hold this
 *  tool? (Not consulted for a conversation held alone.) */
export function roomToolAllowed(toolName: string, conversationId: string, memberId: string | undefined): boolean {
  const rule = roomRule(familyOf(toolName));
  if (rule === "never") return false;
  if (rule === "shared") return true;
  return toolInFamilies(toolName, roomChoice(conversationId, memberId));
}

// ── Which corpus tools a turn may hold ──────────────────────────────────────
//
// The corpus server exposes twenty tools, and most of them have no business
// in a conversation. Ten of them write or serve the night: they index a path, prune a source,
// reindex it, import a chat export, map conversations into domains. The server
// calls those itself (mcpClient.corpusCall) on its own schedule; handed to a
// model they are a way to lose the index to a wrong guess. They are never
// offered, whatever the selection says — not even under an explicit "all".
const CORPUS_ADMIN = [
  "corpus__index_path",
  "corpus__index_conversation",
  "corpus__prune",
  "corpus__reindex",
  "corpus__reconcile_status",
  "corpus__map_conversations",
  "corpus__map_themes",
  "corpus__import_chat_export",
  "corpus__import_status",
  "corpus__import_history",
  // Erasing a member's index (services/memberErase.ts).
  "corpus__forget_member",
];

// The `email` tool's two words on the reading (lot 3 of specs/mail-import.md)
// are the server's to call, never the model's: the member's yes is given on
// the card under the app's Settings → Mail (services/mailApproval.ts).
// Handed to a model, these two would let any conversation with the family
// approve a reading on a hint. Never offered, whatever the selection says.
const EMAIL_SERVER_ONLY = [
  "email__approve_reading", "email__decline_reading",
  // And the passes' material (lot 4, services/mailReading.ts): bodies for
  // the server's own reading, never for a conversation's model.
  "email__reading_next", "email__reading_record", "email__reading_control", "email__reading_progress", "email__reading_window", "email__reading_depth",
  // And the documents' (lot 5, services/mailDocuments.ts).
  "email__reading_material", "email__reading_reset", "email__documents_record", "email__documents_reset", "email__forget_mailbox", "email__list_boxes",
];

// What changes a mailbox (1 January 2027). Never a conversation's either, nor a
// connected client's: only an action of a project calls them, where its owner
// switched them on and has just pressed a button (actions/tools.ts).
export const EMAIL_ACTING = ["email__move", "email__archive", "email__mark_read", "email__delete", "email__send"];

/** True for a tool the server calls itself and a model may never hold. */
export function isServerOnlyTool(toolName: string): boolean {
  return CORPUS_ADMIN.includes(toolName) || EMAIL_SERVER_ONLY.includes(toolName) || EMAIL_ACTING.includes(toolName);
}

// What "remembering" needs and no more: ask the index a question, then widen
// around a passage that answered it. These two ride in every private turn now
// that the family is always on, so they are also two more tool definitions in
// every cached prefix — which is the reason the rest of the reading tools (the
// per-book lookups) wait for a conversation that asks for the
// family outright.
const CORPUS_EVERYDAY = ["corpus__search", "corpus__get_chunk_context"];

/** The corpus tools a turn may hold. `explicit` is true when the turn selected
 *  the family itself rather than receiving it as an always-on one. */
export function corpusToolAllowed(toolName: string, explicit: boolean): boolean {
  if (familyOf(toolName) !== "corpus") return true;
  if (CORPUS_ADMIN.includes(toolName)) return false;
  return explicit || CORPUS_EVERYDAY.includes(toolName);
}

// "Keep this in my notes" (7 October 2026). A member said it in an ordinary
// conversation, after an hour's work on a file, and Maurice had nothing to
// keep it with: the garden's tools wait for a conversation that selects their
// family, and nobody selects a family before knowing they will want a note.
// So writing one rides in every private turn, like remembering does: create,
// update, and the two reads an update needs (find the note, read it). The
// rest of the family — delete, publish, cover images — still waits for a
// conversation that asks for it by name, and so does all of it in a room,
// where the reads would open one member's notes to the others.
export const NOTES_EVERYDAY = ["garden__create_note", "garden__update_note", "garden__get_note", "garden__list_notes"];

/** The notes tools a turn may hold. `explicit` is true when the turn selected
 *  the family itself (or the whole garden) rather than receiving it as an
 *  everyday one. */
export function notesToolAllowed(toolName: string, explicit: boolean, isRoom: boolean): boolean {
  if (familyOf(toolName) !== "garden-notes") return true;
  if (explicit) return true;
  return !isRoom && NOTES_EVERYDAY.includes(toolName);
}

/** What an everyday notes call may carry. Writing a note rides in every
 *  private turn, so whatever that turn read — a page, a mail, a document —
 *  can ask for one; what it cannot do is decide who sees it. Outside a turn
 *  that chose the family, a new note is never born public, and an update
 *  leaves the note's flags (public, encrypted, archived…) as they are: those
 *  change by the member's hand in the app, or in a conversation that asked
 *  for the notes tools by name. Returns the input to run and whether
 *  something was withheld from it. */
export function everydayNoteInput(toolName: string, input: any, explicit: boolean): { input: any; withheld: boolean } {
  if (explicit || !input || typeof input !== "object" || !("flags" in input)) return { input, withheld: false };
  if (toolName === "garden__update_note") {
    const { flags: _flags, ...rest } = input;
    return { input: rest, withheld: true };
  }
  if (toolName === "garden__create_note") {
    const flags = Array.isArray(input.flags) ? input.flags : [];
    const kept = flags.filter((f: unknown) => String(f).trim().toLowerCase() !== "public");
    if (kept.length === flags.length && Array.isArray(input.flags)) return { input, withheld: false };
    return { input: { ...input, flags: kept }, withheld: true };
  }
  return { input, withheld: false };
}

/** Reading, listing and changing notes reach the ones other people let the
 *  member write in, in a conversation the member holds alone with Maurice.
 *  That is said by the server, never by the model: `alone` is not in the
 *  tools' schemas, and what the model puts there is replaced
 *  (tools/garden/server.py, `_alone_with_maurice`). */
export function noteCallInput(toolName: string, input: any, alone: boolean): any {
  if (!["garden__get_note", "garden__list_notes", "garden__update_note"].includes(toolName)) return input;
  const { alone: _said, ...rest } = input && typeof input === "object" ? input : {};
  return alone ? { ...rest, alone: true } : rest;
}

/** Did the turn choose the notes family by name? */
export function notesExplicit(chosen: "all" | string[]): boolean {
  return chosen === "all" || chosen.includes("garden-notes") || chosen.includes("garden");
}

// Only Notes + Journal are surfaced as everyday garden tools; everything else
// (the rest of the garden, plus all non-garden families) is Experimental and
// hidden unless a member has been granted access in the admin page.
function groupOf(id: string): "core" | "garden" | "experimental" {
  if (ALWAYS_ON.includes(id)) return "core";
  // The domain proposal tools are native and granted by the conversation
  // alone (services/domainProposals.ts), never by a family or the flag.
  if (id === "domains") return "core";
  // A member's own mail is granted by their having added a mailbox
  // (hasMailAccount below), not by the admin's experimental tick.
  if (id === "email") return "core";
  if (id === "garden-notes" || id === "garden-journal") return "garden";
  return "experimental";
}

/** True once the member has added a mailbox from the app (mail_accounts).
 *  Accounts in the admin's email.toml are not seen here: those members pick
 *  the Email family by hand, as before. */
export function hasMailAccount(memberId: string): boolean {
  return !!db.query(`SELECT 1 FROM mail_accounts WHERE member_id = ? LIMIT 1`).get(memberId);
}

/** True for tools whose family is gated behind per-member experimental access. */
export function isExperimentalTool(toolName: string): boolean {
  return groupOf(familyOf(toolName)) === "experimental";
}

// ── Per-member experimental-tools access (admins always have it) ──
export function canUseExperimental(userId: string): boolean {
  if (getUser(userId)?.role === "admin") return true;
  const r = db.query(`SELECT experimental_tools FROM users WHERE id = ?`).get(userId) as { experimental_tools: number } | null;
  return !!r?.experimental_tools;
}

/** May this member's connected client — one that came to the gateway from
 *  outside with their token, not through a conversation — hold this tool?
 *  What the app would let them switch on, and no more: never a tool that is
 *  the server's own, and a family that is experimental only for a member who
 *  was granted the experimental tools (publishing and deploying the site are
 *  among them). The gateway asks (routes/toolAccessLocal.ts). */
export function connectedClientMayHold(memberId: string, toolName: string): boolean {
  if (isServerOnlyTool(toolName)) return false;
  if (!getUser(memberId)) return false;
  return !isExperimentalTool(toolName) || canUseExperimental(memberId);
}

export function setExperimentalAccess(userId: string, on: boolean): void {
  db.run(`UPDATE users SET experimental_tools = ? WHERE id = ?`, [on ? 1 : 0, userId]);
}

/** userId → has experimental access (for the admin matrix). */
export function experimentalAccessMatrix(): Record<string, boolean> {
  const rows = db.query(`SELECT id, role, experimental_tools FROM users`).all() as Array<{ id: string; role: string; experimental_tools: number }>;
  const out: Record<string, boolean> = {};
  for (const r of rows) out[r.id] = r.role === "admin" || !!r.experimental_tools;
  return out;
}

// The families this repository ships. A tool folder somebody added brings its
// own title, icon and blurb (toolFamilyManifests.ts).
const META: Record<string, { title: string; icon: string; blurb: string }> = {
  web:      { title: "Web search", icon: "globe",                          blurb: "Search the web for current information, and read a page by its address." },
  garden:           { title: "Notes",             icon: "leaf",                          blurb: "Everything in your notes (54 tools)." },
  "garden-notes":     { title: "Notes · Writing",    icon: "note.text",                    blurb: "Notes — create, edit, publish, images." },
  "garden-journal":   { title: "Notes · Journal",    icon: "moon.stars",                   blurb: "Dreams and daily notes." },
  "garden-people":    { title: "Notes · People",     icon: "person.crop.rectangle.stack",  blurb: "Fiches, contacts, and people." },
  "garden-fragments": { title: "Notes · Fragments",  icon: "text.append",                  blurb: "Fragments — capture and summarise." },
  "garden-media":     { title: "Notes · Media",      icon: "play.rectangle.on.rectangle",  blurb: "Books, films, games, albums, podcasts, series, articles — and the fiches you take notes in." },
  "garden-publish":   { title: "Site · Publishing",  icon: "paperplane",                   blurb: "Deploy and publish the site." },
  "garden-other":     { title: "Notes · Other",      icon: "leaf",                         blurb: "Other notes tools." },
  corpus:   { title: "Corpus",     icon: "doc.text.magnifyingglass",       blurb: "Search your corpus." },
  email:    { title: "Email",      icon: "envelope",                       blurb: "Search and read your own mailboxes — in a conversation, never sends, never marks read." },
  domains:  { title: "Theme proposals", icon: "book.closed",              blurb: "Propose, adjust and adopt themes — in the conversation Maurice opened for it." },
};

/** How a family is shown: the server's own word, else the tool's, else its id. */
export function familyMeta(id: string): { title: string; icon: string; blurb: string } {
  return META[id] ?? declaredFamilies()[id] ?? { title: id.charAt(0).toUpperCase() + id.slice(1), icon: "wrench.and.screwdriver", blurb: "" };
}

/** The human names of the families a concrete tool roster covers — what the
 *  model is actually holding this turn, so the system prompt can say it instead
 *  of promising a fixed list the member may never have been granted. */
export function familyTitles(toolNames: string[]): string[] {
  // A member's own tools are named in a section of their own (memberTools.ts).
  const ids = new Set(toolNames.filter((n) => !n.startsWith("x_")).map(familyOf));
  return [...ids].map((id) => META[id]?.title ?? declaredFamilies()[id]?.title ?? id).sort();
}

/** The raw MCP server prefix of a tool ("garden", "calendar", …) or "web". */
function rawPrefix(toolName: string): string {
  const i = toolName.indexOf("__");
  if (i > 0) return toolName.slice(0, i);
  return toolName === "web_search" || toolName === "read_web_page" ? "web" : "other";
}

// `garden` is 54 tools — too many for one family. Sub-split by what the tool
// touches (order matters: daily-notes are journal, not notes).
function gardenSub(suffix: string): string {
  if (/dream|daily/.test(suffix)) return "garden-journal";
  if (/fragment/.test(suffix)) return "garden-fragments";
  // open_fiche is the media note-taking surface: it pairs with the search_*
  // tools, so it belongs with them rather than with the people fiches — one
  // toggle has to cover the whole pick-then-open flow.
  if (suffix === "open_fiche") return "garden-media";
  if (/fiche|person|contact/.test(suffix)) return "garden-people";
  if (/resource|book|movie|game|album|podcast|series|article/.test(suffix)) return "garden-media";
  if (/deploy|publish|site|content|flags/.test(suffix)) return "garden-publish";
  if (/note|image|evocation|toggle/.test(suffix)) return "garden-notes";
  return "garden-other";
}

/** The family a tool belongs to — its server prefix, with `garden` sub-split. */
export function familyOf(toolName: string): string {
  const prefix = rawPrefix(toolName);
  if (prefix === "garden") return gardenSub(toolName.slice(toolName.indexOf("__") + 2));
  return prefix;
}

/** Is a tool covered by a selected family set? Accepts a sub-family id
 *  (e.g. "garden-notes") and, for back-compat, the parent prefix ("garden"). */
export function toolInFamilies(toolName: string, families: string[]): boolean {
  return families.includes(familyOf(toolName)) || families.includes(rawPrefix(toolName));
}

let cache: { at: number; families: ToolFamily[] } | null = null;
const TTL = 60_000;

/** The household's families as one member sees them in the picker.
 *
 *  Email is the one family whose place depends on the member. With a mailbox
 *  they added in the app it rides in every private turn (resolveFamilies), so
 *  the picker lists it with the always-on ones, where it is true. Without one
 *  there is nothing it could read from the app's accounts, and it is offered
 *  like an experimental family: an admin whose mailbox lives in email.toml
 *  (Proton through Bridge) ticks it by hand. Until 25 September 2026 it was
 *  "core" and not always-on, which the app shows nowhere at all.
 *  Experimental families are withheld from members who haven't been granted
 *  access. */
export function familiesForMember(all: ToolFamily[], memberId: string): ToolFamily[] {
  const mail = hasMailAccount(memberId);
  const placed = all.map((f) =>
    f.id === "email" ? { ...f, group: mail ? "core" as const : "experimental" as const, alwaysOn: mail } : f,
  );
  return canUseExperimental(memberId) ? placed : placed.filter((f) => f.group !== "experimental");
}

/** The household's tool families with live counts (cached briefly), placed
 *  for this member (familiesForMember). */
export async function listFamilies(memberId: string): Promise<ToolFamily[]> {
  // The member's own servers (services/memberTools.ts) come last, as theirs:
  // each is a family that is on while its server is, in every private turn.
  const forMember = (all: ToolFamily[]) => [...familiesForMember(all, memberId), ...memberToolFamilies(memberId)];
  if (cache && Date.now() - cache.at < TTL) return forMember(cache.families);
  const counts: Record<string, number> = { web: 2 };
  try {
    const sess = await McpSession.open(memberId);
    for (const t of await sess.listTools()) {
      const f = familyOf(t.name);
      counts[f] = (counts[f] || 0) + 1;
    }
  } catch {
    // gateway down — fall back to just the web family
  }
  const all = Object.entries(counts)
    .map(([id, count]) => {
      const m = familyMeta(id);
      return { id, title: m.title, icon: m.icon, blurb: m.blurb, count, group: groupOf(id), alwaysOn: ALWAYS_ON.includes(id) };
    })
    .sort((a, b) => (a.id === "web" ? -1 : b.id === "web" ? 1 : b.count - a.count));
  cache = { at: Date.now(), families: all }; // cache the full set; filter per call
  return forMember(all);
}

function parse(json: string | null | undefined): string[] | null {
  if (json == null) return null;
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v.map(String) : null;
  } catch {
    return null;
  }
}

/** Resolve the families a turn may use:
 *  conversation override → persona → household default → tier default.
 *  The default is now just the always-on families (web, corpus) — everyday
 *  tools are opt-in per chat. Experimental families are dropped for members who
 *  lack access. `memberId` (the member taking the turn) gates that. */
export function resolveFamilies(conversationId: string, isLocal: boolean, memberId?: string): "all" | string[] {
  const expOK = memberId ? canUseExperimental(memberId) : true;
  const chosen = selectedFamilies(conversationId);
  if (chosen === "all") return "all"; // an explicit household/persona "all" (member tools still gated downstream)
  // A member who added a mailbox did it so that Maurice would read it: the
  // family rides in every one of their turns without a picker or an admin.
  // Rooms still withhold it (PRIVATE_ONLY, applied in claude.ts).
  const mail = memberId && hasMailAccount(memberId) ? ["email"] : [];
  // Writing a note when asked rides in every member's turn too: the family is
  // held, and `notesToolAllowed` says how much of it (NOTES_EVERYDAY above).
  const notes = memberId ? ["garden-notes"] : [];
  const withCore = [...new Set([...chosen, ...ALWAYS_ON, ...mail, ...notes])];
  return expOK ? withCore : withCore.filter((id) => groupOf(id) !== "experimental");
}

/** The families this turn actually asked for — the conversation's own choice,
 *  else its persona's, else the household's, else none — before the always-on
 *  ones are unioned in. Kept apart from `resolveFamilies` because "the turn
 *  chose this family" and "the turn holds this family" stopped meaning the
 *  same thing when the corpus became always-on: a family nobody picked gets
 *  its everyday tools, not its whole roster. */
/** Did this conversation — by its own choice of families, or by the Maurice
 *  it is bound to — ask for the notes tools by name? The household's default
 *  does not count: it is one setting for every conversation of every member,
 *  not a member saying "this conversation works on my notes". */
export function notesChosenHere(conversationId: string): boolean {
  const conv = db
    .query(`SELECT tool_families, maurice_id FROM conversations WHERE id = ?`)
    .get(conversationId) as { tool_families: string | null; maurice_id: string | null } | null;
  if (conv?.tool_families != null) return notesExplicit(parse(conv.tool_families) ?? []);
  if (conv?.maurice_id) {
    const m = db.query(`SELECT tool_families FROM maurices WHERE id = ?`).get(conv.maurice_id) as { tool_families: string | null } | null;
    if (m?.tool_families != null) return notesExplicit(parse(m.tool_families) ?? []);
  }
  return false;
}

export function selectedFamilies(conversationId: string): "all" | string[] {
  const conv = db
    .query(`SELECT tool_families, maurice_id FROM conversations WHERE id = ?`)
    .get(conversationId) as { tool_families: string | null; maurice_id: string | null } | null;
  if (conv?.tool_families != null) return parse(conv.tool_families) ?? [];
  if (conv?.maurice_id) {
    const m = db.query(`SELECT tool_families FROM maurices WHERE id = ?`).get(conv.maurice_id) as { tool_families: string | null } | null;
    if (m?.tool_families != null) return parse(m.tool_families) ?? [];
  }
  const hh = db.query(`SELECT default_tool_families FROM households WHERE id = 'default'`).get() as { default_tool_families: string | null } | null;
  if (hh?.default_tool_families != null) return parse(hh.default_tool_families) ?? [];
  return [];
}
