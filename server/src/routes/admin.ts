import { publicPagesAvailableOn } from "../../data-api/services/publicPages";
import { Hono } from "hono";
import { requireAuth, requireAdmin } from "../middleware/auth";
import { isLoopbackRequest } from "../middleware/loopback";
import { createPairingToken } from "../services/auth";
import { SYSTEM_SPENDER, shownMemberUsage, usageFor } from "../services/budget";
import { inForce, setTerminalBudget, spentByTerminals, terminalBudget } from "../services/terminalModel";
import { countedEur, shownEur } from "../services/pricing";
import { docsStatus } from "../services/mauriceDocsRefresh";
import { openConversation, openingGuard } from "../services/openedConversations";
import { mapMember, mappingNightlyStatus, runDomainMapping } from "../services/domainMapping";
import { corpusNightlyStatus, reconcileCorpus } from "../services/corpusNightly";
import { listProposals, proposalCard, type ProposalState } from "../services/domainProposals";
import { canUseMaurice } from "../services/maurices";
import { getUser, getUserByUsername, listUsers } from "../services/users";
import { availableModels, configuredProviders, getModel, householdDefaultModel } from "../services/models";
import { grantMatrix, offeredModelIds, setAccess, setOfferedModels } from "../services/modelAccess";
import { RECOMMENDED_DEFAULT } from "../services/recommendedModel";
import { HOSTED_PROVIDERS, chosenProvider, dropOwnKeyLeftBehind, hostedProviderChange, isHostedProvider, pendingProvider, requestProviderChange, useOwnKey } from "../services/providerChange";
import { OWN_KEY_PROVIDERS, isOwnKeyProvider } from "../services/host";
import { mailReadingStatus, startMailReading } from "../services/mailReading";
import { forgetMailbox } from "../services/mailForget";
import { memberLocale } from "../services/domainBriefs";
import { eraseMailDocuments, indexMailFiles, mailDocumentsStatus, previewPeople, startMailDocuments } from "../services/mailDocuments";
import { runGardenExportNow } from "../services/gardenExport";
import db from "../db";

const admin = new Hono();

admin.use("/*", requireAuth);
admin.use("/*", requireAdmin);

// The operator's hand — running a night's pass now for a member, reading
// what it would write, forgetting a mailbox, opening a conversation in
// Maurice's voice — acts on, or answers with, what belongs to one member. An
// administrator's session in the app is not enough for that: these answer
// the machine only (middleware/loopback.ts), like the console, which is where
// scripts/open-conversation.sh and the seeding scripts call them from. What
// the app's own admin screens use (usage, status, settings, models, pairing)
// stays reachable with the administrator's session.
export const OPERATOR_ROUTES = /^\/(mail|domains)(\/|$)|^\/(conversations\/open|corpus\/reconcile|garden-export\/run)$/;
admin.use("/*", async (c, next) => {
  const sub = c.req.path.replace(/^.*?\/api\/admin/, "");
  if (OPERATOR_ROUTES.test(sub) && !isLoopbackRequest(c)) {
    return c.json({ error: "This is done from the machine the server runs on", code: "machine_only" }, 403);
  }
  await next();
});

// ── GET /api/admin/usage ────────────────────────────────────────
// Every member's spend, and the tightest daily cap that applies to each. Last,
// the "system" spender: what Maurice spent on nobody's turn (the night's
// briefs), under the night's own cap.

admin.get("/usage", (c) => {
  const rows = db
    .query<{ id: string; username: string; display_name: string }, []>(
      `SELECT id, username, display_name FROM users ORDER BY created_at`,
    )
    .all();
  rows.push({ id: SYSTEM_SPENDER, username: SYSTEM_SPENDER, display_name: "Maurice, at night" });
  return c.json(
    rows.map((u) => {
      const usage = shownMemberUsage(usageFor(u.id));
      return {
        id: u.id,
        username: u.username,
        display_name: u.display_name,
        today_usd: usage.today_usd,
        month_usd: usage.month_usd,
        cap_daily_usd: usage.cap_daily_usd,
      };
    }),
  );
});

// ── GET /api/admin/status ───────────────────────────────────────

