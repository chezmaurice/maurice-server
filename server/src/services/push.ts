// Push fan-out to a user's devices: APNs for the Apple apps, Web Push for the
// Android app (UnifiedPush endpoints), pruning what either side reports as gone.
// Both carry the content encrypted to the device's keys when it gave some — an
// Apple app's notification extension opens it as Android's app does. The
// offline complement to the live per-user socket: we only push when the user
// has no socket connected.

import db from "../db";
import { appFor, isApplePlatform, sendApns } from "./apns";
import { b64urlDecode, b64urlEncode, encryptWebPush, isPushEndpoint, sendWebPush } from "./webpush";

/** The push's content encrypted to an Apple device's keys, as Web Push would
 *  carry it. Title and text are cut to keep the seal well under what APNs and
 *  the push relay take (4 KB, 3 000 characters); a preview is 140 anyway. */
export async function sealForDevice(content: Record<string, unknown>, p256dh: string, auth: string): Promise<string> {
  const cut = (v: unknown, n: number) => (typeof v === "string" && v.length > n ? v.slice(0, n) + "…" : v);
  const kept = { ...content, title: cut(content.title, 200), body: cut(content.body, 600) };
  return b64urlEncode(await encryptWebPush(new TextEncoder().encode(JSON.stringify(kept)), b64urlDecode(p256dh), b64urlDecode(auth)));
}

/** A Web Push subscription's keys, as the browser API and UnifiedPush give them (base64url). */
export interface PushKeys { p256dh: string; auth: string }

/**
 * `session` is the key of the session the device registered under
 * (services/auth.sessionKey), when it has one: the day that session ends —
 * signed out here or from another device, the PIN changed, left unused — the
 * device is taken off the list with it (auth.ts, `sessionsEnded`). A device
 * that signs in again registers again, under its new session.
 *
 * Keys already on file are kept when a registration comes without any: the
 * Apple apps register again without keys whenever the first request fails,
 * and that must not turn the device's pushes back to clear text. New keys
 * replace old ones.
 *
 * `entries`: the app on this device shows the member's entries, whatever its
 * platform says — the Maurice app, since Carnet is a section of it. It is
 * what the registration says each time: an older build registering again on
 * the same token takes it away.
 */
export function registerDeviceToken(userId: string, token: string, platform: string, householdTag?: string, keys?: PushKeys, session?: string | null, entries = false): void {
  db.run(
    `INSERT INTO device_tokens (token, user_id, platform, household_tag, p256dh, auth, session, entries) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(token) DO UPDATE SET user_id = excluded.user_id, platform = excluded.platform,
       household_tag = excluded.household_tag,
       p256dh = COALESCE(excluded.p256dh, device_tokens.p256dh), auth = COALESCE(excluded.auth, device_tokens.auth),
       session = excluded.session, entries = excluded.entries, updated_at = datetime('now')`,
    [token, userId, platform, householdTag ?? null, keys?.p256dh ?? null, keys?.auth ?? null, session ?? null, entries ? 1 : 0],
  );
}

/** A member takes one of their own devices off the list — never someone else's. */
export function removeDeviceToken(userId: string, token: string): void {
  db.run(`DELETE FROM device_tokens WHERE token = ? AND user_id = ?`, [token, userId]);
}

/** Send an alert push to every device registered to `userId`: Apple tokens to
 *  APNs, Web Push subscriptions to their endpoint. Fire-and-forget from request
 *  handlers; prunes what is reported gone. A non-Apple token without keys is
 *  skipped and kept: nothing delivers it. Answers how many took it. */
export async function pushToUser(
  userId: string,
  push: {
    title: string; body: string; conversationId?: string;
    /** An entry to open on the tap, `<collection>/<locale>/<slug>`: Carnet's. */
    entry?: string;
    /** A project to open on the tap, and the slug of one of its screens. */
    project?: string; screen?: string;
    /** A page of the settings to open on the tap: "tools". */
    settings?: string;
    /** Only the devices of this app. "carnet" is every device that shows
     *  entries: the Carnet app, and a Maurice app that holds Carnet as a
     *  section (it says so when it registers); an entry means nothing to an
     *  older Maurice app. */
    app?: "maurice" | "carnet";
    /** Not the device signed in under this session: what it did itself. */
    notSession?: string | null;
  },
  send: typeof sendApns = sendApns,
  sendWeb: typeof sendWebPush = sendWebPush,
): Promise<number> {
  const { app, notSession, ...payload } = push;
  const rows = (db.query(`SELECT token, household_tag, platform, p256dh, auth, entries, session FROM device_tokens WHERE user_id = ?`)
    .all(userId) as { token: string; household_tag: string | null; platform: string | null; p256dh: string | null; auth: string | null; entries: number; session: string | null }[])
    .filter((r) => !notSession || r.session !== notSession)
    .filter((r) => !app || appFor(r.platform) === app || (app === "carnet" && r.entries === 1));
  console.log(`[push] pushToUser ${userId}: ${rows.length} token(s)`);
  let taken = 0;
  for (const { token, household_tag, platform, p256dh, auth } of rows) {
    const short = token.startsWith("http") ? new URL(token).host : token.slice(0, 10) + "…";
    if (p256dh && auth && isPushEndpoint(token)) {
      try {
        const r = await sendWeb(token, p256dh, auth, { ...payload, householdTag: household_tag ?? undefined });
        console.log(`[push]   webpush=${short} tag=${household_tag} platform=${platform} → status=${r.status}`);
        if (r.status >= 200 && r.status < 300) taken++;
        if (r.status === 404 || r.status === 410) db.run(`DELETE FROM device_tokens WHERE token = ?`, [token]);
      } catch (e) {
        console.log(`[push]   webpush=${short} send threw: ${e}`);
      }
      continue;
    }
    if (!isApplePlatform(platform)) {
      console.log(`[push]   token=${short} platform=${platform} → skipped (no channel)`);
      continue;
    }
    try {
      const content = { ...payload, householdTag: household_tag ?? undefined };
      const sealed = p256dh && auth ? await sealForDevice(content, p256dh, auth) : undefined;
      const r = await send(token, { ...content, platform: platform ?? undefined, sealed });
      console.log(`[push]   token=${short} tag=${household_tag} platform=${platform}${sealed ? " sealed" : ""} → status=${r.status} reason=${r.reason ?? "ok"}`);
      if (r.ok) taken++;
      if (r.reason === "BadDeviceToken" || r.reason === "Unregistered" || r.status === 410) {
        db.run(`DELETE FROM device_tokens WHERE token = ?`, [token]);
      }
    } catch (e) {
      console.log(`[push]   token=${short} send threw: ${e}`);
      // transient APNs error — leave the token, try again next time
    }
  }
  return taken;
}
