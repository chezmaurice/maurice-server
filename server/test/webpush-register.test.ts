/**
 * The Android app registers a Web Push subscription (UnifiedPush): the
 * endpoint URL as token, and the keys its payloads are encrypted to. An Apple
 * app's bare token goes on working as before.
 */
import { expect, test } from "bun:test";
import { MEMBER } from "./_member";

const { default: db } = await import("../src/db");
const { createSession } = await import("../src/services/auth");
const users = (await import("../src/routes/users")).default;

const token = createSession(MEMBER.id).token;

function register(body: Record<string, unknown>) {
  return users.request("/me/device-token", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const row = (t: string) => db.query(`SELECT platform, household_tag, p256dh, auth FROM device_tokens WHERE token = ?`).get(t) as
  { platform: string; household_tag: string; p256dh: string | null; auth: string | null } | null;

test("a subscription is stored with its keys", async () => {
  const endpoint = "https://ntfy.sh/upRegister?up=1";
  const res = await register({ token: endpoint, platform: "android", household_tag: "h7", keys: { p256dh: "BCVx", auth: "BTBZ" } });
  expect(res.status).toBe(200);
  expect(row(endpoint)).toEqual({ platform: "android", household_tag: "h7", p256dh: "BCVx", auth: "BTBZ" });
});

test("keys need an https endpoint, and both halves", async () => {
  expect((await register({ token: "not-a-url", platform: "android", keys: { p256dh: "a", auth: "b" } })).status).toBe(400);
  expect((await register({ token: "https://ntfy.sh/upX", platform: "android", keys: { p256dh: "a" } })).status).toBe(400);
});

test("an Apple token needs no keys", async () => {
  expect((await register({ token: "abcdef0123", platform: "ios", household_tag: "h7" })).status).toBe(200);
  expect(row("abcdef0123")).toEqual({ platform: "ios", household_tag: "h7", p256dh: null, auth: null });
});

test("INV-ISO-10 a member takes their own device off the list, never someone else's", async () => {
  db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES ('other-member', 'other', 'Other member', 'standard')`);
  db.run(`INSERT OR REPLACE INTO device_tokens (token, user_id, platform) VALUES ('theirs-0001', 'other-member', 'ios')`);
  expect((await register({ token: "mine-0001", platform: "ios" })).status).toBe(200);
  const remove = (t: string) => users.request(`/me/device-token/${t}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } });

  expect((await remove("theirs-0001")).status).toBe(200);
  expect(db.query(`SELECT user_id FROM device_tokens WHERE token = 'theirs-0001'`).get()).toEqual({ user_id: "other-member" });

  expect((await remove("mine-0001")).status).toBe(200);
  expect(db.query(`SELECT 1 FROM device_tokens WHERE token = 'mine-0001'`).get()).toBeNull();

  // The suites share one database: leave no member behind for the others.
  db.run(`DELETE FROM device_tokens WHERE user_id = 'other-member'`);
  db.run(`DELETE FROM users WHERE id = 'other-member'`);
});
