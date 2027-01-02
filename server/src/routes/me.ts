// /api/me — what the signed-in member may know about themselves that no
// other route carries. (Their profile is /api/users/me.)
import { askedBy, endTerminal, letIn, terminalsOf } from "../services/terminals";
import { makeLimiter } from "../services/loginBrake";
import { clientAddress, origin } from "../middleware/clientAddress";
import { userLocale } from "../services/i18n";
import { HOSTED_PROVIDERS, providerToChoose } from "../services/providerChange";
import { OWN_KEY_PROVIDERS } from "../services/host";
import { Hono } from "hono";
import { requestOrigin } from "../../lib/requestOrigin";
import type { Context } from "hono";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { createApiToken, getRawApiToken, listApiTokens, requireAuth, revokeApiToken, viaApiToken } from "../middleware/auth";
import { ArchiveError } from "../services/archive";
import { listAccountEvents, markAccountEventsSeen } from "../services/accountEvents";
import db from "../db";
import { closeOtherSessions, closeOwnSession, createDeviceLinkCode, deviceLinkCodeState, listOwnSessions, verifyPassword, verifyPin } from "../services/auth";
import { householdBudget, shownMemberUsage, usageFor } from "../services/budget";
import { gardensRoot } from "../services/gardensRoot";
import { storeConfig } from "../services/store";
import { isGardenDir } from "../services/gitHttp";
import { exportsConversations, setExportsConversations } from "../services/gardenExport";
import { uploadsDir } from "../services/chatImport";
import { importMember, memberExportResponse } from "../services/memberArchive";
import { EraseError, eraseMember, type EraseScope } from "../services/memberErase";
import { getUserById, getUser } from "../services/users";
import {
  createGuestInvite, guestInviteState, guestsInvitedBy, listGuestInvites, mayInviteGuests, revokeGuestInvite,
} from "../services/invites";
import { ancillaryTable } from "../services/ancillary";
import {
  embeddingProvider, getConsent, isLocalProvider, consentInfo, setConsent, uncovered,
} from "../services/aiConsent";
import { dictationEngine, liveDictationOffered } from "../services/dictation";
import { getHouseholdConfig } from "../services/claude";
import { webSearchProvider } from "../services/webSearch";
import { configuredProviders, getModel, householdDefaultModel } from "../services/models";
import { availableModelsForUser } from "../services/modelAccess";


const me = new Hono();

me.use("/*", requireAuth);

// ── GET /api/me/usage ───────────────────────────────────────────
// What this member has spent today (rolling 24 h) and this calendar month,
// the tightest daily cap that applies to them (null when none), and the
// headroom left under the tightest cap of any kind (null when uncapped).

me.get("/usage", (c) => c.json(shownMemberUsage(usageFor(c.get("userId")))));

// ── The member's own data (docs/member-data.md) ─────────────────
// Export, import and erasure are the member's, about the member: no admin
// route does any of the three for someone else's conversations.

// An API token (`maur_…`) is what a connected tool holds. It reads as the
// member; it does not get to bring data in or erase it (viaApiToken).

// GET /api/me/events?v=2 — the register of interventions on this account (a
// device in by the admin's code, the household exported, the operator reading
// its logs or data, a tool server added — ?v=3): { events: [{ id, kind,
// created_at, seen_at, reason, subject }] }, newest first. POST
// /api/me/events/seen?v=3 marks the unread ones read.
// Without v=2 — an app from before the register, which words every kind but
// the export as a device and shows the unread ones in an alert — only the two
// kinds it knows are listed and marked. services/accountEvents.ts.
const registerVersion = (c: Context) => Number(c.req.query("v")) || 1;
me.get("/events", (c) => c.json({ events: listAccountEvents(db, c.get("userId"), registerVersion(c)) }));
me.post("/events/seen", (c) => {
  markAccountEventsSeen(db, c.get("userId"), registerVersion(c));
  return c.json({ ok: true });
});

