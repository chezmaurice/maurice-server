/**
 * INV-ISO-10: a notification goes only to the devices of its recipient — and
 * a device that is signed out is no longer one of them. A device registers
 * for notifications under the session it holds; when that session ends, here
 * or from another device, the registration goes with it.
 */
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.MAURICE_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), "maurice-push-session-"));

const db = (await import("../src/db")).default;
const auth = await import("../src/services/auth");
const push = await import("../src/services/push");

const ADA = "push-sess-ada", BEN = "push-sess-ben";
for (const id of [ADA, BEN]) db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, id]);
afterAll(() => { for (const id of [ADA, BEN]) db.run(`DELETE FROM users WHERE id = ?`, [id]); });

const devicesOf = (userId: string) =>
  (db.query(`SELECT token FROM device_tokens WHERE user_id = ? ORDER BY token`).all(userId) as { token: string }[]).map((r) => r.token);
const signIn = (userId: string, device: string) => {
  const { token } = auth.createSession(userId);
  push.registerDeviceToken(userId, device, "ios", undefined, undefined, auth.sessionKey(token));
  return token;
};

describe("INV-ISO-10: a device signed out is no longer notified", () => {
  test("signing out takes that device off the list, and no other", () => {
    const phone = signIn(ADA, "ada-phone");
    signIn(ADA, "ada-tablet");
    signIn(BEN, "ben-phone");
    // A registration that names no session (an older app) is left alone.
    push.registerDeviceToken(ADA, "ada-old-app", "ios");

    auth.revokeSession(phone);
    expect(devicesOf(ADA)).toEqual(["ada-old-app", "ada-tablet"]);
    expect(devicesOf(BEN)).toEqual(["ben-phone"]);
  });

  test("closing the other devices takes them off, and keeps one's own", () => {
    const here = signIn(ADA, "ada-here");
    signIn(ADA, "ada-there");
    auth.closeOtherSessions(ADA, here);
    expect(devicesOf(ADA)).toEqual(["ada-here", "ada-old-app"]);
  });

  test("a PIN set by someone else signs every device out, notifications included", () => {
    signIn(BEN, "ben-laptop");
    auth.closeSessionsAfterPinReset(BEN, null);
    expect(devicesOf(BEN)).toEqual([]);
  });

  test("a device that signs in again registers under its new session, and outlives the old one", () => {
    const first = signIn(ADA, "ada-same-device");
    const second = signIn(ADA, "ada-same-device");
    auth.revokeSession(first);
    expect(devicesOf(ADA)).toContain("ada-same-device");
    auth.revokeSession(second);
    expect(devicesOf(ADA)).not.toContain("ada-same-device");
  });
});
