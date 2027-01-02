import { Hono } from "hono";
import { clientAddress } from "../middleware/clientAddress";
import {
  closeOtherSessions,
  createSession,
  hashPassword,
  hashPin,
  revokeSession,
  verifyPassword,
  verifyPin,
  redeemPairingToken,
  redeemInviteCode,
  redeemDeviceLinkCode,
} from "../services/auth";
import {
  getUserByUsername,
  getUserById,
  listUsers,
  adminExists,
  createUser,
  setUserPin,
  setUserPassword,
  getUser,
  householdInfo,
} from "../services/users";
import { PASSWORD_MIN, passwordProblem, pinProblem } from "../services/credentials";
import { isOpenInvite, openInviteKind, redeemOpenInvite } from "../services/invites";
import { requireAuth, viaApiToken } from "../middleware/auth";
import { isLoopbackRequest } from "../middleware/loopback";
import { accountInUse, deviceByCodeIsTold, recordAccountEvent, recordDeviceByCode } from "../services/accountEvents";
import { household as entryHousehold, issueNonce, memberByFingerprint, spendAttestation, verifyAttestation } from "../services/entryByMail";
import { ask as askTerminal, collect as collectTerminal } from "../services/terminals";
import { closeSessionsAfterPinReset, nameSessionInstall } from "../services/auth";
import { pushToUser } from "../services/push";
import { t, userLocale } from "../services/i18n";
import { timingSafeEqual, createHash } from "node:crypto";
import { looksLikeAddress, normalizeAddress } from "../services/entryByMail";
import db from "../db";
import type { Context } from "hono";
import { makeAccountLimiter, makeLimiter } from "../services/loginBrake";

const auth = new Hono();

// ── Rate limiting (anti-brute-force) ────────────────────────────
// The unauthenticated auth endpoints are the surface for guessing: invite codes
// on /enroll, 4–6 digit PINs on /login. Both are reachable from the public
// internet through the Cloudflare tunnel, so both need a brake. Count FAILED
// attempts in a fixed window (successes never count, so a member onboarding many
// devices or a parent mistyping once isn't penalized), per client address
// (middleware/clientAddress.ts: the socket's, never a header the client wrote)
// with a global backstop — and, for a login, per account: someone with many
// addresses still gets only so many guesses at one member's PIN. Kept in the
// database (services/loginBrake.ts): a restart gives nobody a fresh allowance.
const clientIp = clientAddress;

// What a sign-in for an account that does not exist is checked against: a
// hash of something nobody knows, made once, of the same kind as a real one.
let nobodyPasswordHash: Promise<string> | null = null;
let nobodyPinHash: Promise<string> | null = null;
const nobodysPassword = () => (nobodyPasswordHash ??= hashPassword(crypto.randomUUID() + crypto.randomUUID()));
const nobodysPin = () => (nobodyPinHash ??= hashPin(crypto.randomUUID()));

const enrollLimiter = makeLimiter("enroll", 10 * 60 * 1000, 10, 100); // invite codes: 10/IP, 100 global, 10 min
const loginLimiter = makeLimiter("login", 15 * 60 * 1000, 10, 200);  // PINs and the admin password: 10/IP, 200 global, 15 min

/** Failed logins against ONE account, whatever address they come from: 10 in
 *  15 minutes, 30 in a day. A 4-digit PIN then takes most of a year to walk,
 *  not half a day (services/loginBrake.ts). */
const accountLimiter = makeAccountLimiter("account", [
  { windowMs: 15 * 60 * 1000, max: 10 },
  { windowMs: 24 * 60 * 60 * 1000, max: 30 },
]);

// ── POST /api/auth/setup ────────────────────────────────────────
// First-run: create the admin account. Only works if no admin exists, and
// only from the machine itself (middleware/loopback.ts), like the console's
// /admin/setup: a household that has just been started answers on its public
// name before anyone has configured it, and its first administrator is not
// whoever gets there first. On a host, that is the forwarded port
// (ops/admin.ts); at home, the Mac the server runs on.

