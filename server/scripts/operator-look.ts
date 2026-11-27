#!/usr/bin/env bun
/**
 * The operator is about to look into this household: say so first.
 *
 *   bun server/scripts/operator-look.ts logs|data --reason "<why>" [--member <username>]
 *
 * Writes the line of the register of interventions (services/accountEvents.ts)
 * that each member concerned reads under Settings → My data: `logs` — the
 * household's logs (routes, errors, timings; not what was said) — or `data` —
 * its database or gardens (what was said and written). With --member, the one
 * who asked for the look; without, everyone in the household.
 *
 * ops/household-look.sh runs it in the household's container before it opens
 * anything, and opens nothing when it fails. Answers one line of JSON.
 *
 * A declaration, not a lock: whoever holds the machine can read without it.
 * The rule is that we do not.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { getMauriceDbPath } from "../lib/appDir";
import { recordOperatorLook } from "../src/services/accountEvents";

function answer(o: Record<string, unknown>, code = 0): never {
  console.log(JSON.stringify(o));
  process.exit(code);
}

const args = process.argv.slice(2);
const what = args[0];
const opt = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
if (what !== "logs" && what !== "data") answer({ ok: false, error: "usage: operator-look.ts logs|data --reason \"<why>\" [--member <username>]" }, 2);
const reason = opt("--reason");
if (!reason?.trim()) answer({ ok: false, error: "--reason is required: the member reads it" }, 2);

const dbPath = getMauriceDbPath();
if (!existsSync(dbPath)) answer({ ok: false, error: `no maurice.db at ${dbPath}` }, 1);
const db = new Database(dbPath);
try {
  db.run("PRAGMA busy_timeout = 10000");
  const told = recordOperatorLook(db, what === "logs" ? "operator_logs" : "operator_data", reason!, opt("--member"));
  answer({ ok: true, kind: what, told });
} catch (e: any) {
  answer({ ok: false, error: e?.message ?? String(e) }, 1);
} finally {
  db.close();
}
