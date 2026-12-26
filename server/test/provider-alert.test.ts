// A provider that refuses to work unpaid: recognised, and told to the admins once.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

process.env.MAURICE_DATA_DIR ||= mkdtempSync(path.join(tmpdir(), "maurice-alert-"));
const db = (await import("../src/db")).default;
const { billingErrorKind } = await import("../src/services/openaiChat");
const { forgetTold, tellAdmins } = await import("../src/services/providerAlert");

const cap = process.env.MAURICE_SPEND_CAP_USD;
const clean = () => db.run(`DELETE FROM users WHERE id IN ('pa-admin', 'pa-ben')`);
beforeEach(() => {
  forgetTold(); clean(); delete process.env.MAURICE_SPEND_CAP_USD;
  db.run(`INSERT INTO users (id, username, display_name, role) VALUES ('pa-admin', 'pa-admin', 'A', 'admin'), ('pa-ben', 'pa-ben', 'B', 'standard')`);
  db.run(`INSERT OR REPLACE INTO user_preferences (user_id, locale) VALUES ('pa-admin', 'fr')`);
});
afterEach(() => { clean(); if (cap === undefined) delete process.env.MAURICE_SPEND_CAP_USD; else process.env.MAURICE_SPEND_CAP_USD = cap; });

test("Lyceum's suspension is an empty account", () => {
  expect(billingErrorKind('Provider error 402: {"error":{"message":"This organization is suspended due to a negative balance. Please top up credits.","type":"payment_required_error","param":null}}')).toBe("out_of_credits");
});

test("the admins are told once per provider, in their language; the members are not", () => {
  const sent: any[] = [];
  const push = (async (to: string, p: any) => { sent.push({ to, ...p }); }) as any;
  for (let i = 0; i < 3; i++) tellAdmins("lyceum", push);
  const ours = sent.filter((s) => s.to.startsWith("pa-"));
  expect(ours).toHaveLength(1);
  expect(ours[0]).toMatchObject({ to: "pa-admin", title: "Lyceum Technology ne répond plus" });
  tellAdmins("mistral", push);
  expect(sent.filter((s) => s.to === "pa-admin")).toHaveLength(2);
});

test("a hosted household's account is not its admin's", () => {
  process.env.MAURICE_SPEND_CAP_USD = "5";
  let n = 0;
  tellAdmins("lyceum", (async () => { n++; }) as any);
  expect(n).toBe(0);
});

test("a side task's answer is bounded, whatever the model falls into", async () => {
  const { ancillaryComplete } = await import("../src/services/ancillary");
  db.run(`UPDATE households SET scaleway_api_key = 'k-scw' WHERE id = 'default'`);
  const realFetch = globalThis.fetch, bodies: any[] = [];
  globalThis.fetch = (async (_: any, init: any) => { bodies.push(JSON.parse(init.body)); return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'); }) as any;
  try {
    await ancillaryComplete({ invocation: "topic_tags", memberId: null, model: "mistral-small-3.2-24b-instruct-2506", prompt: "x", maxTokens: 900 });
  } finally { globalThis.fetch = realFetch; }
  expect(bodies[0].max_tokens).toBe(8900);
});
