/**
 * INV-ISO-07 — a guest's reach, on the whole server (test/_household.ts).
 *
 * Gus comes in as Ada's guest, by the invitation she made: Ada is his one
 * contact. Ben is a member of the same household whom nobody put on Gus's
 * list; Hal is another guest, with no contact at all. What is held: Gus sees
 * and reaches Ada and nobody else, nobody else reaches Gus, the rule is
 * applied whichever side asks, and a persona nobody granted him is not his.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startHousehold, type Household, type Member } from "./_household";

let house: Household;
let ada: Member, ben: Member, hal: Member, gus: Member;

const net = { "cf-ray": "test-CDG" };
const call = (who: Member, method: string, url: string, body?: unknown) => house.call(who.token, method, url, body, net);
const room = async (who: Member) => ((await (await call(who, "POST", "/api/conversations", {})).json()) as { id: string }).id;
const add = async (who: Member, convo: string, target: Member, by: "member_id" | "username" = "member_id") =>
  (await call(who, "POST", `/api/conversations/${convo}/participants`, by === "member_id" ? { member_id: target.id } : { username: target.username })).status;
const members = async (who: Member, convo: string) =>
  ((await (await call(who, "GET", `/api/conversations/${convo}/participants`)).json()) as any[]).map((p) => p.member_id).sort();

beforeAll(async () => {
  house = await startHousehold();
  ada = await house.join("ada");
  ben = await house.join("ben");
  hal = await house.join("hal", "guest");

  const invite = await call(ada, "POST", "/api/me/guest-invite", {});
  expect(invite.status).toBe(201);
  const { code } = (await invite.json()) as { code: string };
  const joined = await house.call(null, "POST", "/api/auth/enroll", { code, display_name: "Gus", device_id: "device-gus" }, net);
  expect(joined.status).toBe(200);
  const body = (await joined.json()) as { user_id: string; token: string; role: string };
  expect(body.role).toBe("guest");
  gus = { id: body.user_id, username: "gus", token: body.token };
}, 60_000);
afterAll(async () => { await house?.stop(); });

test("a guest's roster is their contacts and themselves", async () => {
  const seen = async (who: Member) => ((await (await call(who, "GET", "/api/users")).json()) as any[]).map((u) => u.id).sort();
  expect(await seen(gus)).toEqual([ada.id, gus.id].sort());
  expect(await seen(hal)).toEqual([hal.id]);
  // The names of the others are in none of it.
  const text = await (await call(gus, "GET", "/api/users")).text();
  expect(text).not.toContain(ben.id);
  expect(text).not.toContain(hal.id);
});

test("a guest shares a room with a contact and with nobody else, whoever asks", async () => {
  // Gus asks.
  const his = await room(gus);
  expect(await add(gus, his, ben)).toBe(403);
  expect(await add(gus, his, ben, "username")).toBe(403);
  expect(await add(gus, his, hal)).toBe(403);
  expect(await add(gus, his, house.admin)).toBe(403);
  expect(await add(gus, his, ada)).toBe(201);
  expect(await members(gus, his)).toEqual([ada.id, gus.id].sort());

  // The others ask.
  const bens = await room(ben);
  expect(await add(ben, bens, gus)).toBe(403);
  expect(await add(ben, bens, gus, "username")).toBe(403);
  const admins = await room(house.admin);
  expect(await add(house.admin, admins, gus)).toBe(403);
  const hals = await room(hal);
  expect(await add(hal, hals, gus)).toBe(403);
  expect(await add(hal, hals, ada)).toBe(403);
  for (const [who, convo] of [[ben, bens], [house.admin, admins], [hal, hals]] as const) {
    expect(await members(who, convo)).toEqual([who.id]);
  }
});

test("a contact cannot bring the guest to someone off the list, nor that someone to the guest", async () => {
  // Ada and Ben are in a room: Gus cannot join it.
  const two = await room(ada);
  expect(await add(ada, two, ben)).toBe(201);
  expect(await add(ada, two, gus)).toBe(403);
  expect(await add(ben, two, gus)).toBe(403);
  expect(await members(ada, two)).toEqual([ada.id, ben.id].sort());

  // Ada and Gus are in a room: Ben cannot join it, by her hand or his.
  const theirs = await room(ada);
  expect(await add(ada, theirs, gus)).toBe(201);
  expect(await add(ada, theirs, ben)).toBe(403);
  expect(await add(gus, theirs, ben)).toBe(403);
  expect(await members(gus, theirs)).toEqual([ada.id, gus.id].sort());
  // And Ben finds nothing of that room.
  expect((await call(ben, "GET", `/api/conversations/${theirs}`)).status).toBe(404);
  expect(await (await call(ben, "GET", "/api/conversations")).text()).not.toContain(theirs);
});

test("a persona nobody granted the guest is not theirs, their contact's included", async () => {
  const made = await call(ada, "POST", "/api/maurices", { name: "Ada-persona-9d1c", prompt: "Ada-persona-9d1c prompt" });
  expect(made.status).toBe(201);
  const { id } = (await made.json()) as { id: string };
  // The control: its maker reads it and arms it on a conversation of hers.
  expect((await call(ada, "GET", `/api/maurices/${id}`)).status).toBe(200);
  expect((await call(ada, "PATCH", `/api/conversations/${await room(ada)}/maurice`, { maurice_id: id })).status).toBe(200);
  for (const guest of [gus, hal]) {
    expect(await (await call(guest, "GET", "/api/maurices")).text()).not.toContain("Ada-persona-9d1c");
    expect((await call(guest, "GET", `/api/maurices/${id}`)).status).toBe(404);
    expect(await (await call(guest, "GET", "/api/domains")).text()).not.toContain("Ada-persona-9d1c");
    const mine = await room(guest);
    const set = await call(guest, "PATCH", `/api/conversations/${mine}/maurice`, { maurice_id: id });
    expect([403, 404]).toContain(set.status);
  }
});
