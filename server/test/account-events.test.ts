/**
 * The admin's reach into a member's account, told to the member
 * (services/accountEvents.ts), and the whole-household archive behind a
 * single-use link (services/householdExportLinks.ts, scripts/export-household.ts).
 */
import { beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MEMBER } from "./_member";

const { default: db } = await import("../src/db");
const { createSession, createInviteCode } = await import("../src/services/auth");
const events = await import("../src/services/accountEvents");
const links = await import("../src/services/householdExportLinks");
const users = (await import("../src/routes/users")).default;
const auth = (await import("../src/routes/auth")).default;
const me = (await import("../src/routes/me")).default;
const admin = (await import("../src/routes/admin")).default;

const KID = "events-kid";
db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, 'evkid', 'Kid', 'standard')`, [KID]);

function enroll(code: string, ip: string, device_id?: string) {
  return auth.request("/enroll", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify({ code, device_id }),
  });
}

beforeEach(() => {
  db.run(`DELETE FROM account_events`);
  db.run(`DELETE FROM sessions WHERE user_id = ?`, [KID]);
  db.run(`UPDATE users SET pin_hash = NULL WHERE id = ?`, [KID]);
  db.run(`DELETE FROM household_exports`);
});

test("a member's first device comes in untold; the next one is told", async () => {
  const { code } = createInviteCode(KID);
  expect((await enroll(code, "10.1.0.1")).status).toBe(200);
  expect(events.listAccountEvents(db, KID)).toEqual([]);

  // The code let one device in and is spent: another device is refused.
  expect((await enroll(code, "10.1.0.2")).status).toBe(401);
  expect(events.listAccountEvents(db, KID)).toEqual([]);
  // The account is in use now (a session); a device that comes by a new code is told.
  expect((await enroll(createInviteCode(KID).code, "10.1.0.2")).status).toBe(200);
  const listed = events.listAccountEvents(db, KID);
  expect(listed.map((e) => e.kind)).toEqual(["device_by_code"]);
  expect(listed[0]!.seen_at).toBeNull();
});

test("the same device redeeming the code again is not a new device", async () => {
  const { code } = createInviteCode(KID);
  expect((await enroll(code, "10.1.1.1", "phone-1")).status).toBe(200);
  // The app that asked twice, or the companion app on the same phone.
  expect((await enroll(code, "10.1.1.2", "phone-1")).status).toBe(200);
  expect(events.listAccountEvents(db, KID)).toEqual([]);
  // Another device does not get in by it — nor a caller that names no device.
  expect((await enroll(code, "10.1.1.3", "phone-2")).status).toBe(401);
  expect((await enroll(code, "10.1.1.4")).status).toBe(401);
  expect(events.listAccountEvents(db, KID)).toEqual([]);
  // By a code of its own it does, and the member is told.
  expect((await enroll(createInviteCode(KID).code, "10.1.1.3", "phone-2")).status).toBe(200);
  expect(events.listAccountEvents(db, KID).map((e) => e.kind)).toEqual(["device_by_code"]);
});

test("a code for the admin's own account tells nobody", async () => {
  db.run(`DELETE FROM sessions WHERE user_id = ?`, [MEMBER.id]);
  const { code } = createInviteCode(MEMBER.id);
  expect((await enroll(code, "10.1.2.1")).status).toBe(200);
  expect((await enroll(createInviteCode(MEMBER.id).code, "10.1.2.2")).status).toBe(200);
  expect(events.listAccountEvents(db, MEMBER.id)).toEqual([]);
});

test("a PIN alone makes the account in use", () => {
  expect(events.accountInUse(db, KID)).toBe(false);
  db.run(`UPDATE users SET pin_hash = 'x' WHERE id = ?`, [KID]);
  expect(events.accountInUse(db, KID)).toBe(true);
});

test("the member reads their events and dismisses them; nobody else's", async () => {
  events.recordAccountEvent(db, KID, "device_by_code");
  events.recordAccountEvent(db, MEMBER.id, "household_export");
  const token = createSession(KID).token;
  const h = { Authorization: `Bearer ${token}` };

  const res = await me.request("/events", { headers: h });
  const body = await res.json();
  expect(body.events.map((e: any) => e.kind)).toEqual(["device_by_code"]);

  expect((await me.request("/events/seen", { method: "POST", headers: h })).status).toBe(200);
  const after = await (await me.request("/events", { headers: h })).json();
  expect(after.events[0].seen_at).not.toBeNull();
  // The admin's own line is untouched.
  expect(events.listAccountEvents(db, MEMBER.id)[0]!.seen_at).toBeNull();
});

test("an export tells every member", () => {
  const n = events.recordHouseholdExport(db);
  const users = (db.query(`SELECT COUNT(*) n FROM users`).get() as any).n;
  expect(n).toBe(users);
  expect(events.listAccountEvents(db, KID).map((e) => e.kind)).toEqual(["household_export"]);
});

test("a code made at the member's request leaves a quiet line; the admin's own way in leaves an unread one with its reason", async () => {
  // Asked for by the member: in the list, born read.
  let code = createInviteCode(KID, 7, { purpose: "member_request" }).code;
  await enroll(code, "10.2.0.1", "phone-a");
  code = createInviteCode(KID, 7, { purpose: "member_request" }).code;
  await enroll(code, "10.2.0.2", "phone-b");
  let listed = events.listAccountEvents(db, KID);
  expect(listed.map((e) => e.kind)).toEqual(["device_at_request"]);
  expect(listed[0]!.seen_at).not.toBeNull();

  // The admin goes in: unread, with the reason in their words.
  code = createInviteCode(KID, 7, { purpose: "admin_entry", reason: "  Looking at a note that\nwould not open " }).code;
  await enroll(code, "10.2.0.3", "phone-c");
  listed = events.listAccountEvents(db, KID);
  expect(listed[0]!.kind).toBe("device_by_code");
  expect(listed[0]!.reason).toBe("Looking at a note that would not open");
  expect(listed[0]!.seen_at).toBeNull();
});

test("the admin says why when making a code: a reason is required to go in themselves", async () => {
  const h = { Authorization: `Bearer ${createSession(MEMBER.id).token}`, "Content-Type": "application/json" };
  const make = (body: unknown) => users.request(`/${KID}/invite`, { method: "POST", headers: h, body: JSON.stringify(body) });
  expect((await make({ purpose: "admin_entry" })).status).toBe(400);
  expect((await make({ purpose: "admin_entry", reason: "   " })).status).toBe(400);
  expect((await make({ purpose: "something" })).status).toBe(400);
  expect((await make({ purpose: "admin_entry", reason: "A sync that failed" })).status).toBe(201);
  expect((await make({ purpose: "member_request" })).status).toBe(201);
  // An app from before the question: still served.
  expect((await make({})).status).toBe(201);
});

test("the operator's look is written for the one who asked, or for everyone, and never without a reason", () => {
  expect(() => events.recordOperatorLook(db, "operator_logs", "  ")).toThrow();
  expect(() => events.recordOperatorLook(db, "operator_logs", "why", "nobody-by-that-name")).toThrow();
  expect(events.recordOperatorLook(db, "operator_logs", "A dictation that failed on Saturday", "EVKID")).toBe(1);
  expect(events.listAccountEvents(db, KID).map((e) => [e.kind, e.reason])).toEqual([["operator_logs", "A dictation that failed on Saturday"]]);
  expect(events.listAccountEvents(db, MEMBER.id)).toEqual([]);

  const everyone = (db.query(`SELECT COUNT(*) n FROM users`).get() as any).n;
  expect(events.recordOperatorLook(db, "operator_data", "Restoring a garden after a failed move")).toBe(everyone);
  expect(events.listAccountEvents(db, MEMBER.id).map((e) => e.kind)).toEqual(["operator_data"]);
});

test("an app from before the register is shown, and marks, only the kinds it can word", async () => {
  events.recordOperatorLook(db, "operator_logs", "A look at the logs", "evkid");
  events.recordAccountEvent(db, KID, "device_by_code");
  const h = { Authorization: `Bearer ${createSession(KID).token}` };

  const old = await (await me.request("/events", { headers: h })).json();
  expect(old.events.map((e: any) => e.kind)).toEqual(["device_by_code"]);
  await me.request("/events/seen", { method: "POST", headers: h });

  const now = await (await me.request("/events?v=2", { headers: h })).json();
  const unread = now.events.filter((e: any) => e.seen_at === null).map((e: any) => e.kind);
  expect(unread).toEqual(["operator_logs"]);
  expect(now.events.find((e: any) => e.kind === "operator_logs").reason).toBe("A look at the logs");
  await me.request("/events/seen?v=2", { method: "POST", headers: h });
  const after = await (await me.request("/events?v=2", { headers: h })).json();
  expect(after.events.every((e: any) => e.seen_at !== null)).toBe(true);
});

test("an export carries its reason to every member", () => {
  events.recordHouseholdExport(db, "Moving the household to a new machine");
  expect(events.listAccountEvents(db, KID)[0]!.reason).toBe("Moving the household to a new machine");
});

test("the app's admin session no longer carries the household away", async () => {
  const token = createSession(MEMBER.id).token;
  const res = await admin.request("/export", { headers: { Authorization: `Bearer ${token}` } });
  expect(res.status).toBe(404);
});

test("a link opens once, and not after its time", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hx-"));
  const file = path.join(dir, "a.maurice.tar.gz");
  fs.writeFileSync(file, "tar");
  const { token, expires_at } = links.createExportLink(db, { path: file, filename: "a.maurice.tar.gz", bytes: 3 }, 3600_000);
  expect(new Date(expires_at).getTime()).toBeGreaterThan(Date.now());
  expect((db.query(`SELECT token_hash FROM household_exports`).get() as any).token_hash).not.toBe(token);

  expect(links.takeExport(db, "wrong")).toBeNull();
  // Looking at it (a mail scanner's GET) does not use it up.
  expect(links.peekExport(db, token)?.path).toBe(file);
  expect(links.peekExport(db, token)?.path).toBe(file);
  expect(links.takeExport(db, token)?.path).toBe(file);
  expect(links.takeExport(db, token)).toBeNull();
  expect(links.peekExport(db, token)).toBeNull();

  const late = path.join(dir, "b.maurice.tar.gz");
  fs.writeFileSync(late, "tar");
  const { token: t2 } = links.createExportLink(db, { path: late, filename: "b", bytes: 3 }, 3600_000);
  db.run(`UPDATE household_exports SET expires_at = '2000-01-01T00:00:00.000Z'`);
  expect(links.takeExport(db, t2)).toBeNull();
  expect(fs.existsSync(late)).toBe(false);
});

test("a new export replaces the one waiting; the sweep spares an export in progress", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hx-"));
  const first = path.join(dir, "1.tar.gz");
  const second = path.join(dir, "2.tar.gz");
  fs.writeFileSync(first, "1");
  fs.writeFileSync(second, "2");
  links.createExportLink(db, { path: first, filename: "1", bytes: 1 }, 3600_000);
  links.createExportLink(db, { path: second, filename: "2", bytes: 1 }, 3600_000);
  expect(fs.existsSync(first)).toBe(false);
  expect((db.query(`SELECT COUNT(*) n FROM household_exports`).get() as any).n).toBe(1);

  const staging = path.join(dir, "maurice-archive-x");
  fs.mkdirSync(staging);
  const orphan = path.join(dir, "old.tar.gz");
  fs.writeFileSync(orphan, "o");
  const old = new Date(Date.now() - 4 * 3600_000);
  fs.utimesSync(orphan, old, old);

  links.sweepExports(db, dir);
  expect(fs.existsSync(second)).toBe(true);   // waiting, named by a row
  expect(fs.existsSync(staging)).toBe(true);  // fresh: an export being written
  expect(fs.existsSync(orphan)).toBe(false);  // nobody's, and old
});

test("the admin password is under the login brake", async () => {
  const login = () => auth.request("/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": "10.9.9.9" },
    body: JSON.stringify({ username: MEMBER.username ?? "nobody", password: "wrong-password" }),
  });
  let last = 0;
  for (let i = 0; i < 11; i++) last = (await login()).status;
  expect(last).toBe(429);
});

test("a code the admin hands over lets one device in: spent, expired or withdrawn, it opens nothing", async () => {
  const { getInviteForUser, revokeInvite } = await import("../src/services/auth");
  db.run(`DELETE FROM sessions WHERE user_id = ?`, [KID]);
  const sessions = () => (db.query(`SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?`).get(KID) as { n: number }).n;

  // Spent by the first device; shown to the admin as waiting no longer.
  const { code } = createInviteCode(KID);
  expect(getInviteForUser(KID)?.code).toBe(code);
  expect((await enroll(code, "10.3.0.1", "tablet-1")).status).toBe(200);
  expect(getInviteForUser(KID)).toBeNull();
  expect((await enroll(code, "10.3.0.2", "tablet-2")).status).toBe(401);
  expect(sessions()).toBe(1);

  // A first redemption that names no device spends it for everyone.
  const anonymous = createInviteCode(KID).code;
  expect((await enroll(anonymous, "10.3.0.3")).status).toBe(200);
  expect((await enroll(anonymous, "10.3.0.4")).status).toBe(401);
  expect((await enroll(anonymous, "10.3.0.5", "tablet-3")).status).toBe(401);

  // Past its date, or withdrawn, or replaced by a newer one: refused.
  const stale = createInviteCode(KID, -1).code;
  expect((await enroll(stale, "10.3.0.6", "tablet-4")).status).toBe(401);
  const withdrawn = createInviteCode(KID).code;
  revokeInvite(KID);
  expect((await enroll(withdrawn, "10.3.0.7", "tablet-4")).status).toBe(401);
  const older = createInviteCode(KID).code;
  const newer = createInviteCode(KID).code;
  expect((await enroll(older, "10.3.0.8", "tablet-4")).status).toBe(401);
  expect((await enroll(newer, "10.3.0.9", "tablet-4")).status).toBe(200);
});

test("a code the operator keeps open lets several devices in until its date; no route opens one", async () => {
  const { setInviteCodeSeveralDevices, getInviteForUser } = await import("../src/services/auth");
  const { code } = createInviteCode(KID, 365);
  expect(setInviteCodeSeveralDevices(KID, true)).toBe(true);
  for (const [ip, device] of [["10.4.0.1", "review-phone"], ["10.4.0.2", "review-tablet"], ["10.4.0.3", undefined], ["10.4.0.4", "review-phone"]] as const) {
    expect((await enroll(code, ip, device)).status).toBe(200);
  }
  // Still shown to the administrator, who can withdraw it.
  expect(getInviteForUser(KID)?.code).toBe(code);

  // Closed again, it is an ordinary code: one device, then nobody else.
  expect(setInviteCodeSeveralDevices(KID, false)).toBe(true);
  expect((await enroll(code, "10.4.0.5", "review-mac")).status).toBe(200);
  expect((await enroll(code, "10.4.0.6", "review-watch")).status).toBe(401);

  // A code made anew starts closed, whatever the one before it was; past its date, open or not, it is refused.
  setInviteCodeSeveralDevices(KID, true);
  const fresh = createInviteCode(KID).code;
  expect((await enroll(fresh, "10.4.0.7", "a")).status).toBe(200);
  expect((await enroll(fresh, "10.4.0.8", "b")).status).toBe(401);
  const stale = createInviteCode(KID, -1).code;
  setInviteCodeSeveralDevices(KID, true);
  expect((await enroll(stale, "10.4.0.9", "c")).status).toBe(401);

  // Nothing a client sends opens a code: the routes that make one know no such field.
  const h = { Authorization: `Bearer ${createSession(MEMBER.id).token}`, "Content-Type": "application/json" };
  const made = await users.request(`/${KID}/invite`, { method: "POST", headers: h, body: JSON.stringify({ purpose: "member_request", several_devices: 1, multi: true }) });
  expect(made.status).toBeLessThan(300);
  const byRoute = ((await made.json()) as { code: string }).code;
  expect((await enroll(byRoute, "10.4.0.10", "d")).status).toBe(200);
  expect((await enroll(byRoute, "10.4.0.11", "e")).status).toBe(401);
  expect(setInviteCodeSeveralDevices("nobody-here", true)).toBe(false);
});
