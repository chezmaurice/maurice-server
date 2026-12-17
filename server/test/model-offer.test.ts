// One model for everyone (22 November 2026): a member, admin or not, uses the
// household's default; the admin may offer others to the whole household, or
// grant one to a single member. A household that offers nothing shows no
// choice to anyone.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const db = (await import("../src/db")).default;
const adminRoutes = (await import("../src/routes/admin")).default;
const { createSession } = await import("../src/services/auth");
const { allowedModelIds, availableModelsForUser, canUse, everyonesModel, offeredModelIds, resolveUsableModel, setAccess, setEverydayModel, setOfferedModels } =
  await import("../src/services/modelAccess");
const { RECOMMENDED_DEFAULT, FORMER_DEFAULTS } = await import("../src/services/recommendedModel");

const ADMIN = "offer-admin";
const ANNA = "offer-anna";
const BEN = "offer-ben";
const DEFAULT = RECOMMENDED_DEFAULT;
const OTHER = "qwen3.6-35b-a3b";
const THIRD = "gpt-oss-120b";
let saved: any;
let adminAuth = "";
let annaAuth = "";

beforeAll(() => {
  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
  saved = db.query(`SELECT default_model, scaleway_api_key FROM households WHERE id = 'default'`).get();
  db.run(`UPDATE households SET default_model = ?, scaleway_api_key = 'k-scw' WHERE id = 'default'`, [DEFAULT]);
  db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, 'Admin', 'admin')`, [ADMIN, ADMIN]);
  db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, 'Anna', 'standard')`, [ANNA, ANNA]);
  db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, 'Ben', 'standard')`, [BEN, BEN]);
  setOfferedModels([]);
  adminAuth = `Bearer ${createSession(ADMIN).token}`;
  annaAuth = `Bearer ${createSession(ANNA).token}`;
});

afterAll(() => {
  setOfferedModels([]);
  for (const u of [ADMIN, ANNA, BEN]) db.run(`DELETE FROM user_model_access WHERE user_id = ?`, [u]);
  db.run(`UPDATE households SET default_model = ?, scaleway_api_key = ? WHERE id = 'default'`, [saved.default_model, saved.scaleway_api_key]);
});

const admin = (p: string, init: RequestInit = {}, auth = adminAuth) =>
  adminRoutes.request(p, { ...init, headers: { Authorization: auth, "Content-Type": "application/json" } });

test("a household that offers nothing has one model — for its admin too", () => {
  expect(allowedModelIds(ADMIN)).toEqual([DEFAULT]);
  expect(allowedModelIds(ANNA)).toEqual([DEFAULT]);
  expect(availableModelsForUser(ADMIN).map((m) => m.id)).toEqual([DEFAULT]);
  expect(canUse(ADMIN, OTHER)).toBe(false);
  // Nobody can choose for themselves a model that was not offered.
  expect(setEverydayModel(ADMIN, OTHER)).toBe(false);
});

test("a model the admin offers is everyone's, beside the default", () => {
  setOfferedModels([OTHER, DEFAULT, "no-such-model"]);
  // The default needs no row, and an unknown id is not stored.
  expect(offeredModelIds()).toEqual([OTHER]);
  for (const u of [ADMIN, ANNA, BEN]) expect(allowedModelIds(u).sort()).toEqual([DEFAULT, OTHER].sort());
  expect(setEverydayModel(ANNA, OTHER)).toBe(true);
  // Withdrawn, a member who had chosen it answers with the default again.
  setOfferedModels([]);
  expect(allowedModelIds(ANNA)).toEqual([DEFAULT]);
  expect(resolveUsableModel(ANNA, OTHER, DEFAULT)).toBe(DEFAULT);
  setEverydayModel(ANNA, null);
});

test("a model granted to one member is theirs alone, and an admin can be granted one", () => {
  setAccess(BEN, THIRD, true);
  setAccess(ADMIN, OTHER, true);
  expect(allowedModelIds(BEN).sort()).toEqual([DEFAULT, THIRD].sort());
  expect(allowedModelIds(ADMIN).sort()).toEqual([DEFAULT, OTHER].sort());
  expect(allowedModelIds(ANNA)).toEqual([DEFAULT]);
  setAccess(BEN, THIRD, false);
  setAccess(ADMIN, OTHER, false);
});

test("a default the roster no longer holds leaves nobody without a model", () => {
  db.run(`UPDATE households SET default_model = 'a-model-long-gone' WHERE id = 'default'`);
  const stand = everyonesModel();
  expect(stand).toBeTruthy();
  expect(allowedModelIds(ANNA)).toEqual([stand!]);
  expect(resolveUsableModel(ANNA, null, "a-model-long-gone")).toBe(stand);
  db.run(`UPDATE households SET default_model = ? WHERE id = 'default'`, [DEFAULT]);
});

test("the admin reads and sets the offer from the app; a member cannot", async () => {
  const got = await (await admin("/models")).json();
  expect(got.default_model).toBe(DEFAULT);
  expect(got.recommended_model).toBe(RECOMMENDED_DEFAULT);
  // Every model the household can call, not only the ones offered.
  expect(got.models.length).toBeGreaterThan(2);
  expect(got.models.find((m: any) => m.id === DEFAULT)).toMatchObject({ is_default: true, offered: false });
  expect(got.models.every((m: any) => m.offered === false || m.id !== DEFAULT)).toBe(true);

  const put = await admin("/models/offered", { method: "PUT", body: JSON.stringify({ model_ids: [OTHER] }) });
  expect(put.status).toBe(200);
  expect((await put.json()).models.find((m: any) => m.id === OTHER).offered).toBe(true);
  expect(allowedModelIds(ANNA).sort()).toEqual([DEFAULT, OTHER].sort());

  // A model the household cannot call, or a body that is not a list: refused, nothing changed.
  expect((await admin("/models/offered", { method: "PUT", body: JSON.stringify({ model_ids: ["no-such-model"] }) })).status).toBe(400);
  expect((await admin("/models/offered", { method: "PUT", body: JSON.stringify({ model_ids: "all" }) })).status).toBe(400);
  expect(offeredModelIds()).toEqual([OTHER]);

  expect((await admin("/models", {}, annaAuth)).status).toBe(403);
  expect((await admin("/models/offered", { method: "PUT", body: JSON.stringify({ model_ids: [] }) }, annaAuth)).status).toBe(403);

  expect((await admin("/models/offered", { method: "PUT", body: JSON.stringify({ model_ids: [] }) })).status).toBe(200);
  expect(allowedModelIds(ANNA)).toEqual([DEFAULT]);
});

test("the admin grants a model to some members only, from the app", async () => {
  const got = await (await admin("/models")).json();
  expect(got.members.map((m: any) => m.id)).toEqual(expect.arrayContaining([ADMIN, ANNA, BEN]));
  expect(got.models.find((m: any) => m.id === THIRD).granted_to).toEqual([]);

  // To the admin and Ben alone: Anna does not get it.
  const put = await admin(`/models/${THIRD}/members`, { method: "PUT", body: JSON.stringify({ member_ids: [ADMIN, BEN] }) });
  expect(put.status).toBe(200);
  expect((await put.json()).models.find((m: any) => m.id === THIRD).granted_to.sort()).toEqual([ADMIN, BEN].sort());
  expect(canUse(ADMIN, THIRD)).toBe(true);
  expect(canUse(BEN, THIRD)).toBe(true);
  expect(canUse(ANNA, THIRD)).toBe(false);

  // Ben's other grants are his to keep when this one is taken back.
  setAccess(BEN, OTHER, true);
  await admin(`/models/${THIRD}/members`, { method: "PUT", body: JSON.stringify({ member_ids: [ADMIN] }) });
  expect(canUse(BEN, THIRD)).toBe(false);
  expect(canUse(BEN, OTHER)).toBe(true);

  // An unknown model or member, a body that is not a list, a member asking: refused.
  expect((await admin(`/models/no-such-model/members`, { method: "PUT", body: JSON.stringify({ member_ids: [] }) })).status).toBe(400);
  expect((await admin(`/models/${THIRD}/members`, { method: "PUT", body: JSON.stringify({ member_ids: ["nobody"] }) })).status).toBe(400);
  expect((await admin(`/models/${THIRD}/members`, { method: "PUT", body: JSON.stringify({ member_ids: "all" }) })).status).toBe(400);
  expect((await admin(`/models/${THIRD}/members`, { method: "PUT", body: JSON.stringify({ member_ids: [ANNA] }) }, annaAuth)).status).toBe(403);
  expect(canUse(ANNA, THIRD)).toBe(false);

  setAccess(ADMIN, THIRD, false);
  setAccess(BEN, OTHER, false);
});

// The migration runs when src/db.ts is first imported, once per process, so
// the household is opened by a child process on a database of its own.
const DB_MODULE = path.join(import.meta.dir, "../src/db.ts");
function start(dir: string): void {
  const run = Bun.spawnSync(["bun", "-e", `await import(${JSON.stringify(DB_MODULE)})`], {
    env: { ...process.env, MAURICE_DATA_DIR: dir, MAURICE_TEST_DATA_DIR: dir },
    stderr: "pipe",
  });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
}

test("an existing household comes back to the default once, and keeps what its admin granted", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maurice-single-"));
  try {
    start(dir);
    const file = path.join(dir, "maurice.db");
    let d = new Database(file);
    // The household as it stood before: a member who had picked another model
    // for herself, with the default's row seeded in the grid beside a model
    // her admin had granted her; a domain that names a former default.
    d.run(`UPDATE households SET single_model_gen = 0, default_model = ? WHERE id = 'default'`, [DEFAULT]);
    d.run(`INSERT INTO users (id, username, display_name, role) VALUES ('u-lea', 'lea', 'Léa', 'standard')`);
    d.run(`UPDATE users SET everyday_model = ? WHERE id = 'u-lea'`, [OTHER]);
    for (const id of [DEFAULT, FORMER_DEFAULTS[0]!, THIRD]) d.run(`INSERT INTO user_model_access (user_id, model_id) VALUES ('u-lea', ?)`, [id]);
    d.run(`INSERT INTO maurices (id, name, model) VALUES ('m-old', 'Old', ?)`, [FORMER_DEFAULTS[0]!]);
    d.close();

    start(dir);
    d = new Database(file);
    expect((d.query(`SELECT everyday_model FROM users WHERE id = 'u-lea'`).get() as any).everyday_model).toBeNull();
    expect((d.query(`SELECT model_id FROM user_model_access WHERE user_id = 'u-lea'`).all() as any[]).map((r) => r.model_id)).toEqual([THIRD]);
    expect((d.query(`SELECT model FROM maurices WHERE id = 'm-old'`).get() as any).model).toBe(RECOMMENDED_DEFAULT);
    // Once: a choice made afterwards, among what is offered, is left alone.
    d.run(`UPDATE users SET everyday_model = ? WHERE id = 'u-lea'`, [THIRD]);
    d.close();
    start(dir);
    d = new Database(file);
    expect((d.query(`SELECT everyday_model FROM users WHERE id = 'u-lea'`).get() as any).everyday_model).toBe(THIRD);
    d.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const getModelProvider = (id: string) => (db.query(`SELECT provider FROM models WHERE id = ?`).get(id) as { provider: string } | null)?.provider;

test("a default the household has no key for does not stand in anyone's way while another provider can be called", async () => {
  const before = db.query(`SELECT default_model, api_key, scaleway_api_key FROM households WHERE id = 'default'`).get() as any;
  setOfferedModels([]);
  for (const u of [ADMIN, ANNA, BEN]) db.run(`DELETE FROM user_model_access WHERE user_id = ?`, [u]);
  try {
    // Set up by hand: the factory default, a key for another provider only.
    db.run(`UPDATE households SET default_model = 'claude-sonnet-5-5', api_key = NULL, scaleway_api_key = 'k-scw' WHERE id = 'default'`);
    expect(everyonesModel()).toBe(RECOMMENDED_DEFAULT);
    expect(allowedModelIds(ANNA)).toEqual([RECOMMENDED_DEFAULT]);
    expect(resolveUsableModel(ANNA, null, "claude-sonnet-5-5")).toBe(RECOMMENDED_DEFAULT);
    // Background work follows: no pin, no ancillary model of its own to call.
    const ancillaryBefore = (db.query(`SELECT ancillary_model FROM households WHERE id = 'default'`).get() as any).ancillary_model;
    const pins = db.query(`SELECT * FROM ancillary_models`).all() as any[];
    db.run(`DELETE FROM ancillary_models`);
    db.run(`UPDATE households SET ancillary_model = 'no-such-model' WHERE id = 'default'`);
    try {
      const { ancillaryModel } = await import("../src/services/ancillary");
      expect(getModelProvider(ancillaryModel("conversation_summary"))).toBe("scaleway");
    } finally {
      db.run(`UPDATE households SET ancillary_model = ? WHERE id = 'default'`, [ancillaryBefore]);
      for (const p of pins) db.run(`INSERT OR REPLACE INTO ancillary_models (invocation, model_id, updated_at, source) VALUES (?, ?, ?, ?)`, [p.invocation, p.model_id, p.updated_at, p.source]);
    }
    // The setting is not rewritten: with its provider's key, the default is the default again.
    db.run(`UPDATE households SET api_key = 'k-ant' WHERE id = 'default'`);
    expect(everyonesModel()).toBe("claude-sonnet-5-5");
    expect(resolveUsableModel(ANNA, null, "claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
    // No key at all: nothing better to offer, the default stays what it says.
    db.run(`UPDATE households SET api_key = NULL, scaleway_api_key = NULL WHERE id = 'default'`);
    expect(everyonesModel()).toBe("claude-sonnet-5-5");
  } finally {
    db.run(`UPDATE households SET default_model = ?, api_key = ?, scaleway_api_key = ? WHERE id = 'default'`, [before.default_model, before.api_key, before.scaleway_api_key]);
  }
});