auth.post("/setup", async (c) => {
  if (adminExists()) {
    return c.json({ error: "Admin already exists" }, 409);
  }
  if (!isLoopbackRequest(c)) {
    return c.json({ error: "The first administrator is created from the machine the server runs on", code: "setup_local_only" }, 403);
  }

  const { username, password, display_name, email } = await c.req.json().catch(() => ({}));
  if (!username || !password) {
    return c.json({ error: "username and password required" }, 400);
  }
  const problem = passwordProblem(password, String(username));
  if (problem) {
    const why = { short: `at least ${PASSWORD_MIN} characters`, name: "not your username", weak: "too easy to guess" }[problem];
    return c.json({ error: `The password must be ${why}`, code: `password_${problem}`, min: PASSWORD_MIN }, 400);
  }

  const user = await createUser({
    username,
    display_name: display_name || username,
    role: "admin",
    password,
    avatar_color: "#2a2622",
    // The address the owner enters by (docs/entry-by-mail.md), when whoever
    // sets the household up knows it.
    ...(looksLikeAddress(normalizeAddress(email)) ? { email: normalizeAddress(email) } : {}),
  });

  const { token } = createSession(user.id);

  return c.json({ user, token }, 201);
});

// ── POST /api/auth/login ────────────────────────────────────────
// Login with username + password (admin) or user_id + PIN (standard)

auth.post("/login", async (c) => {
  const body = await c.req.json();

  // Admin login: username + password. Under the same brake as the PINs: it
  // is reachable from the public internet too, and was not limited until
  // 27 October 2026.
  if (body.username && body.password) {
    const ip = clientIp(c);
    const account = `name:${String(body.username).toLowerCase()}`;
    const retry = loginLimiter.retryAfter(ip) ?? accountLimiter.retryAfter(account);
    if (retry !== null) {
      c.header("Retry-After", String(retry));
      return c.json({ error: "Too many attempts. Try again later." }, 429);
    }
    const record = getUserByUsername(body.username);
    // A name nobody has, a member who is not the administrator and a wrong
    // password cost the same work: the password is checked against a hash in
    // every case, so the time an answer takes says nothing of which it was.
    const known = record && record.role === "admin" && record.password_hash ? record : null;
    // The guess is counted before the hash is checked, and taken back if it
    // was right: checking takes time, and guesses sent together would
    // otherwise all be let through before the first one was counted.
    loginLimiter.recordFailure(ip);
    accountLimiter.recordFailure(account);
    const valid = await verifyPassword(String(body.password), known?.password_hash ?? (await nobodysPassword())) && !!known;
    if (!known || !valid) return c.json({ error: "Invalid credentials" }, 401);
    loginLimiter.forgive(ip);
    accountLimiter.forgive(account);

    const { token } = createSession(record.id, body.device_id);
    return c.json({ user_id: record.id, token });
  }

  // Standard user login: user_id + PIN. Reachable unauthenticated from the
  // public internet through the tunnel, so it is rate-limited, and a PIN is
  // mandatory — a user_id alone (which any member can read from /api/users) must
  // never be enough. An account with no PIN set can only get in by enrolling a
  // device (invite code), which is the flow that then prompts it to set one.
  if (body.user_id) {
    const ip = clientIp(c);
    const account = `id:${String(body.user_id)}`;
    const retry = loginLimiter.retryAfter(ip) ?? accountLimiter.retryAfter(account);
    if (retry !== null) {
      c.header("Retry-After", String(retry));
      return c.json({ error: "Too many attempts. Try again later." }, 429);
    }

    const record = getUserById(body.user_id);
    // One generic failure shape for "no such user", "no PIN set" and "wrong PIN"
    // alike: never disclose which user_ids exist or which lack a PIN.
    const reject = () => c.json({ error: "Invalid credentials" }, 401);

    // A request with no PIN is told so before the account is looked at: the
    // answer must not depend on whether the member exists.
    if (!body.pin) return c.json({ error: "PIN required" }, 401);
    // And the PIN is checked against a hash in every case, for the same reason
    // as the password above.
    const known = record?.pin_hash ? record : null;
    // Counted before the check, taken back if right: as for the password above.
    loginLimiter.recordFailure(ip);
    accountLimiter.recordFailure(account);
    const valid = await verifyPin(String(body.pin).trim(), known?.pin_hash ?? (await nobodysPin())) && !!known;
    if (!known || !valid) return reject();
    loginLimiter.forgive(ip);
    accountLimiter.forgive(account);

    const { token } = createSession(record.id, body.device_id);
    return c.json({ user_id: record.id, token });
  }

  return c.json({ error: "Provide username+password or user_id+pin" }, 400);
});

