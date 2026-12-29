/**
 * A member changes or deletes a message of theirs, and hands one sent without
 * « @maurice » to Maurice (`regenerate` with `answer_to`). Echo mode: no
 * provider key.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";

const db = (await import("../src/db")).default;
const routes = (await import("../src/routes/conversations")).default;
const { createSession } = await import("../src/services/auth");
const { addMessage, addParticipant, createConversation, getMessages } = await import("../src/services/conversations");
const { createReport, listReports, actionReport } = await import("../src/services/safety");
const { beginTurn, endTurn, _resetTurns } = await import("../src/services/turns");
const { membersAgree } = await import("./_consent");

const ANA = "changes-ana";
const BO = "changes-bo";
const EVE = "changes-eve";
membersAgree(ANA, BO, EVE);
const auth: Record<string, string> = {};

beforeAll(() => {
  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
  db.run(`UPDATE households SET api_key = NULL, openai_api_key = NULL, mistral_api_key = NULL,
          zai_api_key = NULL, scaleway_api_key = NULL, default_model = 'claude-sonnet-4-6' WHERE id = 'default'`);
  for (const id of [ANA, BO, EVE]) {
    db.run(`INSERT OR IGNORE INTO users (id, username, display_name) VALUES (?, ?, ?)`, [id, id.replace("-", ""), id]);
    auth[id] = `Bearer ${createSession(id).token}`;
  }
});
afterAll(() => _resetTurns());

const call = (who: string, method: string, path: string, body?: unknown) =>
  routes.request(path, {
    method,
    headers: { Authorization: auth[who]!, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

function room() {
  const convo = createConversation(ANA);
  addParticipant(convo.id, BO);
  return convo.id;
}

test("the author changes their text; the photos and the cards still in it stay", async () => {
  const id = room();
  const link = (url: string) => ({ url, title: "t", site: "s", description: "", image: null });
  const m = addMessage(id, "user", "![photo](/api/images/a.jpg)\n\nsee https://a.example and https://b.example", {
    authorId: ANA, links: [link("https://a.example"), link("https://b.example")] as any,
  });
  db.run(
    `INSERT INTO conversation_summaries (conversation_id, content_hash, summary, model, message_count, source_tokens)
     VALUES (?, 'h', 'old words', 'm', 1, 1)`, [id]);
  const res = await call(ANA, "PATCH", `/${id}/messages/${m.id}`, { content: " see https://b.example " });
  expect(res.status).toBe(200);
  const { message } = (await res.json()) as any;
  expect(message.content).toBe("![photo](/api/images/a.jpg)\n\nsee https://b.example");
  expect(message.links.map((l: any) => l.url)).toEqual(["https://b.example"]);
  expect(message.edited_at).toBeTruthy();
  expect(db.query(`SELECT 1 FROM conversation_summaries WHERE conversation_id = ?`).get(id)).toBeNull();
  expect((await call(ANA, "PATCH", `/${id}/messages/${m.id}`, { content: "  " })).status).toBe(400);
  const detail = (await (await call(BO, "GET", `/${id}`)).json()) as any;
  expect(detail.message_changes).toBe(true);
  expect(detail.messages[0].edited_at).toBe(message.edited_at);
});

test("nobody else changes it, and a stranger does not learn it exists", async () => {
  const id = room();
  const m = addMessage(id, "user", "mine", { authorId: ANA });
  for (const [who, status] of [[BO, 403], [EVE, 404]] as const) {
    expect((await call(who, "PATCH", `/${id}/messages/${m.id}`, { content: "theirs" })).status).toBe(status);
    expect((await call(who, "DELETE", `/${id}/messages/${m.id}`)).status).toBe(status);
  }
  // Nor through another conversation of one's own.
  const other = createConversation(ANA);
  expect((await call(ANA, "DELETE", `/${other.id}/messages/${m.id}`)).status).toBe(404);
  const reply = addMessage(id, "assistant", "his");
  expect((await call(ANA, "DELETE", `/${id}/messages/${reply.id}`)).status).toBe(403);
  expect(getMessages(id).map((x) => x.content)).toEqual(["mine", "his"]);
});

test("once Maurice has answered, or while he writes, it stays as it is", async () => {
  const id = room();
  const m = addMessage(id, "user", "question", { authorId: ANA });
  beginTurn(id, { mauriceId: null, startedBy: ANA } as any);
  expect(((await (await call(ANA, "DELETE", `/${id}/messages/${m.id}`)).json()) as any).code).toBe("reply_in_progress");
  endTurn(id);
  addMessage(id, "assistant", "answer");
  const res = await call(ANA, "PATCH", `/${id}/messages/${m.id}`, { content: "other" });
  expect(res.status).toBe(409);
  expect(((await res.json()) as any).code).toBe("answered");
  // A message after the answer is still the member's to change.
  const next = addMessage(id, "user", "next", { authorId: ANA });
  expect((await call(ANA, "DELETE", `/${id}/messages/${next.id}`)).status).toBe(200);
  expect(getMessages(id).map((x) => x.content)).toEqual(["question", "answer"]);
});

test("a reported message is still the operator's to read, and its author to eject", async () => {
  const id = room();
  const m = addMessage(id, "user", "the insult", { authorId: BO });
  const report = createReport({ reporterId: ANA, roomId: id, targetType: "message", targetId: m.id, reason: "other" })!;
  await call(BO, "PATCH", `/${id}/messages/${m.id}`, { content: "nothing to see" });
  await call(BO, "DELETE", `/${id}/messages/${m.id}`);
  const seen = listReports().find((r) => r.id === report.id)!;
  expect(seen.reported_message?.content).toBe("the insult");
  expect(seen).not.toHaveProperty("message_copy");
  actionReport(report.id, { ejectMember: true });
  expect((await call(BO, "GET", `/${id}`)).status).toBe(404);
});

test("a message sent to the room alone is answered on request, once, and not if the thread moved on", async () => {
  const id = room();
  const m = addMessage(id, "user", "is it raining", { authorId: ANA });
  const res = await call(ANA, "POST", `/${id}/messages`, { content: "", regenerate: true, summon: true, answer_to: m.id });
  expect(res.status).toBe(200);
  await res.text();
  const after = getMessages(id);
  expect(after.map((x) => x.role)).toEqual(["user", "assistant"]);
  // The same tap again, from a screen that has not seen the reply.
  const again = await call(ANA, "POST", `/${id}/messages`, { content: "", regenerate: true, summon: true, answer_to: m.id });
  expect(again.status).toBe(412);
  expect(((await again.json()) as any).code).toBe("thread_moved");
  expect(getMessages(id).map((x) => x.id)).toEqual(after.map((x) => x.id));
});
