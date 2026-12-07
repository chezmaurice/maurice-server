/**
 * A push about an entry reaches the Maurice app that holds Carnet
 * (7 December 2026). Carnet became a section of the Maurice app; an entry
 * shared with a member was pushed to the Carnet app's devices alone
 * (`app: "carnet"`), so a member with the one app was no longer told. The
 * Maurice app now says, when it registers its token, that it shows entries.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";

const db = (await import("../src/db")).default;
const { pushToUser, registerDeviceToken } = await import("../src/services/push");
const { createSession } = await import("../src/services/auth");
const users = (await import("../src/routes/users")).default;

const MEMBER = "push-entries-member";

beforeAll(() => {
  db.run(`INSERT OR IGNORE INTO users (id, username, display_name) VALUES (?, 'pushentries', 'Push')`, [MEMBER]);
});
afterAll(() => {
  db.run(`DELETE FROM device_tokens WHERE user_id = ?`, [MEMBER]);
});

const reached = async (push: Parameters<typeof pushToUser>[1]) => {
  const sent: string[] = [];
  await pushToUser(MEMBER, push, async (token) => {
    sent.push(token);
    return { ok: true, status: 200 };
  });
  return sent.sort();
};

test("an entry push goes to the Carnet app and to a Maurice app that shows entries, not to an older one", async () => {
  registerDeviceToken(MEMBER, "tok-carnet", "carnet-ios");
  registerDeviceToken(MEMBER, "tok-maurice-old", "ios");
  registerDeviceToken(MEMBER, "tok-maurice-sections", "ios", undefined, undefined, null, true);
  const entry = { title: "A book", body: "Anna shared it with you", entry: "books/fr/a-book", app: "carnet" as const };
  expect(await reached(entry)).toEqual(["tok-carnet", "tok-maurice-sections"]);
  // A conversation's push is everyone's, as before.
  expect(await reached({ title: "t", body: "b", conversationId: "c1" })).toEqual(["tok-carnet", "tok-maurice-old", "tok-maurice-sections"]);
  // And one meant for the Maurice app is not the Carnet app's.
  expect(await reached({ title: "t", body: "b", app: "maurice" })).toEqual(["tok-maurice-old", "tok-maurice-sections"]);
});

test("the registration says it: `entries: true`, and an older build on the same token takes it away", async () => {
  const session = createSession(MEMBER).token;
  const register = (body: Record<string, unknown>) => users.request("/me/device-token", {
    method: "POST",
    headers: { Authorization: `Bearer ${session}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const flag = () => (db.query(`SELECT entries FROM device_tokens WHERE token = 'tok-flag'`).get() as { entries: number }).entries;
  expect((await register({ token: "tok-flag", platform: "ios", entries: true })).status).toBe(200);
  expect(flag()).toBe(1);
  expect((await register({ token: "tok-flag", platform: "ios" })).status).toBe(200);
  expect(flag()).toBe(0);
  // Only `true` counts.
  expect((await register({ token: "tok-flag", platform: "ios", entries: "yes" })).status).toBe(200);
  expect(flag()).toBe(0);
});