// ── POST /api/auth/enroll ───────────────────────────────────────
// Redeem an invite code on a fresh device → a session for that member, with no
// admin password needed. Members are told to set a PIN next; guests aren't.
//
// An open invitation (someone not yet a member) takes two calls: without a
// name it answers `needs_profile` and leaves the code unused, so the app can
// ask who is joining; with `display_name` (and optionally `avatar_color`) it
// makes the member and signs them in.

auth.post("/enroll", async (c) => {
  const ip = clientIp(c);
  // The body is read first: from the count read here to the failure written
  // below nothing waits, so codes sent together are counted one by one.
  const { code, device_id, display_name, avatar_color } = await c.req.json().catch(() => ({}));
  const retry = enrollLimiter.retryAfter(ip);
  if (retry !== null) {
    c.header("Retry-After", String(retry));
    return c.json({ error: "Too many attempts. Try again later." }, 429);
  }
  if (!code) return c.json({ error: "code required" }, 400);

  if (isOpenInvite(String(code))) {
    const name = String(display_name ?? "").trim().slice(0, 40);
    if (!name) {
      // A guest a member invited is told whose guest they will be.
      const kind = openInviteKind(String(code));
      return c.json({
        needs_profile: true,
        household: householdInfo().name,
        role: kind?.role ?? "standard",
        ...(kind?.role === "guest" ? { invited_by: kind.invited_by } : {}),
      });
    }
    const color = /^#[0-9a-fA-F]{6}$/.test(String(avatar_color ?? "")) ? String(avatar_color) : undefined;
    const joined = await redeemOpenInvite(String(code), { display_name: name, avatar_color: color });
    if (!joined) {
      // Taken between the two calls — by the other phone that scanned it.
      enrollLimiter.recordFailure(ip);
      return c.json({ error: "Invalid or expired code" }, 401);
    }
    const { token } = createSession(joined.userId, device_id);
    // A guest enrolls without a PIN, as the console's guests do.
    return c.json({ user_id: joined.userId, token, role: joined.role, needs_pin: joined.role !== "guest" });
  }

  // A code the member made on a device of theirs (POST /api/me/device-code):
  // they know, so no account event; their PIN is already set.
  const own = redeemDeviceLinkCode(String(code));
  if (own) {
    const user = getUserById(own.userId);
    if (!user) return c.json({ error: "User not found" }, 404);
    const { token } = createSession(user.id, device_id);
    return c.json({ user_id: user.id, token, role: user.role, needs_pin: !user.pin_hash });
  }

  const redeemed = redeemInviteCode(code, typeof device_id === "string" ? device_id : null);
  if (!redeemed) {
    enrollLimiter.recordFailure(ip);
    return c.json({ error: "Invalid or expired code" }, 401);
  }
  const user = getUserById(redeemed.userId);
  if (!user) {
    enrollLimiter.recordFailure(ip);
    return c.json({ error: "User not found" }, 404);
  }
  // Every such code is the admin's (POST /api/users/:id/invite, the console).
  // Into an account already in use, the member is told — written before the
  // session exists, so no device gets in untold (services/accountEvents.ts).
  if (deviceByCodeIsTold(db, user, typeof device_id === "string" ? device_id : null)) {
    recordDeviceByCode(db, user.id, redeemed);
  }
  const { token } = createSession(user.id, device_id);
  return c.json({ user_id: user.id, token, role: user.role, needs_pin: user.role !== "guest" });
});

