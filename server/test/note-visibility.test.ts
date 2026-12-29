/**
 * INV-IA-05 — nothing a turn read can make a note public. Writing a note
 * rides in every private conversation, so a page, a mail or a document read
 * in one can ask for a note; the call then runs without the power to decide
 * who sees it: a new note is not born public, and an update leaves the flags
 * as they were. Only a conversation that asked for the notes tools by name —
 * itself, or through the Maurice it is bound to — passes flags through.
 */
import { afterAll, describe, expect, test } from "bun:test";

const db = (await import("../src/db")).default;
const { createConversation } = await import("../src/services/conversations");
const { everydayNoteInput, notesChosenHere } = await import("../src/services/toolFamilies");
const { executeTool } = await import("../src/services/claude");

const MEMBER = "note-visibility-member";
db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, 'notevis', 'Member', 'standard')`, [MEMBER]);
const householdDefault = (db.query(`SELECT default_tool_families f FROM households WHERE id = 'default'`).get() as { f: string | null }).f;
afterAll(() => {
  db.run(`UPDATE households SET default_tool_families = ? WHERE id = 'default'`, [householdDefault]);
  db.run(`DELETE FROM conversations WHERE user_id = ?`, [MEMBER]);
  db.run(`DELETE FROM users WHERE id = ?`, [MEMBER]);
});

describe("INV-IA-05: what an everyday notes call may carry", () => {
  test("a new note is not born public", () => {
    for (const flags of [["public"], ["moc", "public"], ["PUBLIC"], [" public "]]) {
      const r = everydayNoteInput("garden__create_note", { id: "n", title: "N", flags }, false);
      expect(r.withheld).toBe(true);
      expect(r.input.flags.map((f: string) => f.trim().toLowerCase())).not.toContain("public");
      expect(r.input.title).toBe("N");
    }
    expect(everydayNoteInput("garden__create_note", { id: "n", flags: ["moc"] }, false)).toEqual({ input: { id: "n", flags: ["moc"] }, withheld: false });
    expect(everydayNoteInput("garden__create_note", { id: "n" }, false).withheld).toBe(false);
    // Whatever stands where the list should be, it is not passed on.
    expect(everydayNoteInput("garden__create_note", { id: "n", flags: "public" }, false).input.flags).toEqual([]);
  });

  test("an update leaves the note's flags as they were", () => {
    for (const flags of [["public"], [], ["moc"], "public", null]) {
      const r = everydayNoteInput("garden__update_note", { id: "n", body: "new", flags }, false);
      expect(r).toEqual({ input: { id: "n", body: "new" }, withheld: true });
    }
    expect(everydayNoteInput("garden__update_note", { id: "n", body: "new" }, false).withheld).toBe(false);
  });

  test("a conversation that chose the notes tools passes flags through, and other tools are untouched", () => {
    const input = { id: "n", flags: ["public"] };
    expect(everydayNoteInput("garden__create_note", input, true)).toEqual({ input, withheld: false });
    expect(everydayNoteInput("garden__update_note", input, true)).toEqual({ input, withheld: false });
    expect(everydayNoteInput("corpus__search", { query: "q", flags: ["public"] }, false).withheld).toBe(false);
  });
});

describe("INV-IA-05: applied where the tool runs", () => {
  const offered = new Set(["garden__create_note", "garden__update_note"]);
  const run = async (conversationId: string, name: string, input: unknown) => {
    const seen: any[] = [];
    const mcp = { callTool: async (_n: string, i: any) => { seen.push(i); return { text: "ok", isError: false }; } } as any;
    const r = await executeTool(name, input, mcp, { conversationId, provider: "test", round: 0, memberId: MEMBER, offered });
    return { sent: seen[0], text: r.text };
  };

  test("an ordinary conversation: the call runs, without the flags, and the model is told", async () => {
    const convo = createConversation(MEMBER);
    expect(notesChosenHere(convo.id)).toBe(false);
    const made = await run(convo.id, "garden__create_note", { id: "n", title: "N", flags: ["public"] });
    expect(made.sent).toEqual({ id: "n", title: "N", flags: [] });
    expect(made.text).toContain("visibility was left as it was");
    const updated = await run(convo.id, "garden__update_note", { id: "n", flags: ["public"] });
    // `alone` is the server's own word (toolFamilies.noteCallInput).
    expect(updated.sent).toEqual({ id: "n", alone: true });
    // Nothing withheld, nothing said.
    expect((await run(convo.id, "garden__create_note", { id: "m", title: "M" })).text).not.toContain("visibility");
  });

  test("the household's default does not stand for the member's choice", async () => {
    db.run(`UPDATE households SET default_tool_families = ? WHERE id = 'default'`, [JSON.stringify(["garden-notes"])]);
    const convo = createConversation(MEMBER);
    expect(notesChosenHere(convo.id)).toBe(false);
    expect((await run(convo.id, "garden__create_note", { id: "n", flags: ["public"] })).sent.flags).toEqual([]);
  });

  test("a conversation where the member turned the notes tools on keeps its flags", async () => {
    const convo = createConversation(MEMBER);
    db.run(`UPDATE conversations SET tool_families = ? WHERE id = ?`, [JSON.stringify(["garden-notes"]), convo.id]);
    expect(notesChosenHere(convo.id)).toBe(true);
    expect((await run(convo.id, "garden__create_note", { id: "n", flags: ["public"] })).sent.flags).toEqual(["public"]);
  });
});
