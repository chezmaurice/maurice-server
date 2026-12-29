// The corpus is an always-on family, and a member-private one (20 September
// 2026). Four things are nailed down here: it rides in every private turn
// without anyone selecting it or being granted experimental access; it is
// withheld the moment a conversation has a second participant — the same rule
// the domain briefs follow, so one member's indexed life is not read out to
// the others in a room; its writing tools are never handed to a model at all;
// and a turn that did not ask for the family by name gets the two everyday
// reading tools rather than the whole roster.

import { expect, test } from "bun:test";

const {
  ALWAYS_ON,
  PRIVATE_ONLY,
  isPrivateOnlyTool,
  isExperimentalTool,
  resolveFamilies,
  selectedFamilies,
  corpusToolAllowed,
} = await import("../src/services/toolFamilies");

test("the corpus is always on and no longer experimental", () => {
  expect(ALWAYS_ON).toContain("corpus");
  expect(isExperimentalTool("corpus__search")).toBe(false);
  // Beside the web, and nothing else: no family of the private overlay is
  // switched on for everyone.
  expect([...ALWAYS_ON].sort()).toEqual(["corpus", "web"]);
});

test("the corpus and the mailboxes are member-private, recognised by prefix", () => {
  expect(PRIVATE_ONLY).toEqual(["corpus", "email"]);
  expect(isPrivateOnlyTool("corpus__search")).toBe(true);
  expect(isPrivateOnlyTool("corpus__map_conversations")).toBe(true);
  // A room would otherwise hear whoever spoke have their mail read out.
  expect(isPrivateOnlyTool("email__search")).toBe(true);
  expect(isPrivateOnlyTool("email__get_message")).toBe(true);
  // A tool the server does not know and that declares nothing is private too.
  expect(isPrivateOnlyTool("unheardof__read")).toBe(true);
  expect(isPrivateOnlyTool("garden__list_notes")).toBe(false);
  expect(isPrivateOnlyTool("web_search")).toBe(false);
});

test("a turn with no selection at all still holds the corpus", () => {
  // No such conversation, no persona, no household default: the floor is the
  // always-on set, and the corpus is now part of it.
  const families = resolveFamilies("no-such-conversation", false, undefined);
  expect(families).not.toBe("all");
  expect(families as string[]).toContain("corpus");
});

test("holding the family is not the same as having asked for it", () => {
  // What the turn chose, before the always-on union: nothing.
  expect(selectedFamilies("no-such-conversation")).toEqual([]);
});

test("the corpus tools that write are never offered, selection or not", () => {
  for (const explicit of [false, true]) {
    expect(corpusToolAllowed("corpus__prune", explicit)).toBe(false);
    expect(corpusToolAllowed("corpus__reindex", explicit)).toBe(false);
    expect(corpusToolAllowed("corpus__index_path", explicit)).toBe(false);
    expect(corpusToolAllowed("corpus__index_conversation", explicit)).toBe(false);
    expect(corpusToolAllowed("corpus__import_chat_export", explicit)).toBe(false);
    expect(corpusToolAllowed("corpus__map_conversations", explicit)).toBe(false);
    expect(corpusToolAllowed("corpus__map_themes", explicit)).toBe(false);
  }
});

test("an unselected turn gets search and widening, a selected one gets the reading roster", () => {
  // Always on: the two that remembering needs.
  expect(corpusToolAllowed("corpus__search", false)).toBe(true);
  expect(corpusToolAllowed("corpus__get_chunk_context", false)).toBe(true);
  // The rest waits for a turn that asked for the family.
  expect(corpusToolAllowed("corpus__search_in_book", false)).toBe(false);
  expect(corpusToolAllowed("corpus__list_dossiers", false)).toBe(false);
  expect(corpusToolAllowed("corpus__search_in_book", true)).toBe(true);
  expect(corpusToolAllowed("corpus__list_dossiers", true)).toBe(true);
  // Other families are none of this function's business.
  expect(corpusToolAllowed("garden__list_notes", false)).toBe(true);
});

