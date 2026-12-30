/**
 * A participant silences one conversation (30 December 2026): it still comes
 * up as unread, says `muted` so that the app rings nothing, and sends no push.
 * It is theirs alone: the others in the room neither hear less nor learn of it.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startHousehold, type Household, type Member } from "./_household";

let house: Household;
let ada: Member, ben: Member, cleo: Member;
beforeAll(async () => {
  house = await startHousehold();
  ada = await house.join("ada");
  ben = await house.join("ben");
  cleo = await house.join("cleo");
}, 60_000);
afterAll(async () => { await house?.stop(); });

const row = async (m: Member, id: string) =>
  ((await (await house.call(m.token, "GET", "/api/conversations")).json()) as any[]).find((c) => c.id === id);
const mute = (m: Member, id: string, muted: unknown) => house.call(m.token, "PUT", `/api/conversations/${id}/muted`, { muted });

function hear(member: Member): Promise<{ events: any[]; ws: WebSocket }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${house.base.replace("http", "ws")}/api/me/ws?token=${member.token}`);
    const events: any[] = [];
    ws.onmessage = (e) => { try { events.push(JSON.parse(String(e.data))); } catch {} };
    ws.onerror = () => reject(new Error("socket refused"));
    ws.onopen = () => resolve({ events, ws });
  });
}

test("muted for one, heard by the other, and back", async () => {
  const { id } = (await (await house.call(ada.token, "POST", "/api/conversations", {})).json()) as { id: string };
  for (const m of [ben, cleo]) await house.call(ada.token, "POST", `/api/conversations/${id}/participants`, { member_id: m.id });
  expect((await row(ben, id)).muted).toBe(false);
  expect((await mute(ben, id, true)).status).toBe(200);
  expect((await row(ben, id)).muted).toBe(true);
  // Nobody else's list, and nothing about it in the roster.
  expect((await row(cleo, id)).muted).toBe(false);
  expect(JSON.stringify((await row(ada, id)).participants)).not.toContain("muted");

  const b = await hear(ben), c = await hear(cleo);
  const say = async (text: string) => {
    await (await house.call(ada.token, "POST", `/api/conversations/${id}/messages`, { content: text })).text();
    await new Promise((r) => setTimeout(r, 200));
  };
  const last = (l: { events: any[] }) => l.events.filter((e) => e.type === "activity" && e.conversationId === id).at(-1);
  await say("one");
  expect(last(b)?.muted).toBe(true);
  expect(last(c)?.preview).toBe("one");
  expect(last(c)?.muted).toBeUndefined();
  expect((await mute(ben, id, false)).status).toBe(200);
  await say("two");
  expect(last(b)?.preview).toBe("two");
  expect(last(b)?.muted).toBeUndefined();
  b.ws.close(); c.ws.close();
}, 20_000);

test("only a participant, only a yes or a no", async () => {
  const { id } = (await (await house.call(ada.token, "POST", "/api/conversations", {})).json()) as { id: string };
  expect((await mute(ben, id, true)).status).toBe(404);
  expect((await mute(ada, id, "yes")).status).toBe(400);
});