// ── The devices signed in as this member ────────────────────────
// GET /api/me/sessions — { sessions: [{ id, current, browser, created_at,
// last_used_at, device: { platform, model, app, app_version } | null }] },
// most recently used first. `id` names a session to close it and opens
// nothing; `device` is what that device last said of itself (POST
// /api/users/me/device, which also ties the session to the install), when it
// did; `browser` is a session the app's link opened in a browser. DELETE /api/me/sessions/:id closes one — a phone lost or sold — and
// POST /api/me/sessions/close-others every one but the session asking:
// { closed: n }. All three from a session, not with an API token: a key does
// not get to see or end the member's sign-ins.
const sessionToken = (c: Context) => (c.req.header("Authorization") ?? "").slice(7);
me.get("/sessions", (c) => {
  if (viaApiToken(c)) return c.json({ error: "session_required" }, 403);
  const userId = c.get("userId");
  const devices = new Map(
    (db.query(`SELECT install_id, platform, model, app, app_version FROM member_devices WHERE user_id = ?`).all(userId) as
      { install_id: string; platform: string; model: string | null; app: string | null; app_version: string | null }[])
      .map((d) => [d.install_id, { platform: d.platform, model: d.model, app: d.app, app_version: d.app_version }]),
  );
  const sessions = listOwnSessions(userId, sessionToken(c)).map(({ install_id, ...s }) => ({
    ...s,
    device: (install_id && devices.get(install_id)) || null,
  }));
  return c.json({ sessions });
});
me.delete("/sessions/:id", (c) => {
  if (viaApiToken(c)) return c.json({ error: "session_required" }, 403);
  return closeOwnSession(c.get("userId"), c.req.param("id")) ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404);
});
me.post("/sessions/close-others", (c) => {
  if (viaApiToken(c)) return c.json({ error: "session_required" }, 403);
  return c.json({ closed: closeOtherSessions(c.get("userId"), sessionToken(c)) });
});

// POST /api/me/device-code — a code for another device of the member's own,
// shown as a QR on this one: { code, expires_at }. Single use, ten minutes
// (services/auth.ts); redeemed by /api/auth/enroll like any device code. Not
// for a guest, nor for a connected tool: an API token does not get to open a
// signed-in session somewhere else.
me.post("/device-code", (c) => {
  if (viaApiToken(c)) return c.json({ error: "not with an API token" }, 403);
  const user = getUserById(c.get("userId"));
  if (!user || user.role === "guest") return c.json({ error: "not for a guest" }, 403);
  const { code, expiresAt } = createDeviceLinkCode(user.id);
  return c.json({ code, expires_at: expiresAt }, 201);
});

// ── A terminal let in ───────────────────────────────────────────
// services/terminals.ts: the code a terminal shows is typed here, by a member
// who is signed in, a guest too; and the terminals they let in, to end one.
// From a session: a key does not let another in.
const terminalCodes = makeLimiter("terminal-code", 10 * 60 * 1000, 20, 300);
me.use("/terminals/*", async (c, next) => (viaApiToken(c) ? c.json({ error: "session_required" }, 403) : next()));
me.get("/terminals", (c) => (viaApiToken(c) ? c.json({ error: "session_required" }, 403) : c.json({ terminals: terminalsOf(c.get("userId")) })));
me.post("/terminals/:what{look|let-in}", async (c) => {
  const who = c.get("userId"), { code } = (await c.req.json().catch(() => null)) ?? {}, retry = terminalCodes.retryAfter(who);
  if (retry !== null) { c.header("Retry-After", String(retry)); return c.json({ error: "Too many attempts. Try again later." }, 429); }
  const asked = askedBy(code);
  if (!asked) { terminalCodes.recordFailure(who); return c.json({ error: "Not found" }, 404); }
  return c.req.param("what") === "look" ? c.json({ name: asked.name, asked_seconds: asked.seconds, ...origin(asked.from, clientAddress(c)) }) : c.json({ ok: letIn(who, code) });
});
me.delete("/terminals/:id", (c) => (endTerminal(c.get("userId"), c.req.param("id")) ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404)));

// ── A friend from another household, as a guest ─────────────────
// specs/cross-household-share.md, section A. A member invites someone to be
// their guest here: the guest reaches the inviter alone, and the inviter alone
// can share with them. Who may: a member who is not a guest, a child only once
// the admin allowed it (users.may_invite_guests) — and not a connected tool.

const joinLink = (c: Context, code: string) => `${requestOrigin(c.req)}/join?code=${encodeURIComponent(code)}`;

