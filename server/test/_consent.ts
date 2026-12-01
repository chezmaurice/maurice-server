/**
 * A recorded yes for the suites whose subject is not consent. The server sends
 * nothing of a member to an outside provider without one (services/aiConsent.ts),
 * so a fixture member who is to reach a provider must have said yes — to every
 * provider the suite's models name, read when the hook runs.
 */
import { beforeEach } from "bun:test";
import db from "../src/db";
import { setConsent } from "../src/services/aiConsent";

const ALWAYS = ["scaleway", "anthropic", "openai", "mistral", "gemini", "zai", "claude-code", "fal", "staan", "tavily", "test"];

export function agree(...members: string[]): void {
  const named = (db.query(`SELECT DISTINCT provider FROM models WHERE provider IS NOT NULL`).all() as { provider: string }[]).map((r) => r.provider);
  for (const id of members) {
    if (!db.query(`SELECT 1 FROM users WHERE id = ?`).get(id)) continue;
    setConsent(id, "accepted", [...ALWAYS, ...named]);
  }
}

/** Before each test of the calling suite, these members have said yes. */
export function membersAgree(...members: string[]): void {
  beforeEach(() => agree(...members));
}