admin.get("/status", (c) => {
  const household = db
    .query(`SELECT * FROM households WHERE id = 'default'`)
    .get() as any;

  const userCount = (
    db.query(`SELECT COUNT(*) as n FROM users`).get() as any
  ).n;
  const convoCount = (
    db.query(`SELECT COUNT(*) as n FROM conversations`).get() as any
  ).n;
  const messageCount = (
    db.query(`SELECT COUNT(*) as n FROM messages`).get() as any
  ).n;

  return c.json({
    household_name: household.name,
    has_api_key: !!household.api_key,
    has_fal_api_key: !!household.fal_api_key,
    default_model: household.default_model,
    max_tokens: household.max_tokens,
    users: userCount,
    conversations: convoCount,
    messages: messageCount,
    // Maurice's documentation (the maurice_docs tool): which set it reads and how fresh it is.
    docs: docsStatus(),
    // Public pages (/@<member>/): whether this household can serve any. Every
    // member publishes there, a child once allowed on their page.
    public_pages: { host: publicPagesAvailableOn(), enabled: !!publicPagesAvailableOn() },
  });
});

// ── PATCH /api/admin/settings ───────────────────────────────────
// What an admin may set from afar: the household's name and face, and its
// default model among those it can already call. Keys and the reply length
// stay with whoever runs the machine (the console, loopback only): on a hosted
// household the admin is not the operator, and the keys are the operator's.

admin.patch("/settings", async (c) => {
  const body = await c.req.json();
  const sets: string[] = [];
  const params: any[] = [];

  for (const key of ["api_key", "fal_api_key", "max_tokens"]) {
    if (body[key] !== undefined) return c.json({ error: `${key} is set in the admin console` }, 403);
  }
  if (body.default_model !== undefined) {
    const model = typeof body.default_model === "string" ? getModel(body.default_model) : null;
    if (!model || !configuredProviders().has(model.provider)) return c.json({ error: "unknown model" }, 400);
    sets.push("default_model = ?");
    params.push(model.id);
  }
  if (body.name !== undefined) {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 80) return c.json({ error: "invalid name" }, 400);
    sets.push("name = ?");
    params.push(name);
  }
  // The foyer's face in the apps' switcher (/api/health): an SF Symbol name and
  // a #rrggbb colour. Anything else is refused rather than stored, since the
  // apps would silently fall back to a derived face; "" or null clears it.
  for (const [key, shape] of [["icon", /^[a-z0-9]+(\.[a-z0-9]+)*$/], ["color", /^#[0-9a-fA-F]{6}$/]] as const) {
    const v = body[key];
    if (v === undefined) continue;
    if (v !== null && v !== "" && (typeof v !== "string" || v.length > 60 || !shape.test(v))) {
      return c.json({ error: `invalid ${key}` }, 400);
    }
    sets.push(`${key} = ?`);
    params.push(v || null);
  }

  if (sets.length > 0) {
    db.run(
      `UPDATE households SET ${sets.join(", ")} WHERE id = 'default'`,
      params
    );
    dropOwnKeyLeftBehind();
  }

  const updated = db
    .query(`SELECT * FROM households WHERE id = 'default'`)
    .get() as any;

  return c.json({
    name: updated.name,
    icon: updated.icon,
    color: updated.color,
    default_model: updated.default_model,
  });
});

// ── GET /api/admin/models ───────────────────────────────────────
// What the admin decides about models, from the app: every model the
// household can call (its provider has a key), which one is the default, and
// which are offered to the members beside it. A household that offers none
// has one model, and nobody is shown a choice.
//
// Since 26 November 2026 the app also grants a model to some members only
// (`granted_to`, the members it is theirs alone): until then that was the
// console's grid, which only the machine itself can open, so neither a hosted
// household's admin nor the owner away from the Mac mini could give one member
// a model without giving it to everyone.

function modelsForAdmin() {
  const def = householdDefaultModel();
  const offered = new Set(offeredModelIds());
  const grants = grantMatrix();
  const grantedTo = (id: string) => Object.keys(grants).filter((u) => grants[u]!.includes(id));
  return {
    members: listUsers().map((u) => ({ id: u.id, display_name: u.display_name })),
    default_model: def,
    // The one Maurice recommends: a household on it follows the next one.
    recommended_model: getModel(RECOMMENDED_DEFAULT) && configuredProviders().has(getModel(RECOMMENDED_DEFAULT)!.provider) ? RECOMMENDED_DEFAULT : null,
    models: availableModels().map((m) => ({ ...m, is_default: m.id === def, offered: m.id !== def && offered.has(m.id), granted_to: grantedTo(m.id) })),
  };
}

admin.get("/models", (c) => c.json(modelsForAdmin()));

// ── GET /api/admin/provider ─────────────────────────────────────
// The provider this household thinks with, and the ones its host offers
// instead. `can_change` is false on a household that runs on its own machine:
// it has no host to ask and sets its keys in its console. The list is
// alphabetical and says nothing for or against any of them.

function providerForAdmin() {
  return {
    // Null until the owner has chosen one (services/providerChange.ts).
    current: chosenProvider(),
    pending: pendingProvider(),
    can_change: hostedProviderChange() !== null,
    providers: [...HOSTED_PROVIDERS],
    // Apart from the list above, which every app shows as a plain choice:
    // these need a key from the admin, and an app that has the field for it.
    own_key_providers: [...OWN_KEY_PROVIDERS],
  };
}

admin.get("/provider", (c) => c.json(providerForAdmin()));

// ── POST /api/admin/provider ────────────────────────────────────
// { provider } asks the host for another provider. 202 while the host is at
// it: the app reads GET /api/admin/provider until `pending` is null.
// { provider, key } for one of `own_key_providers`: the key is tried, then
// kept; 200 at once, and the same call replaces a key. The key is never
// answered back nor logged. Never a 401 for a key the provider refuses: the
// app would read it as its own session's end.

admin.post("/provider", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (isOwnKeyProvider(body?.provider)) {
    const own = await useOwnKey(body.provider, body.key);
    if (own.status === "done") return c.json(providerForAdmin());
    const error = {
      not_hosted: "This household sets its keys itself, in its console",
      busy: "Another change is under way",
      key_missing: "A key is needed",
      key_refused: "The provider does not accept this key",
      key_unchecked: "The provider did not answer; the key was not saved",
    }[own.code];
    return c.json({ error, code: own.code }, own.http as 409);
  }
  if (!isHostedProvider(body?.provider)) return c.json({ error: "unknown provider" }, 400);
  const r = await requestProviderChange(body.provider);
  if (r.status === "refused") {
    const error = {
      not_hosted: "This household sets its keys itself, in its console",
      busy: "Another change is under way",
      too_many: "Too many changes today",
      unavailable: "This provider is not available right now",
      host_error: "The host did not answer",
    }[r.code];
    return c.json({ error, code: r.code }, r.http as 409);
  }
  return c.json(providerForAdmin(), r.status === "pending" ? 202 : 200);
});

