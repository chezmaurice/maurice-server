import { cleanReason } from "../services/accountEvents";
import { Hono } from "hono";
import { requireAuth, requireAdmin, listApiTokens, revokeApiToken, createApiToken, getRawApiToken, viaApiToken } from "../middleware/auth";
import {
  listUsers,
  getUser,
  createUser,
  updateUser,
  setUserAvatar,
  getUserPreferences,
  updateUserPreferences,
  getGuestContacts,
  guestCanReach,
  updateHousehold,
} from "../services/users";
import { unreadRoomCount } from "../services/conversations";
import { saveAvatar } from "../services/avatars";
import { registerDeviceToken, removeDeviceToken } from "../services/push";
import { b64urlDecode, isPushEndpoint } from "../services/webpush";
import { isApplePlatform } from "../services/apns";
import { blockMember, unblockMember } from "../services/safety";
import { createInviteCode, getInviteForUser, nameSessionInstall, revokeInvite, sessionKey } from "../services/auth";
import { createOpenInvite, listOpenInvites, revokeOpenInvite } from "../services/invites";
import { EraseError, eraseMember } from "../services/memberErase";
import { parseDeviceReport, recordDevice } from "../services/memberDevices";
import { pinProblem } from "../services/credentials";
import { looksLikeAddress, normalizeAddress, addressFingerprint } from "../services/entryByMail";
import { forgetAddress, invite, refreshInvitations } from "../services/tower";
import { usernameFor } from "../services/invites";
import db from "../db";

const users = new Hono();

// All user routes require auth
users.use("/*", requireAuth);

// ── GET /api/users ──────────────────────────────────────────────
// List all household users (any authenticated user can see the roster)

users.get("/", async (c) => {
  // The admin's list says what became of each pending invitation.
  if (c.get("userRole") === "admin") await refreshInvitations();
  let all = listUsers();
  const role = c.get("userRole");
  // A guest only sees the people they're allowed to talk to (plus themselves).
  if (role === "guest") {
    const reach = new Set([c.get("userId"), ...getGuestContacts(c.get("userId"))]);
    all = all.filter((u) => reach.has(u.id));
  }
  // `reachable`: whether the one asking may talk and share files with them,
  // which a guest's contact list decides.
  const reachable = (id: string) => guestCanReach(c.get("userId"), id);
  // Standard/guest users get a minimal view
  if (role !== "admin") {
    return c.json(
      all.map((u) => ({
        id: u.id,
        display_name: u.display_name,
        avatar_color: u.avatar_color,
        avatar_url: u.avatar_url,
        has_pin: u.has_pin,
        role: u.role,
        reachable: reachable(u.id),
      }))
    );
  }
  return c.json(all.map((u) => ({ ...u, reachable: reachable(u.id) })));
});

// ── GET /api/users/me ───────────────────────────────────────────

users.get("/me", (c) => {
  const user = getUser(c.get("userId"));
  if (!user) return c.json({ error: "User not found" }, 404);
  return c.json(user);
});

// ── PATCH /api/users/me ─────────────────────────────────────────

users.patch("/me", async (c) => {
  const body = await c.req.json();
  const allowed = ["display_name", "profile_text"];
  const updates: Record<string, any> = {};

  for (const key of allowed) {
    if (body[key] !== undefined) updates[key] = body[key];
  }

  const user = await updateUser(c.get("userId"), updates);
  return c.json(user);
});

// ── PUT /api/users/:id/avatar ───────────────────────────────────
// Set a member's photo avatar from a base64 data URI. A member may set their
// own; admins may set anyone's. Returns the updated user.

users.put("/:id/avatar", async (c) => {
  const id = c.req.param("id");
  const callerId = c.get("userId");
  if (id !== callerId && c.get("userRole") !== "admin") {
    return c.json({ error: "Forbidden" }, 403);
  }
  const { image } = await c.req.json().catch(() => ({}));
  if (!image) return c.json({ error: "image required" }, 400);
  try {
    const { url } = saveAvatar(image);
    const user = setUserAvatar(id, url);
    if (!user) return c.json({ error: "User not found" }, 404);
    return c.json(user);
  } catch (err: any) {
    return c.json({ error: err?.message || "Invalid image" }, 400);
  }
});