// ── POST /api/auth/nonce ────────────────────────────────────────
// Entering by mail (docs/entry-by-mail.md): the nonce an app has the tower
// write into its attestation, so that one intercepted on its way here is of
// no use to anyone else. Anyone may ask; every ask counts.

/** What tells a member's other devices; an object so a suite can listen. */
export const entryPush = { send: pushToUser as (userId: string, push: { title: string; body: string }) => Promise<void> };

const nonceLimiter = makeLimiter("entry-nonce", 10 * 60 * 1000, 30, 3000);
const attestLimiter = makeLimiter("entry-attest", 10 * 60 * 1000, 10, 200);

auth.post("/nonce", (c) => {
  const ip = clientIp(c);
  const retry = nonceLimiter.retryAfter(ip);
  if (retry !== null) {
    c.header("Retry-After", String(retry));
    return c.json({ error: "Too many attempts. Try again later." }, 429);
  }
  nonceLimiter.recordFailure(ip);
  return c.json({ nonce: issueNonce() });
});

// ── POST /api/auth/attested ─────────────────────────────────────
// The tower says an address answered; this household finds the member who
// has it and decides. A household of one asks nothing more. With several
// members a PIN stands between the members: asked when there is one, chosen
// when there is none. `use: pin` replaces a forgotten PIN and closes the
// member's other sessions. The attestation is spent when a session opens,
// not before: one that met a PIN question comes back with the answer.

auth.post("/attested", async (c) => {
  const ip = clientIp(c);
  const body = await c.req.json().catch(() => ({}));
  const retry = attestLimiter.retryAfter(ip);
  if (retry !== null) {
    c.header("Retry-After", String(retry));
    return c.json({ error: "Too many attempts. Try again later." }, 429);
  }
  const attested = await verifyAttestation(body.attestation);
  if (!attested) {
    attestLimiter.recordFailure(ip);
    return c.json({ error: "This attestation is not valid here", code: "attestation_invalid" }, 401);
  }
  const member = memberByFingerprint(attested.sub);
  if (!member) return c.json({ error: "No member here has this address", code: "unknown_member" }, 404);

  const several = entryHousehold.members() > 1;
  const pin = body.pin == null ? "" : String(body.pin).trim();
  const newPin = body.new_pin == null ? "" : String(body.new_pin).trim();
  const account = `id:${member.id}`;
  let setPin = false;

  if (attested.use === "pin") {
    if (!newPin) return c.json({ error: "Choose a PIN", code: "pin_to_choose" }, 409);
    setPin = true;
  } else if (member.pin_hash) {
    if (!pin) return c.json({ error: "PIN required", code: "pin_required" }, 401);
    const wait = accountLimiter.retryAfter(account);
    if (wait !== null) {
      c.header("Retry-After", String(wait));
      return c.json({ error: "Too many attempts. Try again later." }, 429);
    }
    // Counted before the check, taken back if right: as at sign-in.
    accountLimiter.recordFailure(account);
    if (!(await verifyPin(pin, member.pin_hash))) return c.json({ error: "PIN required", code: "pin_required", wrong: true }, 401);
    accountLimiter.forgive(account);
  } else if (several && member.role !== "guest") {
    // A guest has no PIN, as before; everyone else chooses one once the
    // household has more than one member.
    if (!newPin) return c.json({ error: "Choose a PIN", code: "pin_to_choose" }, 409);
    setPin = true;
  }
  if (setPin) {
    const problem = pinProblem(newPin);
    if (problem === "format") return c.json({ error: "PIN must be 4–6 digits", code: "pin_format" }, 400);
    if (problem) return c.json({ error: "This PIN is too easy to guess", code: "pin_weak" }, 400);
  }

  if (!spendAttestation(attested)) return c.json({ error: "This attestation is not valid here", code: "attestation_invalid" }, 401);

  // Told before the session exists, as for a code: a device that enters an
  // account in use, or a PIN that changes, leaves a line for the member.
  const inUse = accountInUse(db, member.id);
  let told: "pin_by_mail" | "device_by_mail" | null = null;
  if (setPin) {
    const replaced = !!member.pin_hash;
    await setUserPin(member.id, newPin);
    if (replaced) {
      closeSessionsAfterPinReset(member.id);
      told = "pin_by_mail";
    }
  } else if (inUse) {
    told = "device_by_mail";
  }
  if (told) {
    recordAccountEvent(db, member.id, told);
    // And said at once on the devices they already have (the one coming in
    // has registered for nothing yet): a mailbox someone else reads is the
    // one way in here, and its owner should hear of it without opening the app.
    const lang = userLocale(member.id);
    void entryPush.send(member.id, { title: t(lang, `push.${told}`), body: t(lang, `push.${told}_body`) });
  }

  // They are in: the invitation that brought them has done its work.
  db.run(`UPDATE users SET invitation_id = NULL, invitation_state = NULL WHERE id = ?`, [member.id]);
  const device = body.device && typeof body.device === "object" ? body.device : {};
  const install = typeof device.install_id === "string" && /^[A-Za-z0-9-]{8,64}$/.test(device.install_id) ? device.install_id : null;
  const { token } = createSession(member.id, install ?? undefined);
  if (install) nameSessionInstall(token, install);
  return c.json({ user_id: member.id, token, role: member.role });
});