// POST /api/me/guest-invite — { code, link, expires_at, created_at }, 201.
// Single use, seven days; redeemed by /api/auth/enroll like any invitation.
me.post("/guest-invite", (c) => {
  if (viaApiToken(c)) return c.json({ error: "not with an API token" }, 403);
  if (!mayInviteGuests(c.get("userId"))) return c.json({ error: "not_allowed" }, 403);
  const invite = createGuestInvite(c.get("userId"));
  return c.json({ ...invite, link: joinLink(c, invite.code) }, 201);
});

// GET /api/me/guest-invites — { allowed, invites: [{ code, link, expires_at,
// created_at }], guests: [{ id, username, display_name, avatar_color,
// avatar_url, joined_at }] }: the member's invitations still waiting, and the
// guests who came in by one. `allowed` says whether the app offers the button.
me.get("/guest-invites", (c) => {
  const uid = c.get("userId");
  return c.json({
    allowed: mayInviteGuests(uid),
    invites: listGuestInvites(uid).map((i) => ({ ...i, link: joinLink(c, i.code) })),
    guests: guestsInvitedBy(uid),
  });
});

// GET /api/me/guest-invites/:code — { state: pending | used | expired }, polled
// by the sheet showing the code. 404 for a code that is not the member's.
me.get("/guest-invites/:code", (c) => {
  const state = guestInviteState(c.get("userId"), c.req.param("code"));
  if (!state) return c.json({ error: "Invitation not found" }, 404);
  return c.json({ state });
});

// DELETE /api/me/guest-invites/:code — withdraw one nobody has used yet.
me.delete("/guest-invites/:code", (c) => {
  if (!revokeGuestInvite(c.get("userId"), c.req.param("code"))) return c.json({ error: "Invitation not found" }, 404);
  return c.json({ ok: true });
});

// GET /api/me/device-code/:code — { state: pending | used | expired }, polled
// by the sheet showing the code so it can close once the new device is in.
me.get("/device-code/:code", (c) => c.json({ state: deviceLinkCodeState(c.get("userId"), c.req.param("code")) }));

// GET /api/me/export — the member archive (`maurice-member-archive` v1), a
// gzipped tar streamed as it is produced.
me.get("/export", (c) => {
  try {
    return memberExportResponse(c.get("userId"));
  } catch (e: any) {
    console.error(`[member-archive] export refused: ${e?.message ?? e}`);
    return c.json({ error: e instanceof ArchiveError ? e.message : "Export failed" }, 500);
  }
});

// POST /api/me/import — multipart, field `file`: a member archive. Poured
// into the caller's account; adds, never overwrites. Answers { report }.
me.post("/import", async (c) => {
  if (viaApiToken(c)) return c.json({ error: "session_required" }, 403);
  let body: Record<string, any>;
  try {
    body = await c.req.parseBody();
  } catch {
    return c.json({ error: "bad_form" }, 400);
  }
  const file = body["file"];
  if (!(file instanceof File)) return c.json({ error: "no_file" }, 400);
  const path = join(uploadsDir(), `member-archive-${crypto.randomUUID()}.tar.gz`);
  await Bun.write(path, file);
  try {
    const { manifest, report } = await importMember(path, c.get("userId"));
    return c.json({ from: manifest.member.display_name, created_at: manifest.created_at, report });
  } catch (e: any) {
    if (e instanceof ArchiveError) return c.json({ error: e.message }, /already imported/.test(e.message) ? 409 : 400);
    console.error(`[member-archive] import failed: ${e?.message ?? e}`);
    return c.json({ error: "Import failed" }, 500);
  } finally {
    rmSync(path, { force: true });
  }
});

// POST /api/me/erase { scope: "data" | "account", confirm, password?, pin? }
// `confirm` is the member's username, typed; the password (or the PIN, for a
// member who signs in with one) is asked again. `data` empties the account
// and keeps it; `account` removes it — every session with it, this one
// included. Answers what was done and what this server could not reach.
const failures = new Map<string, { count: number; reset: number }>();