// ── GET, PUT /api/admin/terminal-budget ─────────────────────────
// What members may spend of the household's budget from Maurice CLI, per
// calendar month (services/terminalModel.ts): { monthly_eur }, null for
// nothing, in euros at Maurice's price. `available` is false on a free trial,
// which cannot open it. A ceiling inside the household's budget, never more.

const terminalBudgetForAdmin = () => ({
  available: inForce(),
  monthly_eur: shownEur(terminalBudget()),
  spent_eur: Math.round(shownEur(spentByTerminals()) * 100) / 100,
});
admin.get("/terminal-budget", (c) => c.json(terminalBudgetForAdmin()));
admin.put("/terminal-budget", async (c) => {
  const eur = (await c.req.json().catch(() => null))?.monthly_eur;
  if (eur !== null && !(typeof eur === "number" && eur > 0 && eur <= 10_000)) return c.json({ error: "monthly_eur must be an amount, or null" }, 400);
  if (eur !== null && !inForce()) return c.json({ error: "Not during the free trial", code: "trial" }, 409);
  setTerminalBudget(countedEur(eur));
  return c.json(terminalBudgetForAdmin());
});

// ── PUT /api/admin/models/offered ───────────────────────────────
// { model_ids: [...] } replaces the household's offer. Only models the
// household can call; the default needs no place in the list.

admin.put("/models/offered", async (c) => {
  const body = await c.req.json().catch(() => null);
  const ids = body?.model_ids;
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) return c.json({ error: "model_ids must be a list of model ids" }, 400);
  const callable = new Set(availableModels().map((m) => m.id));
  const unknown = ids.filter((id: string) => !callable.has(id));
  if (unknown.length) return c.json({ error: "unknown model", model_ids: unknown }, 400);
  // An offer for a model whose key is out today is kept: it is not the app's to drop.
  setOfferedModels([...ids, ...offeredModelIds().filter((id) => !callable.has(id))]);
  return c.json(modelsForAdmin());
});

// ── PUT /api/admin/models/:id/members ───────────────────────────
// { member_ids: [...] } — the members this model is granted to alone. Their
// other grants are untouched; a member left out loses this one.

