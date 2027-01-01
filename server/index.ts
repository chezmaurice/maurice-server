import { LiveDictation, liveDictationStatus } from "./src/services/liveDictation";
import { isEngineInternal, isGardenPicture, isPlainHost, isEngineAsset, isSharedReaderAsset } from "./src/services/enginePaths";
import { readFileSync, existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { resolve, join, extname } from "node:path";
import { gardensRoot } from "./src/services/gardensRoot";
import { gardenMembers } from "./src/services/gardenManifest";

// ── Load .env before any other imports that read env ─────────────────────
// Two locations, first-wins (and an already-set env var always wins):
//   1. ~/.maurice/.env  — the user config file (next to config.toml); this is
//      where an installed (.pkg) server reads its config, e.g. TLS settings.
//   2. ../.env          — repo-root, for a from-source / dev run.
function loadEnvFile(envPath: string): void {
  if (!existsSync(envPath)) return;
  const content = readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (!key || key.startsWith("#")) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}
loadEnvFile(resolve(process.env.HOME || "", ".maurice", ".env"));
loadEnvFile(resolve(process.cwd(), "../.env"));

import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";

import { getPort } from "./data-api/lib/config";

// ── Maurice core imports ─────────────────────────────────────────────────
import auth from "./src/routes/auth";
import users from "./src/routes/users";
import files from "./src/routes/files";
import { sweepLibrary } from "./src/services/files";
import { followTitles, sweepAttachments } from "./src/services/attachments";
import { readWaiting } from "./src/services/documents/reading";
import { lookAtAll, startLibraryWatch } from "./src/services/libraryWatch";
import conversations from "./src/routes/conversations";
import conversationDocuments from "./src/routes/conversationDocuments";
import conversationNotes from "./src/routes/conversationNotes";
import reports from "./src/routes/reports";
import admin from "./src/routes/admin";
import me from "./src/routes/me";
import dictation from "./src/routes/dictation";
import webAdmin from "./src/routes/web-admin";
import webLogin from "./src/routes/web-login";
import composer from "./src/routes/composer";
import links from "./src/routes/links";
import { linkImagesDir } from "./src/services/linkCards";
import gardens from "./src/routes/gardens";
import gardenTools from "./src/routes/gardenTools";
import { localiseRemoteImages } from "./src/services/gardenImages";
import { scheduleDocsRefresh } from "./src/services/mauriceDocsRefresh";
import { loadProviderPlugins } from "./src/services/providerPluginLoader";
import { scheduleCorpusNightly } from "./src/services/corpusNightly";
import { migrateAllMailNotes } from "./src/services/mailNotes";
import { retryPendingErasures } from "./src/services/memberErase";
import { scheduleMailNightly } from "./src/services/mailScan";
import { scheduleDomainBriefsNightly } from "./src/services/domainBriefs";
import { scheduleDomainMappingNightly } from "./src/services/domainMapping";
import domains from "./src/routes/domains";
import lifeFacts from "./src/routes/lifeFacts";
import suggestions from "./src/routes/suggestions";
import mailAccounts from "./src/routes/mailAccounts";
import mailAccountsLocal from "./src/routes/mailAccountsLocal";
import toolAccessLocal from "./src/routes/toolAccessLocal";
import contactAccounts from "./src/routes/contactAccounts";
import toolServers from "./src/routes/toolServers";
import people from "./src/routes/people";
import importRoutes from "./src/routes/import";
import { gardenLook, isNoteSharedWith, gardenFor } from "./src/services/gardens";
import maurices from "./src/routes/maurices";
import projects from "./src/routes/projects";
import workshop from "./src/routes/workshop";
import themes from "./src/routes/themes";
import models from "./src/routes/models";
import toolFamilies from "./src/routes/toolFamilies";
import { adminExists, getUser, getUserByUsername, householdName, householdInfo } from "./src/services/users";
import { householdPublicKey, proveHousehold, NONCE_RE } from "./src/services/householdKey";
import { household as entryHousehold } from "./src/services/entryByMail";
import { chosenProvider, dropOwnKeyLeftBehind } from "./src/services/providerChange";
import { pinNewInvocations, refreshAutoPins, seedAncillaryPinsOnce } from "./src/services/ancillary";
import ancillaryRoute from "./src/routes/ancillary";
import workshop from "./src/routes/workshop";
import db, { dataDir } from "./src/db";
import { getAppDir } from "./lib/appDir";
import { staysInside } from "./lib/pathInside";
import { scheduleGardenLinkSweep } from "./src/services/strayLinks";
import { scheduleNoteTrashPurge } from "./src/services/noteTrash";
import { coversForMembersOnly, mayReadCover } from "./src/services/gardenCovers";
import { EXPORTS_DIRNAME, peekExport, sweepExports, takeExport } from "./src/services/householdExportLinks";
import { inertHeaders, mayReadPicture, picturesForMembersOnly, servableImage } from "./src/services/images";
import { corsOrigin, socketOriginIsOurs } from "./src/services/corsOrigin";
import { redactRequestLine } from "./src/services/requestLog";
import { avatarsDir } from "./src/services/avatars";
import { bodyCap } from "./src/middleware/bodyCap";
import { requireAuth, proxyAuth, validateApiTokenRaw, validateHealthToken } from "./src/middleware/auth";
import { transportHeaders } from "./src/middleware/transport";
import { carriesStaticKey, gatewayHeaders, staticKeys, withoutServerHeaders } from "./src/services/gatewayProxy";
import gitRoutes from "./src/routes/git";
import { requestOrigin } from "./lib/requestOrigin";
import { JOIN_APPS, joinPlatform, appleAppSiteAssociation, assetLinks } from "./src/services/appLinks";
import { scheduleGardenExport } from "./src/services/gardenExport";
import { startSchedules } from "./src/services/actions/schedules";
import { startRequests } from "./src/services/projectRequests";
import { scheduleConversationSummaries } from "./data-api/services/entryConversations";
import { mergeDuplicateDomains } from "./src/services/domainMerge";
import { fullHealth, hookConsoleErrors, publicHealth, recordError } from "./src/services/health";
import { isLoopbackRequest } from "./src/middleware/loopback";
import { validateSession, normalizeInviteCode, formatInviteCode } from "./src/services/auth";
import { t, langOf } from "./src/services/i18n";
import { isParticipant } from "./src/services/conversations";
import { setRoomPublisher, setSubscriberCount, setRoomCloser, setSocketSweeper, roomTopic, userTopic } from "./src/services/roomBus";
import { credentialStands, socketCredential, type SocketCredential } from "./src/services/liveSockets";

// The live channels' keepalive (see `websocket.open` below).
const WS_KEEPALIVE_MS = 40_000;
const WS_PING = JSON.stringify({ type: "ping" });

// ── Data-API route imports (from akita) ──────────────────────────────────
import calibre from "./data-api/routes/calibre/index";
import articlesScrape from "./data-api/routes/articles-api";
import gardenArticles from "./data-api/routes/garden-articles";
import gardenEntries from "./data-api/routes/garden-entries";
import { servePublicPage } from "./data-api/services/publicPages";
import { ENGINE_NONCE_HEADER, newNonce, ownPages, withPagePolicy } from "./src/services/csp";
import gardenLinks from "./data-api/routes/garden-links";
import gardenCards from "./data-api/routes/garden-cards";

const app = new Hono();

// Every console.error from here on is one tick on /healthz's error counter.
hookConsoleErrors();

// ── Middleware ───────────────────────────────────────────────────

// Every request line carries the clock: a 42-second turn is invisible in a log
// that has no timestamps, and a by-hand autopsy otherwise has to date the
// lines from the database's created_at columns.
// Routes, statuses and timings — never the query string or a secret in the
// path (services/requestLog.ts).
app.use("/*", logger((msg, ...rest) => console.log(new Date().toISOString(), redactRequestLine(msg), ...rest)));

// No body larger than its route needs, before anything reads it
// (middleware/bodyCap.ts): small before sign-in, ordinary after, large only
// where an archive, a book or a repository arrives.
app.use("/*", bodyCap);

// Errors that escape a route: log the tag, count it, answer 500. Without this
// Hono answers 500 silently and the operator never learns the rate.
app.onError((err, c) => {
  console.error(`[http] ${c.req.method} ${c.req.path}:`, err?.message);
  return c.json({ error: "Internal error" }, 500);
});
app.use("/*", async (c, next) => {
  await next();
  if (c.res.status >= 500) recordError(`http-${c.res.status}`);
});
// What every response tells the browser: no guessing a file's type, no page
// of the household framed elsewhere, no referrer out, HTTPS kept
// (middleware/transport.ts).
app.use("/*", transportHeaders);
app.use("/*", ownPages);
app.use(
  "/*",
  cors({
    origin: (origin, c) => corsOrigin(origin, c.req.header("host")),
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization", "X-API-Key"],
    exposeHeaders: ["Content-Type"],
    credentials: true,
  }),
);

// The whole-household archive, fetched once by the link the admin was mailed
// (scripts/export-household.ts, services/householdExportLinks.ts). Before
// proxyAuth: the token is the credential, and a stale cookie in the browser
// that follows the link must not answer 401 first. The row is taken when the
// request arrives; the file goes once the response has been sent, or the
// client hung up. A GET only shows a button: mail scanners (Outlook's Safe
// Links, a corporate gateway) open every link in a mail, and a GET that
// downloaded would spend the single use before the owner ever clicked.
app.get("/export/:token", (c) => {
  const found = peekExport(db, c.req.param("token"));
  if (!found) return c.text("This link has expired or was already used.", 404);
  const mb = (found.bytes / 1e6).toFixed(found.bytes < 1e7 ? 1 : 0);
  return c.html(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Maurice</title></head>
<body style="margin:0;background:#faf8f5;font-family:-apple-system,BlinkMacSystemFont,'Helvetica Neue',Helvetica,sans-serif;color:#1c1b1a">
<div style="max-width:520px;margin:0 auto;padding:48px 20px;font-size:16px;line-height:1.55">
<p style="font-family:Georgia,serif;font-size:22px">Maurice</p>
<p>${found.filename.replace(/[<>&"]/g, "")} · ${mb} MB</p>
<form method="post"><button type="submit" style="background:#003399;color:#fff;border:0;font-weight:600;font-size:16px;padding:13px 22px;border-radius:12px">Télécharger · Download</button></form>
<p style="color:#6b655e;font-size:14px">Le lien sert une fois. · The link works once.</p>
</div></body></html>`, 200, { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
});

app.post("/export/:token", (c) => {
  const found = takeExport(db, c.req.param("token"));
  if (!found) return c.text("This link has expired or was already used.", 404);
  const drop = () => { try { rmSync(found.path, { force: true }); } catch {} };
  const reader = Bun.file(found.path).stream().getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      const { value, done } = await reader.read();
      if (done) { ctrl.close(); drop(); return; }
      ctrl.enqueue(value);
    },
    cancel() { reader.cancel().catch(() => {}); drop(); },
  });
  console.log(`[household-export] fetched ${found.filename} (${found.bytes} bytes)`);
  return new Response(body, {
    headers: {
      "Content-Type": "application/gzip",
      "Content-Disposition": `attachment; filename="${found.filename}"`,
      "Content-Length": String(found.bytes),
      "Cache-Control": "no-store",
    },
  });
});

app.use("/*", proxyAuth);

// ── Require authentication for all data routes ───────────────────
// proxyAuth is permissive (passes through unauthenticated requests for
// public endpoints like /healthz, /admin, /api/auth).  Data routes under
// /api/v1/* always need an authenticated member.
app.use("/api/v1/*", async (c, next) => {
  if (!c.get("userId")) {
    return c.json({ error: "Authentication required" }, 401);
  }
  await next();
});

// The household's gardens come from the manifest, read again when it changes
// (see services/gardenManifest.ts): a garden provisioned while the server runs
// is served at once, without a restart.
// Bring home any cover image still pointing at someone else's server. Once,
// a few seconds after boot, so it never delays a start; the writers handle
// what they write, this catches the rest (see services/gardenImages.ts).
setTimeout(() => {
  for (const member of gardenMembers()) {
    const garden = { root: join(gardensRoot(), member), username: member };
    localiseRemoteImages(garden)
      .then((n) => { if (n) console.log(`[gardens] localised ${n} image reference(s) for ${member}`); })
      .catch((err) => console.error(`[gardens] image sweep failed for ${member}:`, (err as Error).message));
  }
}, 5000).unref?.();
// Maurice's documentation (the maurice_docs tool): fetch the published set
// once the server is up, then daily, so a hosted instance stops answering
// from the notes its image was built with (see services/mauriceDocsRefresh.ts).
scheduleDocsRefresh();
// Links in a member's folder that lead out of it are read as theirs by every
// walk of the garden: look for them once the server is up, then daily, and
// say so (see services/strayLinks.ts).
scheduleGardenLinkSweep();
scheduleNoteTrashPurge();
// The mail's notes an earlier version wrote among the member's own move to
// their folder, `mail/` — once the gateway has had time to come up, for the
// corpus to follow (see services/mailNotes.ts).
setTimeout(() => {
  try {
    migrateAllMailNotes();
  } catch (err) {
    console.error("[mail] notes migration failed:", (err as Error).message);
  }
}, 45_000).unref?.();
// An erasure whose index step found the gateway down is finished here, once
// it has had time to come up (see services/memberErase.ts).
setTimeout(() => {
  retryPendingErasures()
    .then((n) => { if (n) console.log(`[erase] ${n} pending erasure(s) finished`); })
    .catch(() => {});
}, 60_000).unref?.();
// The search corpus: reconcile every conversation and prune stale file
// entries once a night, the safety net under the per-turn push (see
// services/corpusNightly.ts).
scheduleCorpusNightly();
// The mail header walk: at the same hour, finish an interrupted pass and
// pick up the new mail of every member with a mailbox (see
// services/mailScan.ts).
scheduleMailNightly();
// The domain briefs: an hour after the corpus, rewrite each member's briefs
// from what touched their domains since (see services/domainBriefs.ts).
scheduleDomainBriefsNightly();
// The domain mapping: an hour after the briefs, group each member's
// unattached conversations and mail, write what emerges as proposals for
// the app's list, and file what belongs to a domain they already have (see
// services/domainMapping.ts).
scheduleDomainMappingNightly();
// The garden export: at 03:30 local (MAURICE_GARDEN_EXPORT_AT), write what
// each member has outside their garden — highlights, reading, and their
// conversations if they asked — into it as text, and commit (see
// services/gardenExport.ts).
scheduleGardenExport();
// What a conversation held from a garden entry came to: written into the
// entry's fiche once the conversation has settled, twenty minutes after its
// last message (see data-api/services/entryConversations.ts).
scheduleConversationSummaries();
// A project's actions, at the hours its owner chose (services/actions/schedules.ts).
startSchedules();
// And what members have Maurice asked again by itself (services/projectRequests.ts).
startRequests();
// A whole-household archive nobody fetched goes at expiry: swept now and
// hourly (services/householdExportLinks.ts). An account event is no longer
// followed by a push: the register is read in the app (services/accountEvents.ts).
{
  const sweep = () => {
    try {
      const n = sweepExports(db, join(getAppDir(), EXPORTS_DIRNAME));
      if (n) console.log(`[household-export] swept ${n}`);
    } catch (e) {
      console.error(`[household-export] sweep failed: ${(e as Error).message}`);
    }
  };
  sweep();
  startLibraryWatch();
  setInterval(() => { sweep(); void lookAtAll(); }, 3600_000).unref?.();
  // Documents to read, where a member has turned that on: new ones within the minute.
  setInterval(() => void readWaiting(), 60_000).unref?.();
}
// The files library's trash and former contents, past their thirty days.
{
  const sweep = () => {
    try {
      const n = sweepLibrary();
      if (n) console.log(`[files] ${n} item(s) past their thirty days removed`);
      const a = sweepAttachments();
      if (a.trashed) console.log(`[attachments] ${a.trashed} unused for thirty days, to the trash`);
    } catch (e) {
      console.error(`[files] sweep failed: ${(e as Error).message}`);
    }
  };
  sweep();
  setInterval(sweep, 3600_000).unref?.();
  // A conversation given another title: its folder of attachments follows.
  setInterval(() => { try { followTitles(); } catch (e) { console.error(`[attachments] ${(e as Error).message}`); } }, 15_000).unref?.();
}
// One domain per name (services/domainMerge.ts): whatever same-named domains
// a household made before the rule are folded into the oldest of each, once.
{
  const folded = mergeDuplicateDomains();
  if (folded) console.log(`[domains] ${folded} duplicate domain(s) merged`);
}

/** Is this a member whose garden the household serves? */
function gardenExists(member: string): boolean {
  return gardenMembers().has(member);
}

function gardenSlug(path: string): string | null {
  return path.match(/^\/g\/([^/]+)(?:\/|$)/)?.[1] ?? null;
}

// ── Gate the web surface (garden + dev-server source) ─────────────────
// The proxied Astro dev server serves notes UNencrypted (encryption is a
// build-only step) and exposes raw /src + /@id modules, so the tunnel must be
// members-only. Require an authenticated session for everything that isn't an
// API route (those self-authenticate), the login/admin pages, health, or the
// MCP gateway's own OAuth endpoints. Auth comes from the maurice_session cookie
// (set via /login?token=…) or a Bearer token, both resolved by proxyAuth.
app.use("/*", async (c, next) => {
  const path = c.req.path;

  // A member's public pages (`/@<member>/…`) are the one thing on the web
  // surface that is not gated: files anyone may read. Only what was built into
  // that member's folder is served (services/publicPages.ts); anything else
  // under `/@` falls through to the gate below — which is how the engine's own
  // `/@vite` and `/@id` stay members-only.
  if ((c.req.method === "GET" || c.req.method === "HEAD") && path.startsWith("/@")) {
    const page = servePublicPage(path);
    if (page) return page;
  }

  const open =
    path.startsWith("/api/") ||
    path === "/healthz" ||
    path === "/join" ||
    path === "/join/maurice-tile.svg" ||
    path === "/.well-known/apple-app-site-association" ||
    path === "/.well-known/assetlinks.json" ||
    path.startsWith("/git/") ||
    path.startsWith("/login") ||
    path.startsWith("/admin") ||
    path.startsWith("/mcp") ||
    path === "/authorize" ||
    path === "/token" ||
    path === "/register" ||
    path.startsWith("/.well-known/oauth-") ||
    (path.startsWith("/setup") && !adminExists());
  if (open) return next();

  if (!c.get("userId")) {
    // Unauthenticated. Members reach the garden via the app's "open in browser"
    // link (which sets the maurice_session cookie); there's no remote login form
    // (web-admin is localhost-only). Short explainer to browsers, 401 otherwise.
    if (c.req.method === "GET" && (c.req.header("accept") || "").includes("text/html")) {
      return c.html(privatePage(), 401);
    }
    return c.json({ error: "Authentication required" }, 401);
  }

  // A member's garden under /g/<member>/ is private to that member — widened
  // by per-note sharing: another (non-guest) household member may open a note
  // PAGE that's shared with them, plus the page's subresources (scripts, css,
  // dev-server modules — anything that isn't a top-level document navigation).
  const slug = gardenSlug(path);
  if (slug) {
    const me = getUser(c.get("userId"));
    if (!me) return c.json({ error: "Forbidden" }, 403);
    if (me.username !== slug) {
      if (me.role === "guest") return c.json({ error: "Forbidden" }, 403);
      const owner = getUserByUsername(slug);
      if (!owner) return c.json({ error: "Forbidden" }, 403);
      // (The garden engine used to serve unauthenticated /_dev/* write tools,
      // guarded here. They are /api/v1/garden-tools now, which acts on the
      // caller's own garden and cannot be aimed at another member's.)

      const note = path.match(/^\/g\/[^/]+(?:\/[a-z]{2})?\/notes\/([a-z0-9-]+)\/?$/)?.[1];
      if (note) {
        if (!isNoteSharedWith(owner.id, note, me.id)) {
          return c.json({ error: "Forbidden" }, 403);
        }
      } else if (!isSharedReaderAsset(path.slice(`/g/${slug}`.length) || "/")) {
        // Beside a note shared with them, a member gets from another's garden
        // only what such a page pulls: the engine's files and its pictures.
        // Decided on the path — what the request says of itself (a
        // navigation, a fetch) is the client's word and opens nothing.
        return c.json({ error: "Forbidden" }, 403);
      }
    }
  }
  return next();
});

function privatePage(): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Chez Maurice — Private</title>
<style>
  body { font-family: ui-serif, Georgia, serif; max-width: 30rem; margin: 18vh auto; padding: 0 1.5rem; color: #2a2622; background: #f5efe6; }
  h1 { font-size: 1.5rem; font-weight: 400; margin: 0 0 .5rem; }
  p { color: #6b6358; line-height: 1.6; font-size: .98rem; }
  code { font-family: ui-monospace, monospace; background: #ece3d6; padding: .1rem .35rem; border-radius: 4px; }
</style></head><body>
  <h1>This site is private</h1>
  <p>Open it from the Maurice app (Settings → open in browser) to sign in, then this link will work for 30 days.</p>
</body></html>`;
}

// ── Maurice core routes ──────────────────────────────────────────

app.route("/api/auth", auth);
app.route("/api/users", users);
app.route("/api/files", files);
app.route("/api/conversations", conversations);
// A conversation's documents, beside it (services/conversationDocuments.ts).
app.route("/api/conversations", conversationDocuments);
// The note it is about (services/conversationNotes.ts).
app.route("/api/conversations", conversationNotes);
app.route("/api/reports", reports);
app.route("/api/maurices", maurices);
app.route("/api/projects", projects);
app.route("/api/workshop", workshop);
app.route("/api/themes", themes);
app.route("/api/domains", domains);
app.route("/api/life-facts", lifeFacts);
app.route("/api/suggestions", suggestions);
app.route("/api/mail-accounts", mailAccounts);
app.route("/api/contact-accounts", contactAccounts);
app.route("/api/tool-servers", toolServers);
app.route("/api/people", people);
app.route("/api/models", models);
app.route("/api/tool-families", toolFamilies);
app.route("/api/admin", admin);
app.route("/api/me", me);
app.route("/api/dictation", dictation);
app.route("/api/import", importRoutes);
// With the trailing slash too: a 404 there reads as "the admin is gone".
app.get("/admin/", (c) => c.redirect("/admin"));
app.route("/admin", webAdmin);
app.route("/login", webLogin);
app.route("/api/v1/gardens", gardens);
// A member's garden as a git address: its own Basic auth (routes/git.ts).
app.route("/git", gitRoutes);
// Loopback-only: the turn endpoint the Python tools use instead of holding a
// provider key of their own (src/routes/ancillary.ts). Mounted outside
// /api/v1/* on purpose — that prefix requires an authenticated member, and a
// tool beside the database is not one; its boundary is the machine.
app.route("/api/ancillary", ancillaryRoute);
app.route("/api/workshop", workshop);
// Loopback-only and keyed: the `email` tool reads a member's accounts, passwords
// included, from here (src/routes/mailAccountsLocal.ts).
app.route("/api/local/mail-accounts", mailAccountsLocal);
// What a member's connected client may hold, asked by the gateway alone.
app.route("/api/local/tool-access", toolAccessLocal);
app.route("/api/v1/garden-tools", gardenTools);

// ── Shared garden on the web ─────────────────────────────────────
// The garden IS a website: a shared set's "root note" is, by default, a plain
// list of everything the audience tends — rendered here (members-gated above).
// Each entry links to the note's page on its owner's garden site, which the
// /g/ gate admits because the note is shared with the viewer.
app.get("/gardens/:id", (c) => {
  const me = c.get("userId");
  if (!me) return c.json({ error: "Authentication required" }, 401);
  const id = decodeURIComponent(c.req.param("id"));
  if (!id.split("+").includes(me)) return c.json({ error: "Forbidden" }, 403);
  const garden = gardenFor(me, id);
  if (!garden) return c.json({ error: "Not found" }, 404);

  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const names = garden.members.map((m) => m.display_name);
  const title = names.length > 1 ? names.join(" & ") : `${names[0] ?? "?"} — notes`;
  const items = garden.notes
    .map(
      (n) =>
        `<li><a href="${esc(n.web_path)}">${esc(n.title)}</a>` +
        `<span class="meta">${esc(n.owner_username)}${n.updated_at ? " · " + esc(n.updated_at.slice(0, 10)) : ""}</span></li>`,
    )
    .join("\n      ");
  return c.html(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — Chez Maurice</title>
<style>
  body { font-family: ui-serif, Georgia, serif; max-width: 38rem; margin: 10vh auto; padding: 0 1.5rem; color: #2a2622; background: #f5efe6; }
  h1 { font-size: 1.7rem; font-weight: 400; margin: 0 0 .25rem; }
  .sub { color: #8a8074; font-family: ui-monospace, monospace; font-size: .75rem; letter-spacing: .08em; text-transform: uppercase; }
  ul { list-style: none; padding: 0; margin: 2rem 0; }
  li { display: flex; align-items: baseline; gap: .75rem; padding: .55rem 0; border-bottom: 1px solid #e4dccd; }
  a { color: #2a2622; text-decoration: none; border-bottom: 1px solid #c9bda6; }
  a:hover { border-bottom-color: #2a2622; }
  .meta { margin-left: auto; color: #8a8074; font-family: ui-monospace, monospace; font-size: .72rem; white-space: nowrap; }
  p.hint { color: #6b6358; font-size: .9rem; }
</style></head><body>
  <h1>${esc(title)}</h1>
  <div class="sub">${garden.notes.length} note${garden.notes.length === 1 ? "" : "s"} · shared notes</div>
  <ul>
      ${items || "<li><span class='meta'>Nothing here yet — share a note and it will show here.</span></li>"}
  </ul>
  <p class="hint">This is the root note of these notes — a plain list, until someone redesigns it.</p>
</body></html>`);
});

// ── Serve generated images ──────────────────────────────────

app.get("/api/images/:filename", async (c) => {
  const filename = c.req.param("filename");
  if (filename.includes("/") || filename.includes("..")) {
    return c.json({ error: "Invalid filename" }, 400);
  }
  // A conversation's picture is its participants' (services/images.ts). The
  // caller is asked who they are when the household requires it, and held to
  // the rule whenever they say so themselves: an app that sends its session is
  // already under the rule it will be under once every app does.
  const asked = picturesForMembersOnly() || !!c.req.header("Authorization");
  if (asked) {
    const refused = await requireAuth(c, async () => {});
    if (refused) return refused;
    // The same answer as for a picture that does not exist: a name is not confirmed to someone it is not for.
    if (!mayReadPicture(filename, c.get("userId"))) return c.json({ error: "Not found" }, 404);
  }
  // Pictures only: nothing else that might sit in the folder is served.
  const image = servableImage(filename);
  if (!image || !existsSync(image.path)) {
    return c.json({ error: "Not found" }, 404);
  }
  return new Response(readFileSync(image.path), {
    headers: {
      "Content-Type": image.mime,
      "Cache-Control": asked ? "private, max-age=86400" : "public, max-age=86400",
      "X-Content-Type-Options": "nosniff",
    },
  });
});

// ── A link card's cover (services/linkCards.ts) ──────────────
// No session asked, like avatars, so the apps' image views load it: named by a
// hash of its address salted with this household's own secret, unguessable.
app.get("/api/link-images/:name", (c) => {
  const name = c.req.param("name");
  if (!/^[0-9a-f]{32}\.jpg$/.test(name)) return c.json({ error: "Not found" }, 404);
  const path = join(linkImagesDir, name);
  if (!existsSync(path)) return c.json({ error: "Not found" }, 404);
  return new Response(readFileSync(path), {
    headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=604800", "X-Content-Type-Options": "nosniff" },
  });
});

// ── Serve member avatars (no auth, like images, so AsyncImage can load them) ──

app.get("/api/avatars/:filename", (c) => {
  const filename = c.req.param("filename");
  if (filename.includes("/") || filename.includes("..")) {
    return c.json({ error: "Invalid filename" }, 400);
  }
  const filePath = join(avatarsDir, filename);
  if (!existsSync(filePath)) {
    return c.json({ error: "Not found" }, 404);
  }
  const file = readFileSync(filePath);
  const ext = extname(filename).toLowerCase();
  const mime = ext === ".png" ? "image/png" : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : "application/octet-stream";
  return new Response(file, {
    headers: { "Content-Type": mime, "Cache-Control": "public, max-age=86400" },
  });
});

// ── Serve garden cover art (no auth, like avatars, so AsyncImage can load it) ──
// The app's fiche card shows a downloaded poster. The garden itself serves these
// under /g/<member>/images/…, but that path is session-gated and AsyncImage
// sends no credentials — hence this /api/ mirror, which the gate treats as open.
//
// Rooted at images/RESOURCES, not images/: the sibling images/notes holds the
// illustrations of private notes, and this route has no authentication at all.
// Cover art is already public-facing metadata; a member's note images are not.
// A garden's own images, read off disk at request time.
//
// Note bodies and MOC cards point at `/images/<member>/notes/<file>` and
// `/images/<member>/resources/…`. Those used to be served by the engine out of
// its `public/` dir, through a symlink into the garden — which stopped working
// when the engine became a build: `public/` is copied into the bundle at build
// time, and the publish step prunes note art out of it (rightly — that build
// also feeds the public site). Every note illustration 404'd.
//
// Serving them here fixes more than the 404: an image added after the build
// appears immediately, like every other thing in a garden. The engine's
// symlinks now matter only to the static publish.
//
// Who may see what: your own garden's images entirely; anyone else's only
// under `resources/`, which is cover art — the same line /api/garden-images
// draws, and the reason `images/notes` is not on it.
app.get("/images/:member/*", (c) => {
  const member = c.req.param("member");
  const rest = c.req.path.split(`/images/${member}/`)[1] || "";
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(member) || rest.includes("..")) {
    return c.json({ error: "Invalid path" }, 400);
  }
  const me = getUser(c.get("userId"));
  if (!me) return c.json({ error: "Forbidden" }, 403);
  if (me.username !== member && !rest.startsWith("resources/")) {
    return c.json({ error: "Forbidden" }, 403);
  }
  // Someone else's cover, when the household keeps covers to those they were
  // shown to (services/gardenCovers.ts): the same answer as for no picture.
  if (me.username !== member && coversForMembersOnly() && !mayReadCover(member, rest.slice("resources/".length), me.id)) {
    return c.json({ error: "Not found" }, 404);
  }
  const root = resolve(join(gardensRoot(), member, "images"));
  const filePath = resolve(join(root, rest));
  // Links followed (lib/pathInside.ts): a link in the folder must not lead out of it.
  if (!filePath.startsWith(root + "/") || !existsSync(filePath) || !statSync(filePath).isFile() || !staysInside(root, filePath)) {
    return c.json({ error: "Not found" }, 404);
  }
  const ext = extname(filePath).toLowerCase();
  const mime = ext === ".png" ? "image/png"
    : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg"
    : ext === ".webp" ? "image/webp"
    : ext === ".svg" ? "image/svg+xml"
    : ext === ".gif" ? "image/gif"
    : "application/octet-stream";
  return new Response(readFileSync(filePath), {
    // Private to a member: cache in their browser, never in a shared proxy.
    headers: { ...inertHeaders(mime), "Cache-Control": "private, max-age=3600" },
  });
});

app.get("/api/garden-images/:member/*", async (c) => {
  const member = c.req.param("member");
  const rest = c.req.path.split(`/api/garden-images/${member}/`)[1] || "";
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(member) || rest.includes("..")) {
    return c.json({ error: "Invalid path" }, 400);
  }
  // Open by address as shipped; a household that keeps covers to those they
  // were shown to asks who is calling first (services/gardenCovers.ts).
  if (coversForMembersOnly()) {
    const refused = await requireAuth(c, async () => {});
    if (refused) return refused;
    if (!mayReadCover(member, rest, c.get("userId"))) return c.json({ error: "Not found" }, 404);
  }
  const root = resolve(join(gardensRoot(), member, "images", "resources"));
  const filePath = resolve(join(root, rest));
  // resolve() both sides: a decoded traversal must not escape the subtree.
  if (!filePath.startsWith(root + "/") || !existsSync(filePath) || !staysInside(root, filePath)) {
    return c.json({ error: "Not found" }, 404);
  }
  const ext = extname(filePath).toLowerCase();
  const mime = ext === ".png" ? "image/png"
    : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg"
    : ext === ".webp" ? "image/webp"
    : "application/octet-stream";
  return new Response(readFileSync(filePath), {
    headers: { "Content-Type": mime, "Cache-Control": "public, max-age=86400" },
  });
});

// ── Web themes a member can pick for their garden (web/themes/<id>/theme.json) ──
app.get("/api/web-themes", (c) => {
  const dir = resolve(import.meta.dir, "../web/themes");
  const themes: { id: string; name: string; description?: string }[] = [];
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name, "theme.json");
      if (!existsSync(p)) continue;
      try {
        const t = JSON.parse(readFileSync(p, "utf8"));
        // Offer every theme present on disk; skip only the hidden internal base.
        // A theme's privacy is the public-repo boundary (the maurice-web overlay
        // keeps `candide` off the public repo), not whether it's shown here — and
        // `kind` only controls the landing (site=hero home, garden=notes index).
        if (t.hidden === true) continue;
        themes.push({ id: t.id ?? name, name: t.name ?? name, description: t.description });
      } catch {}
    }
  }
  themes.sort((a, b) => (a.id === "default" ? -1 : b.id === "default" ? 1 : a.name.localeCompare(b.name)));
  return c.json({ themes });
});

// ── Data-API routes (Calibre, articles, the media in the notes) ──

app.route("/api/v1/composer", composer);
app.route("/api/v1/links", links);
app.route("/api/v1/calibre", calibre);
app.route("/api/v1/articles", articlesScrape);
app.route("/api/v1/garden/articles", gardenArticles);
app.route("/api/v1/garden/links", gardenLinks);
app.route("/api/v1/garden/cards", gardenCards);
app.route("/api/v1/garden", gardenEntries);

// ── Reverse proxy: MCP gateway ─────────────────────────────────────
// /mcp/*            → gateway (prefix stripped) — the MCP endpoint itself
// OAuth 2.1 routes  → gateway (verbatim) — so Claude's "custom connector"
//                     can run the browser OAuth flow against foyer.example
//
// The gateway runs at base-path / with OAuth routes at its root, and builds its
// public metadata URLs from X-Forwarded-Proto/Host, so discovery advertises the
// real edge origin rather than 127.0.0.1:8710.

const mcpPort = getPort("mcp-gateway");

async function proxyToGateway(c: any, gatewayPath: string): Promise<Response> {
  const target = new URL(c.req.url);
  target.protocol = "http:";
  target.hostname = "127.0.0.1";
  target.port = String(mcpPort);
  target.pathname = gatewayPath || "/";

  const fwdHost = c.req.header("x-forwarded-host") || c.req.header("host") || "localhost:3001";
  const fwdProto = c.req.header("x-forwarded-proto") || "https";

  // The static key is the server's own, for loopback calls; never from outside.
  if (staticKeys().some((key) => carriesStaticKey(c.req.header("authorization"), key))) {
    return c.json({ error: "Forbidden" }, 403);
  }

  // Forward resolved member identity (Bearer maur_* path); OAuth tokens carry
  // their own member_id inside the gateway, so this is only a fallback. A
  // member id the client sent itself is never passed on.
  const headers = gatewayHeaders(c.req.raw.headers, c.get("userId"));
  headers.set("host", `127.0.0.1:${mcpPort}`);
  headers.set("X-Forwarded-Host", fwdHost);
  headers.set("X-Forwarded-Proto", fwdProto);

  const resp = await fetch(
    new Request(target.toString(), {
      method: c.req.method,
      headers,
      body: c.req.raw.body,
      // Return the gateway's 3xx to the client instead of following it —
      // the OAuth /authorize step issues a 302 to the redirect_uri carrying
      // the auth code; following it here both loses the code and throws when
      // replaying the half-duplex body.
      redirect: "manual",
      // @ts-ignore — Bun supports duplex streaming
      duplex: "half",
    }),
  );
  return new Response(resp.body, { status: resp.status, headers: resp.headers });
}

// MCP endpoint + OAuth routes are all forwarded VERBATIM: the gateway serves
// MCP at base-path /mcp and its OAuth routes at root, so paths already match.
const GW_PATHS = [
  "/mcp",
  "/mcp/*",
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/*",
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-authorization-server/*",
  "/authorize",
  "/token",
  "/register",
];
for (const p of GW_PATHS) {
  app.all(p, (c) => proxyToGateway(c, c.req.path));
}

// ── Reverse proxy: Calibre-Web ─────────────────────────────────────
// /calibre/*  →  Calibre-Web (prefix stripped, announced via X-Script-Name)
//
// This is the household's *real* Calibre: upload, metadata editing, shelves,
// OPDS, the built-in reader — the things Maurice has no business
// reimplementing, on the same library he reads from the other side.
//
// Calibre-Web binds loopback and has reverse-proxy header login turned on
// (server/scripts/configure-calibre-web.ts), trusting 127.0.0.1 alone. So this
// proxy is the authentication: it refuses anyone Maurice has not identified,
// and only then names the member in the header Calibre-Web reads. Nothing a
// client sends can reach that header — it is set here, after `Headers` is
// rebuilt, so an inbound X-Maurice-Member is overwritten rather than trusted.

const calibreWebPort = getPort("calibre-web");

app.all("/calibre", (c) => c.redirect("/calibre/"));
app.all("/calibre/*", async (c) => {
  // Unauthenticated requests never get here: the global gate above (the one
  // that serves privatePage() to browsers) already refused them, and /calibre
  // is deliberately not on its open list. This is the residue — a session whose
  // user row has since gone — and it is a 401, not a redirect: there is no
  // remote login form to redirect to.
  const me = c.get("userId") ? getUser(c.get("userId")) : null;
  if (!me) return c.json({ error: "Authentication required" }, 401);

  const url = new URL(c.req.url);
  const target = new URL(c.req.url);
  target.protocol = "http:";
  target.hostname = "127.0.0.1";
  target.port = String(calibreWebPort);
  // Calibre-Web serves from its root and builds its own links from
  // X-Script-Name, so it must receive the path WITHOUT our prefix.
  target.pathname = url.pathname.slice("/calibre".length) || "/";

  const headers = withoutServerHeaders(c.req.raw.headers, ["x-maurice-member", "x-script-name", "x-scheme"]);
  headers.set("host", `127.0.0.1:${calibreWebPort}`);
  headers.set("X-Script-Name", "/calibre");
  headers.set("X-Scheme", c.req.header("x-forwarded-proto") || "https");
  headers.set("X-Maurice-Member", me.username);

  const resp = await fetch(
    new Request(target.toString(), {
      method: c.req.method,
      headers,
      body: c.req.raw.body,
      // Calibre-Web redirects constantly (after an upload, after a metadata
      // edit). Hand them back so the browser follows them at /calibre/…
      // rather than resolving them here against 127.0.0.1.
      redirect: "manual",
      // @ts-ignore — Bun supports duplex streaming
      duplex: "half",
    }),
  );
  return new Response(resp.body, { status: resp.status, headers: resp.headers });
});

// ── Invitation landing page ─────────────────────────────────────
// What an invitation QR code points at: https://<household>/join?code=…. With
// an app installed, the link opens it directly (Universal Links, App Links:
// services/appLinks.ts); this page is what is left — no app yet, a household
// the apps don't declare, a link opened in the browser. It offers both apps,
// since an invitation names a household and never an app, with the install
// links of the device it is read on, then "Open" in each (their own schemes)
// and the code to type. The code is not checked here — a page that answered
// "valid" would be an unthrottled oracle beside the rate-limited enroll.

app.get("/.well-known/apple-app-site-association", (c) => c.json(appleAppSiteAssociation()));
app.get("/.well-known/assetlinks.json", (c) => c.json(assetLinks()));

// The icons' background, repeated: the ground of the entry screens in the apps
// and of this page (2 November 2026).
const JOIN_TILE = (() => {
  try {
    return readFileSync(join(import.meta.dir, "assets/join/maurice-tile.svg"), "utf-8");
  } catch {
    return null;
  }
})();
app.get("/join/maurice-tile.svg", (c) => {
  if (!JOIN_TILE) return c.notFound();
  return c.body(JOIN_TILE, 200, { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" });
});

app.get("/join", (c) => {
  const lang = langOf(c);
  const code = normalizeInviteCode(c.req.query("code") ?? "");
  const server = requestOrigin(c.req);
  const platform = joinPlatform(c.req.header("user-agent"));
  const esc = (s: string) =>
    s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
  const query = `server=${encodeURIComponent(server)}&code=${encodeURIComponent(code)}`;

  // Which apps, and which install links, for this device. "other" (a PC, an
  // unknown browser) gets every link with the platform named on it.
  const apple = platform === "ios" || platform === "mac";
  const card = (a: (typeof JOIN_APPS)[number]) => {
    const links: string[] = [];
    const btn = (href: string, label: string, cls = "install") =>
      `<a class="btn ${cls}" href="${esc(href)}">${esc(label)}</a>`;
    if (apple && a.install.ios) links.push(btn(a.install.ios, t(lang, "join.install", a.name)));
    if (platform === "android" && a.install.android) {
      links.push(btn(a.install.android, t(lang, "join.install", a.name)));
      links.push(`<a class="alt" href="${esc(a.androidReleases)}">${esc(t(lang, "join.apk"))}</a>`);
    }
    if (platform === "other") {
      if (a.install.ios) links.push(btn(a.install.ios, t(lang, a.install.mac ? "join.on_apple_mac" : "join.on_apple")));
      if (a.install.android) links.push(btn(a.install.android, t(lang, "join.on_android")));
    }
    const note = platform === "mac" && !a.install.mac ? `<p class="note">${esc(t(lang, "join.iphone_only", a.name))}</p>` : "";
    return `<div class="app">
      <h3>${esc(a.name)}</h3>
      <p>${esc(t(lang, `join.${a.key}.promise`))}</p>
      ${links.join("\n      ")}
      ${note}
    </div>`;
  };
  // Both buttons on a "Mac" too: Safari on an iPad says it is one.
  const opens = JOIN_APPS
    .map((a) => `<a class="btn open" href="${esc(`${a.scheme}://join?${query}`)}">${esc(t(lang, "join.open", a.name))}</a>`)
    .join("\n    ");
  // On Apple devices the link is the App Store's, which needs no word; Android
  // still goes through Obtainium.
  const note = platform === "android" ? t(lang, "join.obtainium_note") : "";

  return c.html(`<!DOCTYPE html><html lang="${lang}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(t(lang, "join.title", householdName()))}</title>
<style>
  :root { --ink: #2a2622; --soft: #6b6358; --paper: #faf6ef; --card: rgba(250, 246, 239, .92); --well: #ece3d6; --veil: transparent; }
  @media (prefers-color-scheme: dark) {
    :root { --ink: #f2ece2; --soft: #b5ab9e; --paper: #1e1c1a; --card: rgba(30, 28, 26, .92); --well: #3a3530; --veil: rgba(18, 17, 16, .55); }
  }
  html { min-height: 100%; background: #f5f0e8 url(/join/maurice-tile.svg) 0 0 / 320px repeat; }
  body { margin: 0; min-height: 100vh; background: var(--veil); color: var(--ink); font-family: ui-serif, Georgia, serif; text-align: center;
         display: flex; align-items: center; justify-content: center; padding: 20px; box-sizing: border-box; }
  main { width: 100%; max-width: 420px; box-sizing: border-box; padding: 24px; border-radius: 28px; background: var(--card);
         -webkit-backdrop-filter: blur(20px); backdrop-filter: blur(20px); box-shadow: 0 10px 40px rgba(0,0,0,.12); }
  h1 { font-size: 1.6rem; font-weight: 400; margin: 0 0 .25rem; }
  .sub { font-family: ui-sans-serif, system-ui, sans-serif; font-size: .85rem; color: var(--soft); margin: 0 0 1rem; }
  p { color: var(--soft); line-height: 1.6; font-size: .98rem; }
  a.btn { display: inline-block; margin: .4rem .2rem .2rem; padding: .8rem 1.6rem; border-radius: 999px; text-decoration: none; font-family: ui-sans-serif, system-ui, sans-serif; }
  a.open { background: var(--ink); color: var(--paper); }
  a.install { border: 1px solid var(--ink); color: var(--ink); }
  a.alt { display: block; font-family: ui-sans-serif, system-ui, sans-serif; font-size: .85rem; color: var(--soft); margin: .3rem 0 0; }
  .apps { display: grid; gap: 1rem; margin: 1rem 0 0; }
  .app { background: var(--well); border-radius: 16px; padding: 1rem 1rem 1.2rem; }
  .app h3 { margin: 0; font-size: 1.25rem; font-weight: 400; }
  .app p { margin: .25rem 0 .5rem; font-size: .92rem; }
  .step { margin: 2rem 0 0; }
  .step h2 { font-size: 1.05rem; font-weight: 600; margin: 0 0 .25rem; font-family: ui-sans-serif, system-ui, sans-serif; color: var(--ink); }
  .note { font-size: .85rem; margin: .5rem 0 0; }
  .code { font-family: ui-monospace, monospace; font-size: 1.6rem; letter-spacing: .2rem; background: var(--well); padding: .5rem 1rem; border-radius: 8px; display: inline-block; }
  .addr { font-family: ui-monospace, monospace; font-size: 1.05rem; background: var(--well); padding: .5rem 1rem; border-radius: 8px; display: inline-block; overflow-wrap: anywhere; user-select: all; -webkit-user-select: all; }
</style></head><body><main>
  <h1>${esc(t(lang, "join.title", householdName()))}</h1>
  <p class="sub">Chez Maurice</p>
  <p>${esc(t(lang, "join.lead"))}</p>
  <div class="step">
    <h2>${esc(t(lang, "join.step_install"))}</h2>
    <div class="apps">
    ${JOIN_APPS.map(card).join("\n    ")}
    </div>
    ${note ? `<p class="note">${esc(note)}</p>` : ""}
  </div>
  ${code ? `<div class="step">
    <h2>${esc(t(lang, "join.step_open"))}</h2>
    ${opens}
    <p>${esc(t(lang, "join.code"))}</p>
    <div class="code">${esc(formatInviteCode(code))}</div>
    <p>${esc(t(lang, "join.address"))}</p>
    <div class="addr">${esc(server.replace(/^https:\/\//, ""))}</div>
  </div>` : ""}
</main></body></html>`);
});

// ── Health / status ─────────────────────────────────────────────

// `identity_key` is what a device pins at pairing; `?proof=<nonce>` asks the
// household to sign the device's nonce together with its own public address,
// which is how a device checks that a new address is the household it knew
// (services/householdKey.ts). No public address configured: no proof.
app.get("/api/health", (c) => {
  const h = householdInfo();
  const nonce = c.req.query("proof");
  if (nonce !== undefined && !NONCE_RE.test(nonce)) return c.json({ error: "bad_nonce" }, 400);
  const proved = nonce !== undefined ? proveHousehold(nonce) : null;
  return c.json({
    status: "ok",
    version: "0.1.0",
    setup_complete: adminExists(),
    household: h.name,
    household_color: h.color,
    household_icon: h.icon,
    identity_key: householdPublicKey(),
    // Entry by mail (docs/entry-by-mail.md): this household takes the tower's
    // attestations, and how many members it has (alone, no PIN is asked).
    entry: { mail: true, provider: chosenProvider(), members: entryHousehold.members() },
    ...(proved ? { proof: proved.proof, proof_origin: proved.origin } : {}),
  });
});

// Public face: enough for an uptime probe and for the apps' version check.
// With a `health`- or `full`-scoped maur_* token, or from the machine itself:
// the operator's full picture. From the machine is how a hosted household's
// tower reads it, by a probe run inside the container (docker exec), which
// holds no token. No member data on either face — see src/services/health.ts.
app.get("/healthz", async (c) => {
  const auth = c.req.header("Authorization");
  const raw = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
  if (isLoopbackRequest(c) || (raw && (await validateHealthToken(raw)))) {
    const h = fullHealth();
    return c.json(h, h.status === "ok" ? 200 : 503);
  }
  return c.json(publicHealth());
});

// ── Reverse proxy: the garden engine ────────────────────────────
//
// ONE engine serves the whole household. It is told whose garden a request is
// for by a header, not by an environment variable — which is what let a
// household stop running one Astro process per member. The prefix is stripped
// here and put back by the engine's middleware, so the engine's own asset
// URLs (/_astro/…) live at the root and every member shares one build.

const webPort = getPort("web");
app.notFound(async (c) => {
  // An /api/ path no route took is not the site's: the engine has no page
  // there, and answered a DELETE it did not know with a 403 that read as a
  // refusal — an app newer than its household, asking for a route this
  // server does not have yet (21 November 2026). Say what is true.
  if (c.req.path === "/api" || c.req.path.startsWith("/api/")) {
    return c.json({ error: "Not found", code: "unknown_route" }, 404);
  }
  let slug = gardenSlug(c.req.path);
  // Set when the path names no garden and the request is for the caller's own.
  let own: string | null = null;
  const port = webPort;

  if (slug) {
    if (!gardenExists(slug)) return c.text("Site not available", 404);
  } else {
    // No /g/<member>/ prefix. An HTML navigation → send the member to their
    // own garden. Engine assets (/src, /@vite, /@id, /_astro …) are referenced
    // at root by every page and must be served, not redirected.
    const isNav =
      c.req.method === "GET" && (c.req.header("accept") || "").includes("text/html");
    if (isNav) {
      const me = getUser(c.get("userId"));
      if (me) {
        const url = new URL(c.req.url);
        return c.redirect(`/g/${me.username}${url.pathname}${url.search}`);
      }
      return c.text("Not found", 404);
    }
    // The engine's own files are the same for every garden and go through.
    // Anything else asked without a garden in its path is asked of the
    // caller's own: nothing reaches the engine without saying whose garden,
    // or it would answer from the one it was started for.
    if (!isEngineAsset(c.req.path)) {
      const me = getUser(c.get("userId"));
      if (!me || !gardenExists(me.username)) return c.text("Not found", 404);
      own = me.username;
    }
  }

  // Strip /g/<member> before forwarding: the engine has no base of its own.
  const target = new URL(c.req.url);
  target.protocol = "http:";
  target.hostname = "127.0.0.1";
  target.port = String(port);
  if (slug) target.pathname = target.pathname.slice(`/g/${slug}`.length) || "/";
  if (own) slug = own;
  // The framework's own endpoints, which no page of ours uses, and a Host
  // header that is not a host name, never reach the engine
  // (services/enginePaths.ts).
  if (isEngineInternal(target.pathname)) return c.text("Not found", 404);
  // Nor a picture: /images/<member>/… above is where those are answered.
  if (isGardenPicture(target.pathname)) return c.text("Not found", 404);
  if (!isPlainHost(c.req.header("host"))) return c.text("Bad request", 400);

  // Owner mode for the engine: the session user is this garden's owner. The
  // header is ours alone — whatever a client sent under that name is dropped.
  // X-Maurice-Shared marks a note page another member may read because it
  // was shared with them (the auth middleware above already let it through).
  // Dropped under any spelling a service might read as the same name, as for
  // the other two relays (services/gatewayProxy.ts).
  const headers = withoutServerHeaders(c.req.raw.headers, [
    "x-maurice-owner", "x-maurice-shared", "x-maurice-garden", "x-maurice-base",
    "x-maurice-theme", "x-maurice-theme-since", ENGINE_NONCE_HEADER,
  ]);
  // The nonce of this page's content security policy (services/csp.ts): the
  // engine writes it on its own scripts. Drawn here, never the client's.
  const nonce = newNonce();
  headers.set(ENGINE_NONCE_HEADER, nonce);
  if (slug) {
    // Whose garden, and the prefix its links must carry.
    headers.set("x-maurice-garden", slug);
    headers.set("x-maurice-base", `/g/${slug}`);
    // The look its owner picked in the app, and when. `garden_settings.web_theme`
    // was written by the app and read by nobody: the engine chose a theme from
    // its own environment, so changing it in Settings did nothing at all. The
    // moment matters too: a reader's theme cookie yields to a choice made
    // after it (web/src/middleware.ts).
    const owner = getUserByUsername(slug);
    if (owner) {
      const look = gardenLook(owner.id);
      headers.set("x-maurice-theme", look.theme);
      headers.set("x-maurice-theme-since", String(look.since));
    }
  }
  if (slug && c.get("userId")) {
    const me = getUser(c.get("userId"));
    if (me && me.username === slug) {
      headers.set("x-maurice-owner", "1");
    }
    else if (me) {
      const owner = getUserByUsername(slug);
      const note = c.req.path.match(/^\/g\/[^/]+(?:\/[a-z]{2})?\/notes\/([a-z0-9-]+)\/?$/)?.[1];
      if (owner && note && isNoteSharedWith(owner.id, note, me.id)) headers.set("x-maurice-shared", "1");
    }
  }

  try {
    const resp = await fetch(
      new Request(target.toString(), {
        method: c.req.method,
        headers,
        body: c.req.raw.body,
        // @ts-ignore
        duplex: "half",
      }),
    );
    return withPagePolicy(resp, nonce);
  } catch {
    return c.text("Web server not available", 502);
  }
});

// Providers that live outside this repository (MAURICE_PROVIDER_PLUGINS; none
// by default). Before the server listens, so no turn meets a half-loaded roster.
await loadProviderPlugins();

// ── TLS ──────────────────────────────────────────────────────────
// Point MAURICE_TLS_CERT / MAURICE_TLS_KEY at a cert + key (e.g. a Tailscale
// `tailscale cert` pair or Let's Encrypt). MAURICE_PUBLIC_HOST is the host the
// apps reach the server on; defaults to localhost for a plain local run.

const port = parseInt(process.env.PORT || "3001");
const certsDir = resolve(import.meta.dir, "certs");
const certFile = process.env.MAURICE_TLS_CERT || resolve(certsDir, "server.crt");
const keyFile = process.env.MAURICE_TLS_KEY || resolve(certsDir, "server.key");
const hasTls = existsSync(certFile) && existsSync(keyFile);

const publicHost = process.env.MAURICE_PUBLIC_HOST || "localhost";
const host = hasTls
  ? `https://${publicHost}:${port}`
  : `http://${publicHost}:${port}`;

// Give the ancillary functions their own models the first time this code runs
// on a household that has never pinned one: a topic tag has no business
// on the chat's flagship (services/ancillary.ts). Pins, so the admin sees
// them and the Python tools read the same table.
const seededPins = seedAncillaryPinsOnce();
if (seededPins.length) {
  console.log(`[ancillary] pinned ${seededPins.length} function(s) to a model their size`);
}
// An admin's own key the household no longer thinks with does not stay.
dropOwnKeyLeftBehind();
setInterval(dropOwnKeyLeftBehind, 60_000).unref?.();
// And the ones this codebase chose on an earlier start follow its current
// advice — what the admin chose by hand never moves.
const movedPins = refreshAutoPins();
if (movedPins.length) {
  console.log(`[ancillary] moved ${movedPins.length} unchosen pin(s) onto what is advised now`);
}
// And a function added to the catalogue since this household was seeded gets
// its pin now rather than never.
const newPins = pinNewInvocations();
if (newPins.length) {
  console.log(`[ancillary] pinned ${newPins.length} new function(s): ${newPins.join(", ")}`);
}

console.log(`
  Chez Maurice server v0.1.0
  ${host}
  data: ${dataDir}
  tls: ${hasTls ? "tailscale" : "none"}
  setup: ${adminExists() ? "complete" : "open " + (hasTls ? "https" : "http") + "://localhost:" + port + "/admin"}
  admin: ${hasTls ? "https" : "http"}://localhost:${port}/admin
`);

/** The member a socket request is for, and what it showed: a Bearer token,
 *  the maurice_session cookie or `?token=` (a maur_* API token or an opaque
 *  session token). Null when it shows nothing valid. */
async function webSession(req: Request): Promise<{ userId: string; credential: SocketCredential } | null> {
  const auth = req.headers.get("authorization");
  let token = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : undefined;
  if (!token) {
    const cookie = req.headers.get("cookie") || "";
    token = cookie.match(/(?:^|;\s*)maurice_session=([^;]+)/)?.[1];
  }
  if (!token) {
    // Browsers (and the room WS clients) can't set an Authorization header on a
    // WebSocket, so accept a ?token= query param too.
    token = new URL(req.url).searchParams.get("token") ?? undefined;
  }
  if (!token) return null;
  const userId = token.startsWith("maur_") ? (await validateApiTokenRaw(token))?.userId : validateSession(token)?.userId;
  return userId ? { userId, credential: await socketCredential(token) } : null;
}

// The sockets listening to a room, so that a member who leaves it or is removed
// stops hearing it at once (services/roomBus.ts, closeRoomSockets).
const roomSockets = new Set<any>();
// Every listening socket, room or member, so that one whose session or token
// is over stops hearing at once (services/liveSockets.ts).
const liveSockets = new Set<any>();
/** Close a listening socket whose session or token no longer stands. */
function endIfOver(ws: any): boolean {
  const d = ws.data as any;
  if (!d?.credential || credentialStands(d.credential)) return false;
  liveSockets.delete(ws);
  if (d.kind === "room") roomSockets.delete(ws);
  try { ws.unsubscribe(d.kind === "room" ? roomTopic(d.roomId) : userTopic(d.userId)); } catch {}
  try { ws.close(1008, "session ended"); } catch {}
  return true;
}
let server: ReturnType<typeof Bun.serve>;
try {
  server = Bun.serve({
    port,
    // 127.0.0.1 when a tunnel or proxy on the same machine is the only way in;
    // the container keeps 0.0.0.0 so its published port reaches it.
    hostname: process.env.MAURICE_BIND_HOST || "0.0.0.0",
    idleTimeout: 255,
    // Bun defaults to a 128 MB request body cap; ChatGPT/Claude data exports
    // bundle all media and routinely exceed that, which surfaces in the browser
    // as a bare "TypeError: Failed to fetch" on the import upload. Lift to 4 GB.
    maxRequestBodySize: 4 * 1024 * 1024 * 1024,
    async fetch(req, srv) {
      // Forward WebSocket upgrades to the garden engine.
      //
      // The built engine opens none — a page that wants to know its note
      // changed subscribes to /api/v1/garden-tools/events instead. This is for
      // developing the web UI: `npm run dev` in web/ behind this proxy, where
      // Vite's HMR client opens a socket the fetch-based proxy below cannot
      // carry (it looped reconnect→full-reload through the tunnel). The MCP
      // gateway streams over HTTP, so any upgrade reaching here is that.
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        // A dev socket can stream source modules — gate it on a session, and
        // scope a member's /g/<member>/ socket to that member.
        const session = await webSession(req);
        if (!session) return new Response("Unauthorized", { status: 401 });
        const sessionUser = session.userId;
        const credential = session.credential;
        const u = new URL(req.url);
        // A socket with nothing but the browser's cookie to show is opened by
        // a page of this household, or not at all (services/corsOrigin.ts).
        const carriesToken = !!req.headers.get("authorization") || u.searchParams.has("token");
        if (!carriesToken && !socketOriginIsOurs(req.headers.get("origin"), req.headers.get("host"))) {
          return new Response("Forbidden", { status: 403 });
        }

        if (u.pathname === "/api/dictation/live") {
          const status = liveDictationStatus(sessionUser);
          if (status) return new Response("Dictation unavailable", { status });
          if (srv.upgrade(req, { data: { kind: "dictation", userId: sessionUser, credential } })) return undefined;
          return new Response("WebSocket upgrade failed", { status: 426 });
        }

        // Room channel: GET /api/conversations/<id>/ws — a participant subscribes
        // to live authored messages + Maurice's replies for that room.
        const roomMatch = u.pathname.match(/^\/api\/conversations\/([^/]+)\/ws$/);
        if (roomMatch) {
          const roomId = roomMatch[1]!;
          if (!isParticipant(roomId, sessionUser)) {
            return new Response("Forbidden", { status: 403 });
          }
          const ok = srv.upgrade(req, { data: { kind: "room", roomId, userId: sessionUser, credential } });
          if (ok) return undefined;
          return new Response("WebSocket upgrade failed", { status: 426 });
        }

        // User channel: GET /api/me/ws — a member's global socket, open whatever
        // room they're in, for new-conversation + activity notifications.
        if (u.pathname === "/api/me/ws") {
          const ok = srv.upgrade(req, { data: { kind: "user", userId: sessionUser, credential } });
          if (ok) return undefined;
          return new Response("WebSocket upgrade failed", { status: 426 });
        }

        const slug = gardenSlug(u.pathname);
        if (slug && getUser(sessionUser)?.username !== slug) {
          return new Response("Forbidden", { status: 403 });
        }
        const port = webPort; // one engine for the household
        const subprotocol = req.headers.get("sec-websocket-protocol") || undefined;
        const upstream = subprotocol
          ? new WebSocket(`ws://127.0.0.1:${port}${u.pathname}${u.search}`, subprotocol.split(",").map((s) => s.trim()))
          : new WebSocket(`ws://127.0.0.1:${port}${u.pathname}${u.search}`);
        const ok = srv.upgrade(req, { data: { kind: "hmr", upstream, queue: [] as (string | ArrayBufferLike)[] } });
        if (ok) return undefined;
        try { upstream.close(); } catch {}
        return new Response("WebSocket upgrade failed", { status: 426 });
      }
      return app.fetch(req, srv);
    },
    websocket: {
      idleTimeout: 960, // long-lived HMR socket; Vite sends its own keepalives
      open(ws) {
        const d = ws.data as any;
        if (d.kind === "dictation") { d.live = new LiveDictation(ws, d.userId); liveSockets.add(ws); return; }
        if (d.kind === "room" || d.kind === "user") {
          // Subscribe to the topic; publishToRoom() / publishToUser() fan
          // events here. The channel is otherwise silent for as long as
          // nothing happens, and a silent WebSocket is closed by whatever
          // sits between the phone and this process (the Cloudflare tunnel,
          // a carrier NAT) after two or three minutes: the app then
          // reconnected and refetched the list and the thread every ~150 s
          // while in front (20 September 2026). A frame every 40 s keeps the
          // path warm; the clients ignore a `ping`.
          ws.subscribe(d.kind === "room" ? roomTopic(d.roomId) : userTopic(d.userId));
          if (d.kind === "room") roomSockets.add(ws);
          liveSockets.add(ws);
          d.keepalive = setInterval(() => {
            // A session that reached its date, or was ended by a path that
            // did not sweep, is caught here at the latest.
            if (endIfOver(ws)) { clearInterval(d.keepalive); return; }
            try { ws.send(WS_PING); } catch { clearInterval(d.keepalive); }
          }, WS_KEEPALIVE_MS);
          return;
        }
        const flush = () => { for (const m of d.queue) { try { d.upstream.send(m); } catch {} } d.queue = []; };
        d.upstream.addEventListener("message", (e: MessageEvent) => { try { ws.send(e.data); } catch {} });
        d.upstream.addEventListener("close", (e: CloseEvent) => { try { ws.close(e.code || 1000, e.reason || ""); } catch {} });
        d.upstream.addEventListener("error", () => { try { ws.close(); } catch {} });
        if (d.upstream.readyState === WebSocket.OPEN) flush();
        else d.upstream.addEventListener("open", flush);
      },
      message(ws, message) {
        const d = ws.data as any;
        if (d.kind === "dictation") { if (!endIfOver(ws)) d.live.message(message); return; }
        if (d.kind === "room" || d.kind === "user") return; // receive-only; clients post via REST
        if (d.upstream.readyState === WebSocket.OPEN) { try { d.upstream.send(message); } catch {} }
        else d.queue.push(message);
      },
      close(ws) {
        const d = ws.data as any;
        if (d.keepalive) clearInterval(d.keepalive);
        liveSockets.delete(ws);
        if (d.kind === "dictation") { d.live?.close(); return; }
        if (d.kind === "room") { roomSockets.delete(ws); try { ws.unsubscribe(roomTopic(d.roomId)); } catch {} return; }
        if (d.kind === "user") { try { ws.unsubscribe(userTopic(d.userId)); } catch {} return; }
        try { d.upstream.close(); } catch {}
      },
    },
    ...(hasTls && {
      tls: {
        cert: readFileSync(certFile),
        key: readFileSync(keyFile),
      },
    }),
  });
} catch (err: any) {
  if (err?.code === "EADDRINUSE") {
    console.error(`Port ${port} is in use. Edit ~/.maurice/config.toml to change it.`);
    process.exit(1);
  }
  throw err;
}

// Let route/service code fan messages out to room subscribers without importing
// the server (avoids a cycle): publishToRoom() → server.publish(topic, data).
setRoomPublisher((topic, data) => server.publish(topic, data));
setRoomCloser((roomId, userId) => {
  let n = 0;
  for (const ws of [...roomSockets]) {
    const d = ws.data as any;
    if (d.roomId !== roomId || d.userId !== userId) continue;
    roomSockets.delete(ws);
    try { ws.unsubscribe(roomTopic(roomId)); } catch {}
    try { ws.close(1008, "left the conversation"); } catch {}
    n++;
  }
  return n;
});
setSocketSweeper(() => {
  let n = 0;
  for (const ws of [...liveSockets]) if (endIfOver(ws)) n++;
  return n;
});
setSubscriberCount((topic) => server.subscriberCount(topic));

export default server;
