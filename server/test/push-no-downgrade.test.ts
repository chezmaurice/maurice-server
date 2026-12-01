/**
 * A device's push keys are not lost to a failed registration (INV-IA-03 for
 * notification previews).
 *
 * The Apple apps register their token with keys, and if that request fails for
 * any reason they register it again without keys (an answer meant for
 * households older than sealed pushes). What must hold: a registration without
 * keys does not erase the keys already on file for that device, so its pushes
 * stay sealed — Apple carries "New message" and a seal, not the text.
 */
import { afterAll, expect, test } from "bun:test";
import { MEMBER } from "./_member";

const { default: db } = await import("../src/db");
const { createSession } = await import("../src/services/auth");
const users = (await import("../src/routes/users")).default;
const { pushToUser } = await import("../src/services/push");
const { applePayload } = await import("../src/services/apns");
const { b64urlEncode } = await import("../src/services/webpush");

const TOKEN = "d0d0d0d0d0d0downgrade";
const session = createSession(MEMBER.id).token;
const register = (body: Record<string, unknown>) => users.request("/me/device-token", {
  method: "POST",
  headers: { Authorization: `Bearer ${session}`, "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

afterAll(() => db.run(`DELETE FROM device_tokens WHERE token = ?`, [TOKEN]));

test("INV-IA-03: a registration without keys after one with keys leaves the device's pushes sealed", async () => {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const keys = {
    p256dh: b64urlEncode(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))),
    auth: b64urlEncode(crypto.getRandomValues(new Uint8Array(16))),
  };
  expect((await register({ token: TOKEN, platform: "ios", household_tag: "h1", keys })).status).toBe(200);
  // The app's fallback, as it runs after the first request failed.
  expect((await register({ token: TOKEN, platform: "ios", household_tag: "h1" })).status).toBe(200);

  const carried: Record<string, unknown>[] = [];
  await pushToUser(MEMBER.id, { title: "Anna", body: "ZQPREVIEW the text of a message" }, async (token, p) => {
    if (token === TOKEN) carried.push(applePayload(p));
    return { ok: true, status: 200 };
  });
  expect(carried).toHaveLength(1);
  expect(JSON.stringify(carried[0])).not.toContain("ZQPREVIEW");
  expect(carried[0]!.sealed).toBeString();
});

test("INV-IA-03: a device that never gave keys is told only that there is a new message", async () => {
  const OLD = "d0d0d0d0d0d0oldapp";
  try {
    expect((await register({ token: OLD, platform: "carnet-ios", household_tag: "h1" })).status).toBe(200);
    const carried: Record<string, unknown>[] = [];
    await pushToUser(MEMBER.id, { title: "ZQTITLE Anna", body: "ZQPREVIEW the text", entry: "articles/fr/zqslug" }, async (token, p) => {
      if (token === OLD) carried.push(applePayload(p));
      return { ok: true, status: 200 };
    });
    expect(carried).toHaveLength(1);
    expect(JSON.stringify(carried[0])).not.toMatch(/ZQTITLE|ZQPREVIEW|zqslug/);
  } finally {
    db.run(`DELETE FROM device_tokens WHERE token = ?`, [OLD]);
  }
});