admin.put("/models/:id/members", async (c) => {
  const id = c.req.param("id");
  if (!availableModels().some((m) => m.id === id)) return c.json({ error: "unknown model" }, 400);
  const body = await c.req.json().catch(() => null);
  const ids = body?.member_ids;
  if (!Array.isArray(ids) || ids.some((x) => typeof x !== "string")) return c.json({ error: "member_ids must be a list of member ids" }, 400);
  const wanted = new Set<string>(ids);
  const members = listUsers().map((u) => u.id);
  const unknown = [...wanted].filter((m) => !members.includes(m));
  if (unknown.length) return c.json({ error: "unknown member", member_ids: unknown }, 400);
  for (const m of members) setAccess(m, id, wanted.has(m));
  return c.json(modelsForAdmin());
});

// ── POST /api/admin/pairing-token ───────────────────────────────
// Generate a QR-code-friendly pairing token for a new device

// POST /api/admin/garden-export/run — the night's garden export, now, for
// every member (services/gardenExport.ts). Answers when it is done.
admin.post("/garden-export/run", async (c) => {
  return c.json({ ok: await runGardenExportNow() });
});

admin.post("/pairing-token", (c) => {
  const { deviceId, pairingToken } = createPairingToken();
  return c.json({ device_id: deviceId, pairing_token: pairingToken }, 201);
});

// The whole-household archive is not here (27 October 2026): an admin session
// in the app no longer suffices to carry every member's notes and
// conversations away. It is made on the machine — the console's /admin/export,
// or scripts/export-household.ts, which a hosted household's tower runs after
// the admin has given their password again (services/householdExportLinks.ts).

// ── The mail reading, by hand (lot 4, services/mailReading.ts) ─────────
// POST /api/admin/mail/reading/run { member_id | username, limit?, wait? }
// runs the passes for a member who said yes — in the background unless
// `wait` — and GET /api/admin/mail/reading/:member_id says whether a run is
// going and what the last one got through. The operator's hand on what the
// night does on its own; nothing here the member sees.

function memberOf(body: any) {
  return body?.member_id
    ? getUser(String(body.member_id))
    : body?.username
      ? (() => { const u = getUserByUsername(String(body.username)); return u ? getUser(u.id) : null; })()
      : null;
}

admin.post("/mail/reading/run", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const member = memberOf(body);
  if (!member) return c.json({ error: "Unknown member" }, 404);
  const limit = Number.isFinite(Number(body.limit)) && Number(body.limit) > 0 ? Math.floor(Number(body.limit)) : undefined;
  const p = startMailReading(member.id, { limit });
  if (body.wait) return c.json(await p);
  p.catch(() => {});
  return c.json({ started: true, member_id: member.id, limit: limit ?? null, ...mailReadingStatus(member.id) }, 202);
});

admin.get("/mail/reading/:member_id", (c) => c.json(mailReadingStatus(c.req.param("member_id"))));

// The documents (lot 5, services/mailDocuments.ts), by hand: POST
// /api/admin/mail/documents/run { member_id | username, wait? } writes the
// fiches and digests the member's readings allow; GET …/:member_id the last.
admin.post("/mail/documents/run", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const member = memberOf(body);
  if (!member) return c.json({ error: "Unknown member" }, 404);
  const p = startMailDocuments(member.id);
  if (body.wait) return c.json(await p);
  p.catch(() => {});
  return c.json({ started: true, member_id: member.id, ...mailDocumentsStatus(member.id) }, 202);
});

admin.get("/mail/documents/:member_id", (c) => c.json(mailDocumentsStatus(c.req.param("member_id"))));

// POST /api/admin/mail/forget { member_id | username, address, history? }
// forgets one mailbox of a member — the store, the garden, the history when
// asked (services/mailForget.ts). The account, if any, is left to them.
admin.post("/mail/forget", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const member = memberOf(body);
  if (!member) return c.json({ error: "Unknown member" }, 404);
  if (typeof body.address !== "string" || !body.address.includes("@")) return c.json({ error: "address required" }, 400);
  try {
    return c.json(await forgetMailbox(member.id, body.address, { history: body.history === true, locale: memberLocale(member.id) }));
  } catch (err) {
    return c.json({ error: (err as Error).message }, 422);
  }
});

// POST /api/admin/mail/documents/index { member_id | username } pushes every
// file the mail pass wrote to the corpus — for a run made before the push.
admin.post("/mail/documents/index", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const member = memberOf(body);
  if (!member) return c.json({ error: "Unknown member" }, 404);
  return c.json({ member_id: member.id, pushed: indexMailFiles(member.id) });
});