// ── POST /api/auth/review ───────────────────────────────────────
// The review instance only: the people who test the app for a store are
// given an address and a word, and cannot read a mailbox of ours. Set
// MAURICE_REVIEW_ENTRY="<address>:<word>" on that one household and nowhere
// else; without it the route does not exist.

auth.post("/review", async (c) => {
  const set = (process.env.MAURICE_REVIEW_ENTRY ?? "").trim();
  const cut = set.indexOf(":");
  if (cut < 1 || set.length - cut - 1 < 8) return c.json({ error: "Not found" }, 404);
  const ip = clientIp(c);
  const body = await c.req.json().catch(() => ({}));
  const retry = loginLimiter.retryAfter(ip);
  if (retry !== null) {
    c.header("Retry-After", String(retry));
    return c.json({ error: "Too many attempts. Try again later." }, 429);
  }
  const same = (a: string, b: string) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
  const address = normalizeAddress(set.slice(0, cut));
  loginLimiter.recordFailure(ip);
  const right = same(normalizeAddress(body.email), address) && same(String(body.word ?? ""), set.slice(cut + 1));
  const member = right ? (db.query(`SELECT id, role FROM users WHERE lower(email) = ?`).get(address) as { id: string; role: string } | null) : null;
  if (!member) return c.json({ error: "Invalid credentials" }, 401);
  loginLimiter.forgive(ip);
  const { token } = createSession(member.id);
  return c.json({ user_id: member.id, token, role: member.role });
});

// ── POST /api/auth/set-pin ──────────────────────────────────────
// A member sets their own PIN (after enrolling, or to change it — a change
// signs their other devices out) — from a session, which a device got by a code or by the PIN itself. Not with an API
// token: the key a connected tool holds would otherwise set a PIN, sign in
// with it, and be a full session.

auth.post("/set-pin", requireAuth, async (c) => {
  if (viaApiToken(c)) return c.json({ error: "session_required" }, 403);
  const { pin } = await c.req.json().catch(() => ({}));
  const p = String(pin ?? "").trim();
  const problem = pinProblem(p);
  if (problem === "format") return c.json({ error: "PIN must be 4–6 digits", code: "pin_format" }, 400);
  if (problem) return c.json({ error: "This PIN is too easy to guess", code: "pin_weak" }, 400);
  // A PIN that replaces another closes the member's other sessions: whoever
  // had learned the old one is out. A first PIN closes nothing — the devices
  // a new member enrolled by code have had no PIN to give away.
  const had = !!getUserById(c.get("userId"))?.pin_hash;
  await setUserPin(c.get("userId"), p);
  if (had) closeOtherSessions(c.get("userId"), (c.req.header("Authorization") ?? "").slice(7));
  return c.json({ ok: true });
});