me.post("/erase", async (c) => {
  if (viaApiToken(c)) return c.json({ error: "session_required" }, 403);
  const id = c.get("userId");
  const body = await c.req.json().catch(() => ({}));
  const scope: EraseScope | null = body?.scope === "data" || body?.scope === "account" ? body.scope : null;
  if (!scope) return c.json({ error: "bad_scope" }, 400);

  const user = getUser(id);
  const creds = getUserById(id);
  if (!user || !creds) return c.json({ error: "User not found" }, 404);

  const now = Date.now();
  const f = failures.get(id);
  if (f && now < f.reset && f.count >= 5) return c.json({ error: "too_many_attempts" }, 429);
  const refuse = (error: string) => {
    const b = f && now < f.reset ? f : { count: 0, reset: now + 15 * 60 * 1000 };
    b.count++;
    failures.set(id, b);
    return c.json({ error }, 403);
  };

  if (String(body?.confirm ?? "").trim() !== user.username) return refuse("confirm_mismatch");
  if (creds.password_hash) {
    if (!body?.password || !(await verifyPassword(String(body.password), creds.password_hash))) return refuse("bad_password");
  } else if (creds.pin_hash) {
    if (!body?.pin || !(await verifyPin(String(body.pin), creds.pin_hash))) return refuse("bad_pin");
  }
  failures.delete(id);

  try {
    return c.json(await eraseMember(id, scope));
  } catch (e: any) {
    if (e instanceof EraseError) return c.json({ error: e.code }, e.code === "last_admin" ? 409 : 404);
    console.error(`[erase] failed: ${e?.message ?? e}`);
    return c.json({ error: "Erase failed" }, 500);
  }
});

// ── The garden as a git address (routes/git.ts) ─────────────────
// GET /api/me/git — { url, username, token }: where to clone the member's
// garden from and the password to give. The token is scope `git`, opens the
// clone and nothing else, and is kept recoverable so every device shows the
// same one. POST /api/me/git/rotate replaces it (the old one stops working).

const GIT_TOKEN_LABEL = "git-clone";

async function gitAccess(c: Context, rotate: boolean) {
  // A key is shown to the member on a device they signed in on, not handed
  // to whatever holds one of their other keys.
  if (viaApiToken(c)) return c.json({ error: "session_required" }, 403);
  const userId = c.get("userId");
  const user = getUser(userId);
  if (!user) return c.json({ error: "no_user" }, 404);
  if (!isGardenDir(join(gardensRoot(), user.username))) return c.json({ error: "no_garden" }, 404);
  let token = rotate ? null : getRawApiToken(userId, GIT_TOKEN_LABEL);
  if (!token) {
    for (const t of listApiTokens(userId)) if (t.label === GIT_TOKEN_LABEL) revokeApiToken(t.id, userId);
    token = (await createApiToken(userId, GIT_TOKEN_LABEL, "git", true)).rawToken;
  }
  return c.json({
    url: `${requestOrigin(c.req)}/git/${user.username}.git`,
    username: user.username,
    token,
    export_conversations: exportsConversations(userId),
  });
}

me.get("/git", (c) => gitAccess(c, false));
me.post("/git/rotate", (c) => gitAccess(c, true));

// PUT /api/me/git/export { conversations: boolean } — whether the night's
// export writes the member's conversations into their garden.
me.put("/git/export", async (c) => {
  if (viaApiToken(c)) return c.json({ error: "session_required" }, 403);
  const body = await c.req.json().catch(() => ({}));
  if (typeof body?.conversations !== "boolean") return c.json({ error: "conversations_boolean" }, 400);
  setExportsConversations(c.get("userId"), body.conversations);
  return c.json({ export_conversations: exportsConversations(c.get("userId")) });
});

// ── GET /api/me/budget ──────────────────────────────────────────
// The household's budget, as the app's ring shows it: whether one applies,
// the fraction of it left (0…1), what kind it is (a prepaid balance or a
// monthly budget), when a monthly one starts afresh, and the period the app's
// 20/10/5 % alerts are counted in. The same for every member, never an amount
// in euros — except to the admin, who pays, and is given `left_eur`.
// {limited:false, left:null, …} when nothing limits the household.

me.get("/budget", (c) => c.json(householdBudget(getUser(c.get("userId"))?.role === "admin")));

// ── GET /api/me/store ───────────────────────────────────────────
// Where the admin of a hosted household buys the subscription and top-ups in
// the Apple apps: the account StoreKit credits (`appAccountToken`) and the
// hosting service the apps ask for the rest (services/store.ts). 404 for a
// household with no store, and for anyone but the admin — a member never sees
// a price or a purchase.