// GET /api/admin/mail/documents/:member_id/people — who a run would write
// about, and with which addresses, without writing or calling a model.
admin.get("/mail/documents/:member_id/people", async (c) => c.json(await previewPeople(c.req.param("member_id"))));

// POST /api/admin/mail/documents/reset { member_id | username } erases what
// the documents pass wrote in the member's garden and forgets it in their
// store, so the next run writes everything again (specs/contacts.md, lot 3).
admin.post("/mail/documents/reset", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const member = memberOf(body);
  if (!member) return c.json({ error: "Unknown member" }, 404);
  return c.json({ member_id: member.id, ...(await eraseMailDocuments(member.id)) });
});

// ── POST /api/admin/conversations/open ──────────────────────────
// Open a conversation for a member, in Maurice's voice — the operator's
// hand, and since 10 October 2026 the only one: the nights no longer open a
// conversation for the domains or the mail (services/openedConversations.ts). Body:
// { member_id | username, text, title?, maurice_id?, force?, dry_run? }.
// `dry_run` only answers the guard. Refused by the guard → 409 with the
// reason (child, guest, too_soon) and, when it is a matter of time, `next_at`.

admin.post("/conversations/open", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const member = body.member_id
    ? getUser(String(body.member_id))
    : body.username
      ? (() => { const u = getUserByUsername(String(body.username)); return u ? getUser(u.id) : null; })()
      : null;
  if (!member) return c.json({ error: "Unknown member" }, 404);
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (body.dry_run) return c.json({ member_id: member.id, guard: openingGuard(member.id) });
  if (!text) return c.json({ error: "text required" }, 400);
  const mauriceId = body.maurice_id ? String(body.maurice_id) : null;
  if (mauriceId && !canUseMaurice(mauriceId, member.id)) return c.json({ error: "Unknown domain for this member" }, 404);
  const result = await openConversation({
    memberId: member.id,
    text,
    title: typeof body.title === "string" ? body.title : null,
    mauriceId,
    force: body.force === true,
  });
  if (!result.ok) {
    if (result.reason === "empty") return c.json({ error: "text required" }, 400);
    if (result.reason === "unknown") return c.json({ error: "Unknown member" }, 404);
    return c.json({ error: "Refused by the guard", reason: result.reason, last_opened_at: result.last_opened_at ?? null, next_at: result.next_at ?? null }, 409);
  }
  return c.json({ conversation: result.conversation, message: result.message }, 201);
});

// ── The domain mapping (P2-B) ───────────────────────────────────
// POST /api/admin/domains/map — map one member now: { member_id | username,
// dry_run? }. `dry_run` groups and names (the model calls are made and
// charged) but writes no proposal and files nothing. Without a member, the
// whole night runs (every member), not awaited. GET /api/admin/domains/proposals
// lists a member's proposals (`?username=…&state=proposed`).

// POST /api/admin/corpus/reconcile — reconcile every conversation into the
// corpus now and answer when it is done (the console's button does the same
// without waiting). What a seeded or freshly imported household needs before
// a mapping can read it — the night does it on its own at 03:00.
admin.post("/corpus/reconcile", async (c) => {
  const outcome = await reconcileCorpus();
  return c.json({ outcome, ...corpusNightlyStatus() }, outcome === "failed" ? 500 : 200);
});

admin.post("/domains/map", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const member = body.member_id
    ? getUser(String(body.member_id))
    : body.username
      ? (() => { const u = getUserByUsername(String(body.username)); return u ? getUser(u.id) : null; })()
      : null;
  if (!member) {
    if (body.member_id || body.username) return c.json({ error: "Unknown member" }, 404);
    const already = mappingNightlyStatus().running;
    runDomainMapping().catch(() => {});
    return c.json({ started: !already, running: true }, 202);
  }
  const r = await mapMember(member.id, { dryRun: body.dry_run === true });
  return c.json(r, r.outcome === "failed" ? 500 : 200);
});

admin.get("/domains/proposals", (c) => {
  const username = c.req.query("username");
  const memberId = c.req.query("member_id");
  const member = memberId ? getUser(memberId) : username ? (() => { const u = getUserByUsername(username); return u ? getUser(u.id) : null; })() : null;
  if (!member) return c.json({ error: "Unknown member" }, 404);
  const state = c.req.query("state") as ProposalState | undefined;
  const rows = listProposals(member.id, state ? [state] : undefined);
  return c.json({ member_id: member.id, proposals: rows.map((p) => ({ ...proposalCard(p, { ids: c.req.query("ids") === "1" }), conversation_id: p.conversation_id, created_at: p.created_at })) });
});

export default admin;