test("a member who added a mailbox holds the Email family, without the experimental tick", async () => {
  const { default: db } = await import("../src/db");
  const { createMailAccount } = await import("../src/services/mailAccounts");
  const { hasMailAccount } = await import("../src/services/toolFamilies");
  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
  db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES ('tf-mail', 'tf-mail', 'Mail', 'standard')`);
  expect(hasMailAccount("tf-mail")).toBe(false);
  expect(resolveFamilies("no-such-conversation", false, "tf-mail") as string[]).not.toContain("email");
  createMailAccount("tf-mail", { address: "tom.example@gmail.com", password: "x" });
  expect(resolveFamilies("no-such-conversation", false, "tf-mail") as string[]).toContain("email");
  // Granted by the mailbox, not by the admin: never withheld as experimental…
  expect(isExperimentalTool("email__search")).toBe(false);
  // …and still never in a room.
  expect(isPrivateOnlyTool("email__search")).toBe(true);
  // A member without a mailbox does not get it.
  expect(resolveFamilies("no-such-conversation", false, "someone-else") as string[]).not.toContain("email");
});

test("the picker shows Email where it is true for this member", async () => {
  const { default: db } = await import("../src/db");
  const { familiesForMember } = await import("../src/services/toolFamilies");
  db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES ('tf-admin', 'tf-admin', 'Admin', 'admin')`);
  db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES ('tf-plain', 'tf-plain', 'Plain', 'standard')`);
  const all = [
    { id: "web", title: "Web search", icon: "globe", blurb: "", count: 1, group: "core" as const, alwaysOn: true },
    { id: "email", title: "Email", icon: "envelope", blurb: "", count: 6, group: "core" as const, alwaysOn: false },
  ];
  const email = (member: string) => familiesForMember(all, member).find((f) => f.id === "email");
  // tf-mail added a mailbox above: always on, listed with web.
  expect(email("tf-mail")).toMatchObject({ group: "core", alwaysOn: true });
  // An admin without one (their mailbox is in email.toml): offered, to tick by hand.
  expect(email("tf-admin")).toMatchObject({ group: "experimental", alwaysOn: false });
  // A member with neither a mailbox nor experimental access: not offered.
  expect(email("tf-plain")).toBeUndefined();
});

// "Keep this in my notes" (7 October 2026): writing a note rides in every
// private turn; the rest of the family, and all of it in a room, still waits
// for a conversation that chose it.
test("writing a note is everyday; deleting and publishing are not", async () => {
  const { NOTES_EVERYDAY, notesToolAllowed, notesExplicit } = await import("../src/services/toolFamilies");
  const db = (await import("../src/db")).default;
  const { createConversation } = await import("../src/services/conversations");
  const { MEMBER } = await import("./_member");

  expect(NOTES_EVERYDAY).toEqual(["garden__create_note", "garden__update_note", "garden__get_note", "garden__list_notes"]);
  for (const tool of NOTES_EVERYDAY) expect(notesToolAllowed(tool, false, false)).toBe(true);
  for (const tool of ["garden__delete_note", "garden__toggle_public", "garden__toggle_private", "garden__set_image"]) {
    expect(notesToolAllowed(tool, false, false)).toBe(false);
    expect(notesToolAllowed(tool, true, false)).toBe(true);
  }
  // In a room a member's notes are not opened to the others — unless the room chose the family.
  for (const tool of NOTES_EVERYDAY) expect(notesToolAllowed(tool, false, true)).toBe(false);
  expect(notesToolAllowed("garden__create_note", true, true)).toBe(true);
  // Other families are not this rule's business.
  expect(notesToolAllowed("garden__write_daily_note", false, false)).toBe(true);
  expect(notesToolAllowed("corpus__search", false, true)).toBe(true);

  expect(notesExplicit("all")).toBe(true);
  expect(notesExplicit(["garden-notes"])).toBe(true);
  expect(notesExplicit(["garden"])).toBe(true);
  expect(notesExplicit(["corpus"])).toBe(false);

  // A conversation that chose nothing holds the family for its member.
  db.run(`UPDATE households SET default_tool_families = NULL WHERE id = 'default'`);
  const convo = createConversation(MEMBER.id);
  expect(selectedFamilies(convo.id)).toEqual([]);
  expect(resolveFamilies(convo.id, false, MEMBER.id)).toContain("garden-notes");
  // The journal, the fiches and the rest of the garden are still a choice.
  expect(resolveFamilies(convo.id, false, MEMBER.id)).not.toContain("garden-journal");
});

test("a turn that can write a note is told when, and in whose language", async () => {
  const { notesNotice } = await import("../src/services/claude");
  expect(notesNotice(["corpus__search"], "fr")).toBe("");
  const fr = notesNotice(["garden__create_note", "garden__update_note", "garden__get_note", "garden__list_notes"], "fr");
  expect(fr).toContain("Only when they ask");
  expect(fr).toContain('`locale`: "fr"');
  expect(fr).toContain("rather than writing a second one");
  expect(fr).toContain("private until they say");
  expect(notesNotice(["garden__create_note"], "de")).toContain('`locale`: "en"');
  // Where the notes are read, by the name the app gives the place — and that
  // Carnet is not it (12 December 2026).
  expect(fr).toContain("« Notes » (« Mes notes »)");
  expect(fr).toContain("not in Carnet");
  expect(fr).toContain("check that it exists (garden__list_notes)");
  const bare = notesNotice(["garden__create_note"], "en");
  expect(bare).toContain('"Notes" ("My notes")');
  expect(bare).not.toContain("garden__list_notes");
});

test("INV-ISO-04 the gateway keeps back from a connected client every tool the server keeps for itself", async () => {
  // Two lists in two languages: the server's (what a model never holds) and
  // the gateway's (what a client from outside may not call). They are the
  // same names, and this is what holds them together.
  const { isServerOnlyTool } = await import("../src/services/toolFamilies");
  const source = await Bun.file(new URL("../../tools/mcp_gateway/server.py", import.meta.url)).text();
  const block = /SERVER_ONLY_TOOLS = frozenset\(\{([\s\S]*?)\}\)/.exec(source)?.[1] ?? "";
  const gateway = [...block.matchAll(/"([a-z_]+__[a-z_]+)"/g)].map((m) => m[1]!);
  expect(gateway.length).toBeGreaterThan(20);
  for (const name of gateway) expect(isServerOnlyTool(name)).toBe(true);

  const families = await Bun.file(new URL("../src/services/toolFamilies.ts", import.meta.url)).text();
  const serverSide = [...families.matchAll(/"((?:corpus|email)__[a-z_]+)"/g)].map((m) => m[1]!).filter((n) => isServerOnlyTool(n));
  for (const name of serverSide) expect(gateway).toContain(name);
});

test("notes others opened are reached alone with Maurice, and only the server says so", async () => {
  const { noteCallInput } = await import("../src/services/toolFamilies");
  expect(noteCallInput("garden__get_note", { id: "a", owner: "ben" }, true)).toEqual({ id: "a", owner: "ben", alone: true });
  expect(noteCallInput("garden__get_note", { id: "a", owner: "ben", alone: true }, false)).toEqual({ id: "a", owner: "ben" });
  expect(noteCallInput("garden__list_notes", undefined, true)).toEqual({ alone: true });
  expect(noteCallInput("garden__create_note", { id: "a" }, true)).toEqual({ id: "a" });
});