// ── POST /api/auth/password ─────────────────────────────────────
// The administrator changes their own password: the current one first, under
// the login brake (a stolen session must not be enough to lock the owner
// out), then a new one that passes passwordProblem. Every other session of
// the admin is closed: a device that knew the old password is out.

auth.post("/password", requireAuth, async (c) => {
  if (viaApiToken(c)) return c.json({ error: "session_required" }, 403);
  const ip = clientIp(c);
  const retry = loginLimiter.retryAfter(ip);
  if (retry !== null) {
    c.header("Retry-After", String(retry));
    return c.json({ error: "Too many attempts. Try again later." }, 429);
  }
  const { current_password, new_password } = await c.req.json().catch(() => ({}));
  const me = getUserById(c.get("userId"));
  if (!me || me.role !== "admin" || !me.password_hash) return c.json({ error: "Only the administrator has a password" }, 403);
  // Counted before the check, taken back if right: as at sign-in.
  loginLimiter.recordFailure(ip);
  if (!current_password || !(await verifyPassword(String(current_password), me.password_hash))) {
    // 403, not 401: the session is fine, the password is not — a client takes
    // a 401 on a signed request for a session that ended, and signs out.
    return c.json({ error: "The current password is not right", code: "password_wrong" }, 403);
  }
  loginLimiter.forgive(ip);
  const user = getUser(me.id);
  const problem = passwordProblem(new_password, user?.username);
  if (problem) {
    const why = { short: `at least ${PASSWORD_MIN} characters`, name: "not your username", weak: "too easy to guess" }[problem];
    return c.json({ error: `The new password must be ${why}`, code: `password_${problem}`, min: PASSWORD_MIN }, 400);
  }
  await setUserPassword(me.id, String(new_password));
  closeOtherSessions(me.id, c.req.header("Authorization")!.slice(7));
  return c.json({ ok: true });
});

// ── POST /api/auth/logout ───────────────────────────────────────

auth.post("/logout", requireAuth, (c) => {
  const authHeader = c.req.header("Authorization")!;
  const token = authHeader.slice(7);
  revokeSession(token);
  return c.json({ ok: true });
});

// ── POST /api/auth/terminal ─────────────────────────────────────
// A terminal asks to be let in (services/terminals.ts): { name } → the code it
// shows, and what it asks again with. The member types the code in the app.
// /terminal/token answers 202 until they have, then { token } once.

const terminalLimiter = makeLimiter("terminal", 10 * 60 * 1000, 20, 300);
auth.post("/terminal", async (c) => {
  const ip = clientIp(c), body = await c.req.json().catch(() => ({})), retry = terminalLimiter.retryAfter(ip);
  if (retry !== null) { c.header("Retry-After", String(retry)); return c.json({ error: "Too many attempts. Try again later." }, 429); }
  terminalLimiter.recordFailure(ip);
  const asked = askTerminal(body?.name, ip);
  return asked ? c.json({ ...asked, household: householdInfo().name }, 201) : c.json({ error: "busy" }, 503);
});
auth.post("/terminal/token", async (c) => {
  const got = await collectTerminal((await c.req.json().catch(() => ({})))?.poll);
  c.header("Cache-Control", "no-store");
  if (got === "waiting") return c.json({ waiting: true }, 202);
  return got === "over" ? c.json({ error: "over" }, 410) : c.json({ token: got.token, member: getUser(got.member)?.display_name ?? "", household: householdInfo().name });
});

// ── POST /api/auth/pair ─────────────────────────────────────────
// Device pairing: accept a pairing token, return device_id

auth.post("/pair", async (c) => {
  const { pairing_token } = await c.req.json();
  if (!pairing_token) {
    return c.json({ error: "pairing_token required" }, 400);
  }

  const result = redeemPairingToken(pairing_token);
  if (!result) {
    return c.json({ error: "Invalid or expired pairing token" }, 400);
  }

  return c.json({ device_id: result.deviceId });
});

export default auth;
