#!/usr/bin/env bun
/**
 * Keep a member's current invite code open to several devices, or close it.
 *
 *   bun server/scripts/invite-code-devices.ts <username> several|one
 *
 * A code an administrator hands over lets one device in (services/auth.ts).
 * One account needs otherwise: the one an app-store reviewer signs into, on a
 * phone, a tablet and a computer, with the single code written on the review
 * form, at every submission. The operator marks that code here, on the
 * household's machine; no route does, and a code made anew starts closed.
 * Answers one line of JSON.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { getMauriceDbPath } from "../lib/appDir";

function answer(o: Record<string, unknown>, code = 0): never {
  console.log(JSON.stringify(o));
  process.exit(code);
}

const [username, mode] = process.argv.slice(2);
if (!username || (mode !== "several" && mode !== "one")) answer({ ok: false, error: "usage: invite-code-devices.ts <username> several|one" }, 2);

const file = getMauriceDbPath();
if (!existsSync(file)) answer({ ok: false, error: "no database here" }, 1);
const db = new Database(file);
const user = db.query(`SELECT id FROM users WHERE username = ?`).get(username!) as { id: string } | null;
if (!user) answer({ ok: false, error: "unknown member" }, 1);
const done = db.run(`UPDATE invite_codes SET several_devices = ? WHERE user_id = ?`, [mode === "several" ? 1 : 0, user!.id]);
if (!done.changes) answer({ ok: false, error: "this member has no invite code" }, 1);
const row = db.query(`SELECT expires_at, used_at, several_devices FROM invite_codes WHERE user_id = ?`).get(user!.id) as Record<string, unknown>;
answer({ ok: true, username, devices: mode, expires_at: row.expires_at, used: row.used_at != null });