me.get("/store", (c) => {
  const store = storeConfig();
  if (!store || getUser(c.get("userId"))?.role !== "admin") return c.json({ error: "no_store" }, 404);
  return c.json(store);
});

// ── /api/me/ai-consent ──────────────────────────────────────────
// The providers outside the house that this member's data can reach — the
// models they may chat with, the household's models for background work, the
// one that transcribes dictation, the one the search index embeds with — and
// the member's answer about them (services/aiConsent.ts). `needs_answer` is
// what the apps show the consent screen on: no answer yet, or a yes that does
// not cover a provider in use. A no stands until the member changes it.

/** What a provider receives. The apps say it under the provider's name, so a
 *  member who chose one provider understands why another is listed. */
export type ProviderUse = "models" | "dictation" | "notes_search" | "images" | "web_search";

export function providerUses(userId: string): Map<string, ProviderUse[]> {
  const uses = new Map<string, Set<ProviderUse>>();
  const add = (p: string | null | undefined, use: ProviderUse) => {
    if (!p || isLocalProvider(p)) return;
    if (!uses.has(p)) uses.set(p, new Set());
    uses.get(p)!.add(use);
  };
  for (const m of availableModelsForUser(userId)) if (m.tier !== "local") add(m.provider, "models");
  // The default and background models count only on a provider that has a
  // key: a fresh household's default names Anthropic without being able to
  // reach it, and naming it would be asking about nothing.
  const keyed = configuredProviders();
  const viaModel = (id: string | null | undefined) => {
    const p = id ? getModel(id)?.provider : undefined;
    if (p && keyed.has(p)) add(p, "models");
  };
  viaModel(householdDefaultModel());
  for (const row of ancillaryTable()) viaModel(row.effective);
  const dictationProvider = dictationEngine();
  if (dictationProvider === "scaleway" || dictationProvider === "mistral") add(dictationProvider, "dictation");
  // The preview while the member speaks goes to Mistral, whoever makes the final text.
  if (liveDictationOffered()) add("mistral", "dictation");
  add(embeddingProvider(), "notes_search");
  if (getHouseholdConfig().falApiKey) add("fal", "images");
  add(webSearchProvider(), "web_search");
  return new Map([...uses].sort(([x], [y]) => x.localeCompare(y)).map(([p, set]) => [p, [...set]]));
}

export function providersInUse(userId: string): string[] {
  return [...providerUses(userId).keys()];
}

function consentView(userId: string) {
  const uses = providerUses(userId);
  const inUse = [...uses.keys()];
  const record = getConsent(userId);
  const missing = uncovered(userId, inUse);
  return {
    record,
    providers: inUse.map((p) => ({ ...consentInfo(p, userLocale(userId)), uses: uses.get(p) ?? [] })),
    needs_answer: !record || (record.status === "accepted" && missing.length > 0),
    // Before anything else: the owner picks the provider Maurice thinks with
    // (POST /api/admin/provider); everyone else waits for that, then answers
    // about the one in place.
    provider_to_choose: providerToChoose(),
    offered: providerToChoose() ? [...HOSTED_PROVIDERS] : [],
    // Those that ask the owner for a key of their own (routes/admin.ts).
    offered_own_key: providerToChoose() ? [...OWN_KEY_PROVIDERS] : [],
    uncovered: record?.status === "accepted" ? missing : [],
  };
}

me.get("/ai-consent", (c) => c.json(consentView(c.get("userId"))));

// PUT { status: "accepted" | "declined", providers?: string[] } — `providers`
// is the list the member was shown; only providers this household uses are
// kept. Withdrawing is a PUT with "declined".
me.put("/ai-consent", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { status?: string; providers?: unknown };
  if (body.status !== "accepted" && body.status !== "declined") {
    return c.json({ error: "status must be 'accepted' or 'declined'" }, 400);
  }
  const userId = c.get("userId");
  const inUse = new Set(providersInUse(userId));
  const shown = Array.isArray(body.providers)
    ? body.providers.filter((p): p is string => typeof p === "string")
    : [...inUse];
  setConsent(userId, body.status, shown.filter((p) => inUse.has(p)));
  return c.json(consentView(userId));
});

export default me;
