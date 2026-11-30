/**
 * What happens in a room besides what is said is a line in the thread
 * (30 November 2026, services/conversationEvents.ts): someone joining, being
 * taken out, leaving. Listed with the conversation under `events`, never
 * among the messages a model is sent. Through a whole household's routes.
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

test("joining, being taken out and leaving are lines, listed with the conversation", async () => {
  const { id } = (await (await house.call(ada.token, "POST", "/api/conversations", {})).json()) as { id: string };
  expect((await house.call(ada.token, "POST", `/api/conversations/${id}/participants`, { member_id: ben.id })).status).toBe(201);
  expect((await house.call(ada.token, "POST", `/api/conversations/${id}/participants`, { member_id: cleo.id })).status).toBe(201);
  // Added twice, one line.
  await house.call(ada.token, "POST", `/api/conversations/${id}/participants`, { member_id: ben.id });
  expect((await house.call(ada.token, "DELETE", `/api/conversations/${id}/participants/${cleo.id}`)).status).toBe(200);
  expect((await house.call(ben.token, "POST", `/api/conversations/${id}/leave`)).status).toBe(200);
  const convo = (await (await house.call(ada.token, "GET", `/api/conversations/${id}`)).json()) as any;
  expect(convo.events.map((e: any) => [e.kind, e.actor?.id, e.data.member?.id ?? null])).toEqual([
    ["joined", ada.id, ben.id],
    ["joined", ada.id, cleo.id],
    ["removed", ada.id, cleo.id],
    ["left", ben.id, null],
  ]);
  expect(convo.messages).toEqual([]);
}, 30_000);