// ── Device push tokens ───────────────────────────────────────
// The active user registers this device's push address; re-registered on
// switch. An Apple app sends its APNs token, and — since November 2026 — the
// keys its notification extension decrypts pushes with. The Android app sends a
// Web Push subscription from UnifiedPush: the endpoint URL as token, and its keys.

/** Keys an Apple device can be sealed to: a P-256 point and a 16-byte secret. */
function appleKeysValid(k: { p256dh: string; auth: string }): boolean {
  try {
    const pub = b64urlDecode(k.p256dh);
    return pub.length === 65 && pub[0] === 4 && b64urlDecode(k.auth).length === 16;
  } catch {
    return false;
  }
}

users.post("/me/device-token", async (c) => {
  const { token, platform, household_tag, keys, entries } = await c.req.json().catch(() => ({}));
  if (!token) return c.json({ error: "token required" }, 400);
  let pushKeys: { p256dh: string; auth: string } | undefined;
  if (keys) {
    if (typeof keys.p256dh !== "string" || typeof keys.auth !== "string") return c.json({ error: "keys.p256dh and keys.auth required" }, 400);
    pushKeys = { p256dh: keys.p256dh, auth: keys.auth };
    if (isApplePlatform(platform ? String(platform) : "ios") && !isPushEndpoint(String(token))) {
      if (!appleKeysValid(pushKeys)) return c.json({ error: "keys must be a P-256 public key and a 16-byte secret" }, 400);
    } else if (!isPushEndpoint(String(token))) {
      return c.json({ error: "a Web Push endpoint must be an https URL" }, 400);
    }
  }
  // Under which session: a session token (not a maur_ token, which is not a
  // device signed in) ties the registration to it.
  const bearer = (c.req.header("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  const session = bearer && !bearer.startsWith("maur_") ? sessionKey(bearer) : null;
  registerDeviceToken(c.get("userId"), String(token), String(platform || "ios"), household_tag ? String(household_tag) : undefined, pushKeys, session, entries === true);
  return c.json({ ok: true });
});

users.delete("/me/device-token/:token", (c) => {
  removeDeviceToken(c.get("userId"), c.req.param("token"));
  return c.json({ ok: true });
});

// The current member's unread roll-up for this foyer (rooms with new messages
// from others) — the app polls this per household for the switcher badge.
users.get("/me/unread", (c) => {
  return c.json({ unread: unreadRoomCount(c.get("userId")) });
});

// Household identity (name / colour / icon) — admin only.
users.patch("/household", requireAdmin, async (c) => {
  const { name, color, icon } = await c.req.json().catch(() => ({}));
  updateHousehold({
    ...(name !== undefined ? { name: String(name) } : {}),
    ...(color !== undefined ? { color: String(color) } : {}),
    ...(icon !== undefined ? { icon: String(icon) } : {}),
  });
  return c.json({ ok: true });
});

// ── GET /api/users/me/preferences ─────────────────────────────

users.get("/me/preferences", (c) => {
  const prefs = getUserPreferences(c.get("userId"));
  return c.json(prefs);
});

// ── PATCH /api/users/me/preferences ──────────────────────────

users.patch("/me/preferences", async (c) => {
  const body = await c.req.json();
  const prefs = updateUserPreferences(c.get("userId"), body);
  return c.json(prefs);
});

// ── POST /api/users/me/device ─────────────────────────────────
// The app says what it runs on: kind, model, system and app versions. Sent
// when one of them changes, and about weekly so the household knows the device
// is still in use.

users.post("/me/device", async (c) => {
  const report = parseDeviceReport(await c.req.json().catch(() => null));
  if (!report) return c.json({ error: "invalid_device" }, 400);
  recordDevice(c.get("userId"), report);
  // The session it was said from is that install's: the member's list of
  // sign-ins names the device from it. A key is no sign-in, and names none.
  if (!viaApiToken(c)) nameSessionInstall((c.req.header("Authorization") ?? "").slice(7), report.install_id);
  return c.json({ ok: true });
});

// ── POST /api/users/me/mcp-token ────────────────────────────────
// Get-or-create the member's single "mcp-settings" token. Idempotent so every
// device of the same member converges on the SAME token — important because
// Claude.ai/Desktop store one bearer per connection. Pass { rotate: true } to
// force a fresh token (revokes the old one, breaking other devices until they
// reload).

users.post("/me/mcp-token", async (c) => {
  // Shown, replaced or revoked from a device the member signed in on: a key
  // does not hand out, replace or revoke the member's keys.
  if (viaApiToken(c)) return c.json({ error: "session_required" }, 403);
  const userId = c.get("userId");
  const body = await c.req.json().catch(() => ({}));
  const rotate = body?.rotate === true;

  if (!rotate) {
    // Return the existing recoverable token if one is already provisioned.
    const existingRaw = getRawApiToken(userId, "mcp-settings");
    if (existingRaw) return c.json({ rawToken: existingRaw });
  }

  // Rotating, or no recoverable token exists yet: clear any old ones and mint.
  const existing = listApiTokens(userId).filter((t) => t.label === "mcp-settings");
  for (const t of existing) {
    revokeApiToken(t.id, userId);
  }
  const { rawToken } = await createApiToken(userId, "mcp-settings", "mcp", true);
  return c.json({ rawToken });
});

// ── DELETE /api/users/me/mcp-token ──────────────────────────────
// Revoke the member's "mcp-settings" token (if any).

users.delete("/me/mcp-token", (c) => {
  if (viaApiToken(c)) return c.json({ error: "session_required" }, 403);
  const userId = c.get("userId");
  const existing = listApiTokens(userId).filter((t) => t.label === "mcp-settings");
  for (const t of existing) {
    revokeApiToken(t.id, userId);
  }
  return c.json({ ok: true });
});

// ── Admin-only: CRUD on other users ─────────────────────────────

// POST /api/users (admin creates a new household member)
users.post("/", requireAdmin, async (c) => {
  const body = await c.req.json();
  // By address (docs/entry-by-mail.md): a name and an address, and the tower
  // mails the invitation. The username is made from the name.
  if (body.email !== undefined) return inviteByAddress(c, body);
  if (!body.username || !body.display_name) {
    return c.json({ error: "username and display_name required" }, 400);
  }
  if (body.pin != null && body.pin !== "" && pinProblem(body.pin)) {
    return c.json({ error: pinProblem(body.pin) === "format" ? "PIN must be 4–6 digits" : "This PIN is too easy to guess", code: `pin_${pinProblem(body.pin)}` }, 400);
  }

  try {
    const user = await createUser(body);
    return c.json(user, 201);
  } catch (err: any) {
    if (err.message?.includes("UNIQUE")) {
      return c.json({ error: "Username already taken" }, 409);
    }
    throw err;
  }
});

/** Why the tower did not send, as the app is told. */
function towerRefusal(c: any, r: { status: number; retry_after?: number }) {
  if (r.status === 429) {
    if (r.retry_after) c.header("Retry-After", String(r.retry_after));
    return c.json({ error: "Too many invitations for now", code: "invitations_limited", retry_after: r.retry_after ?? null }, 429);
  }
  return c.json({ error: "The invitation could not be sent", code: "tower_unreachable" }, 502);
}

const inviterLang = (userId: string): string => {
  const p = getUserPreferences(userId);
  return p.locale ?? p.device_locale ?? "en";
};

async function inviteByAddress(c: any, body: any) {
  const name = typeof body.display_name === "string" ? body.display_name.trim() : "";
  const email = normalizeAddress(body.email);
  if (!name || name.length > 60) return c.json({ error: "invalid display_name" }, 400);
  if (!looksLikeAddress(email)) return c.json({ error: "This does not look like a mail address", code: "email_invalid" }, 400);
  const role = body.role === "guest" ? "guest" : "standard";
  const owner = getUser(c.get("userId"))!;
  // Once there are several members a PIN stands between them: the owner's
  // comes first, and the app asks for it saying why.
  if (!owner.has_pin) return c.json({ error: "Choose your own PIN before inviting someone", code: "owner_pin_first" }, 409);
  if (db.query(`SELECT 1 FROM users WHERE lower(email) = ?`).get(email)) {
    return c.json({ error: "This address is already a member's", code: "email_taken" }, 409);
  }
  // The mail first: a member nobody could invite is not left behind.
  const sent = await invite(email, typeof body.lang === "string" ? body.lang : inviterLang(owner.id), { first_name: name, inviter_name: owner.display_name });
  if (!sent.ok) return towerRefusal(c, sent);
  const user = await createUser({ username: usernameFor(name), display_name: name, role, email, avatar_color: typeof body.avatar_color === "string" && /^#[0-9a-fA-F]{6}$/.test(body.avatar_color) ? body.avatar_color : undefined });
  db.run(`UPDATE users SET invitation_id = ?, invitation_state = 'sent' WHERE id = ?`, [sent.id, user.id]);
  return c.json(getUser(user.id), 201);
}

// POST /api/users/:id/invitation — the invitation again, to the same address.
users.post("/:id/invitation", requireAdmin, async (c) => {
  const user = getUser(c.req.param("id"));
  if (!user) return c.json({ error: "User not found" }, 404);
  if (!user.email) return c.json({ error: "This member has no address", code: "email_missing" }, 409);
  const owner = getUser(c.get("userId"))!;
  const sent = await invite(user.email, inviterLang(owner.id), { first_name: user.display_name, inviter_name: owner.display_name });
  if (!sent.ok) return towerRefusal(c, sent);
  db.run(`UPDATE users SET invitation_id = ?, invitation_state = 'sent' WHERE id = ?`, [sent.id, user.id]);
  return c.json(getUser(user.id));
});

// ── Admin-only: invitations ─────────────────────────────────────
// The app's "Members" screen hands these out as QR codes. Open invitations
// bring someone new; a member's own code adds a device for someone already here.

// GET /api/users/invites — open invitations still waiting for someone
users.get("/invites", requireAdmin, (c) => c.json({ invites: listOpenInvites() }));

// POST /api/users/invites — invite someone new
users.post("/invites", requireAdmin, (c) => c.json(createOpenInvite(c.get("userId")), 201));

// DELETE /api/users/invites/:code — withdraw an unused invitation
users.delete("/invites/:code", requireAdmin, (c) => {
  if (!revokeOpenInvite(c.req.param("code"))) return c.json({ error: "Invitation not found" }, 404);
  return c.json({ ok: true });
});

// GET /api/users/:id/invite — the member's current device code, if any
users.get("/:id/invite", requireAdmin, (c) => {
  const id = c.req.param("id");
  if (!getUser(id)) return c.json({ error: "User not found" }, 404);
  return c.json({ invite: getInviteForUser(id) });
});

// POST /api/users/:id/invite — a (new) device code for this member; replaces
// the old one. For someone else's account the admin says why, and the member
// reads it (services/accountEvents.ts): { purpose: "member_request" } — they
// asked (a new phone, a forgotten PIN) — or { purpose: "admin_entry", reason }
// — the admin's own way in, with a reason in their words, required. An app
// from before the question sends neither: the code is made, and its use is
// written without a reason.
users.post("/:id/invite", requireAdmin, async (c) => {
  const id = c.req.param("id");
  if (!getUser(id)) return c.json({ error: "User not found" }, 404);
  const body = await c.req.json().catch(() => ({}));
  const purpose = body?.purpose == null ? null : String(body.purpose);
  if (purpose !== null && purpose !== "member_request" && purpose !== "admin_entry") {
    return c.json({ error: "purpose must be member_request or admin_entry", code: "purpose_invalid" }, 400);
  }
  const reason = cleanReason(body?.reason);
  if (purpose === "admin_entry" && !reason) {
    return c.json({ error: "Say why you are going into this account", code: "reason_required" }, 400);
  }
  const { code, expiresAt } = createInviteCode(id, 7, { purpose, reason });
  return c.json({ code, expires_at: expiresAt }, 201);
});

// DELETE /api/users/:id/invite — revoke the member's device code
users.delete("/:id/invite", requireAdmin, (c) => {
  revokeInvite(c.req.param("id"));
  return c.json({ ok: true });
});

// PATCH /api/users/:id (admin edits a user)
// What the app's member sheet changes: the name and colour others see, and
// what Maurice knows of them. Never the PIN: an admin who sets someone's PIN
// can sign in as them, untold — the way in for a forgotten PIN is a device
// code (POST /:id/invite), which the member is told about. The console, on the
// machine itself, still sets one.
users.patch("/:id", requireAdmin, async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object") return c.json({ error: "invalid body" }, 400);
  if (body.pin !== undefined) return c.json({ error: "a member sets their own PIN; give them a device code" }, 403);
  // A corrected address: the old one is no longer this household's, and the
  // invitation goes to the new one. The admin corrects a member who has not
  // come in yet; afterwards an address is its member's to change.
  if (body.email !== undefined) {
    const target = getUser(id);
    if (!target) return c.json({ error: "User not found" }, 404);
    const email = normalizeAddress(body.email);
    if (!looksLikeAddress(email)) return c.json({ error: "This does not look like a mail address", code: "email_invalid" }, 400);
    if (target.last_active_at && target.email) return c.json({ error: "This member is already in: their address is theirs to change", code: "email_theirs" }, 403);
    if (db.query(`SELECT 1 FROM users WHERE lower(email) = ? AND id != ?`).get(email, id)) {
      return c.json({ error: "This address is already a member's", code: "email_taken" }, 409);
    }
    if (email !== target.email) {
      const owner = getUser(c.get("userId"))!;
      const sent = await invite(email, inviterLang(owner.id), { first_name: target.display_name, inviter_name: owner.display_name });
      if (!sent.ok) return towerRefusal(c, sent);
      if (target.email) void forgetAddress(addressFingerprint(target.email));
      db.run(`UPDATE users SET email = ?, invitation_id = ?, invitation_state = 'sent' WHERE id = ?`, [email, sent.id, id]);
    }
  }
  const updates: { display_name?: string; avatar_color?: string; profile_text?: string } = {};
  if (body.display_name !== undefined) {
    const name = typeof body.display_name === "string" ? body.display_name.trim() : "";
    if (!name || name.length > 60) return c.json({ error: "invalid display_name" }, 400);
    updates.display_name = name;
  }
  if (body.avatar_color !== undefined) {
    if (typeof body.avatar_color !== "string" || !/^#[0-9a-fA-F]{6}$/.test(body.avatar_color)) return c.json({ error: "invalid avatar_color" }, 400);
    updates.avatar_color = body.avatar_color;
  }
  if (body.profile_text !== undefined) {
    if (typeof body.profile_text !== "string") return c.json({ error: "invalid profile_text" }, 400);
    updates.profile_text = body.profile_text;
  }
  const user = await updateUser(id, updates);
  if (!user) return c.json({ error: "User not found" }, 404);
  return c.json(user);
});

// DELETE /api/users/:id (admin deletes a user) — the account and everything
// that was theirs, wherever it lives (services/memberErase.ts). An admin
// leaves through POST /api/me/erase, where their password is asked again.
users.delete("/:id", requireAdmin, async (c) => {
  const id = c.req.param("id");
  // Prevent self-deletion
  if (id === c.get("userId")) {
    return c.json({ error: "Cannot delete yourself" }, 400);
  }
  // The tower is told the household no longer knows their address.
  const gone = getUser(id)?.email;
  try {
    const erased = await eraseMember(id, "account");
    if (gone) void forgetAddress(addressFingerprint(gone));
    return c.json({ ok: true, erased });
  } catch (e) {
    if (e instanceof EraseError) return c.json({ error: e.code === "not_found" ? "User not found" : e.code }, e.code === "not_found" ? 404 : 409);
    throw e;
  }
});

// ── Block / unblock another member (self-scoped, per-member) ────
// Hides the blocked member's messages from the caller in shared rooms and stops
// the blocked member from pulling the caller into a room. Member↔member only —
// not framed as protection from a hostile operator.

users.post("/:id/block", (c) => {
  const target = c.req.param("id");
  if (target === c.get("userId")) return c.json({ error: "cannot block yourself" }, 400);
  if (!getUser(target)) return c.json({ error: "Unknown member" }, 404);
  blockMember(c.get("userId"), target);
  return c.json({ ok: true }, 201);
});

users.delete("/:id/block", (c) => {
  unblockMember(c.get("userId"), c.req.param("id"));
  return c.json({ ok: true });
});

export default users;
