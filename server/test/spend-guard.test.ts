// Work done aside that suddenly costs too much is stopped, and the admins told.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

process.env.MAURICE_DATA_DIR ||= mkdtempSync(path.join(tmpdir(), "maurice-guard-"));
const db = (await import("../src/db")).default;
const G = await import("../src/services/spendGuard");
const { ancillaryComplete } = await import("../src/services/ancillary");

const NAMES = ["topic_tags", "mail_write"];
const clean = () => { NAMES.forEach(G.lift); db.run(`DELETE FROM users WHERE id = 'sg-admin'`); };
beforeEach(() => { clean(); db.run(`INSERT INTO users (id, username, display_name, role) VALUES ('sg-admin', 'sg-admin', 'A', 'admin')`); });
afterEach(clean);
const HOUR = 3600_000, T0 = 1_800_000_000_000;

test("past two euros within an hour it is suspended, told once, and refused before anything is sent", async () => {
  let told = 0;
  const push = (async (to: string) => { if (to === "sg-admin") told++; }) as any;
  G.countAside("topic_tags", 1.26, T0, push);
  expect(G.suspended("topic_tags")).toBe(false);
  G.countAside("topic_tags", 1.26, T0 + 60_000, push);
  G.countAside("topic_tags", 5, T0 + 70_000, push);
  expect([G.suspended("topic_tags"), told]).toEqual([true, 1]);
  await expect(ancillaryComplete({ invocation: "topic_tags", memberId: null, prompt: "x", maxTokens: 10 })).rejects.toMatchObject({ kind: "overspending", status: 503 });
  G.lift("topic_tags");
  expect(G.suspended("topic_tags")).toBe(false);
});

test("the same spread over hours is not; reading a mailbox may cost more; a suspension ends after a day", () => {
  for (let i = 0; i < 5; i++) G.countAside("topic_tags", 1.26, T0 + i * HOUR);
  G.countAside("mail_write", 5, T0);
  expect(NAMES.map(G.suspended)).toEqual([false, false]);
  db.run(`INSERT INTO spend_suspensions (invocation, at) VALUES ('topic_tags', datetime('now', '-25 hours'))`);
  expect(G.suspended("topic_tags")).toBe(false);
});
