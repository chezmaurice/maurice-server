import db from "../db";
import { getUser } from "./users";
import { listModels, availableModels, configuredProviders, toModelInfo, getModel, householdDefaultModel, type ModelInfo } from "./models";
import { RECOMMENDED_DEFAULT } from "./recommendedModel";

// Which models a member may use. One rule for everyone, admin or not, since
// 22 November 2026: the household's default, the models the admin offers to
// the whole household (household_offered_models, set from the app or the
// console), and those granted to this member alone (user_model_access, the
// console's grid). A household that offers nothing has one model, and its
// members are shown no choice.
//
// Until then an admin could use every model with a key — a dozen on a hosted
// household, shown to the very person who had just signed up.

/** The models the admin offers to every member, beside the default. */
export function offeredModelIds(): string[] {
  return (
    db.query(`SELECT model_id FROM household_offered_models`).all() as Array<{ model_id: string }>
  ).map((r) => r.model_id);
}

/** Replace the household's offer. The default needs no row: it is always in. */
export function setOfferedModels(modelIds: string[]): void {
  const valid = new Set(listModels().map((m) => m.id));
  const def = householdDefaultModel();
  db.transaction(() => {
    db.run(`DELETE FROM household_offered_models`);
    for (const id of new Set(modelIds)) {
      if (valid.has(id) && id !== def) db.run(`INSERT OR IGNORE INTO household_offered_models (model_id) VALUES (?)`, [id]);
    }
  })();
}

/** The models granted to this member alone (the console's grid). */
function grantedModelIds(userId: string): string[] {
  return (
    db
      .query(`SELECT model_id FROM user_model_access WHERE user_id = ?`)
      .all(userId) as Array<{ model_id: string }>
  ).map((r) => r.model_id);
}

/** The model everyone has. The household's default — or, when that names a
 *  model the roster no longer holds, or one of a provider the household has
 *  no key for while it has another's, a cloud model it can call (the
 *  recommended one by preference), so that a stale or never-made setting
 *  leaves nobody without a model. The setting itself is not rewritten: a
 *  household that later gets the key of its default's provider is back on it.
 *  The second case is a household set up by hand whose default stayed the
 *  factory one (17 December 2026): its members were refused every turn, in
 *  the name of a provider nobody there had ever chosen. */
export function everyonesModel(): string | null {
  const def = householdDefaultModel();
  const rec = getModel(def);
  if (rec && configuredProviders().has(rec.provider)) return def;
  const callable = availableModels();
  const cloud = callable.find((x) => x.id === RECOMMENDED_DEFAULT) ?? callable.find((x) => x.tier === "cloud");
  if (cloud) return cloud.id;
  // Nothing else to call: the default as it is set, whatever it needs.
  if (rec) return def;
  const pick = callable[0];
  if (pick) return pick.id;
  const all = listModels();
  return (all.find((x) => x.tier === "cloud") ?? all[0])?.id ?? null;
}

/** Model ids a member may use: the default, the household's offer, their own grants. */
export function allowedModelIds(userId: string): string[] {
  if (!getUser(userId)) return [];
  const ids = new Set([everyonesModel(), ...offeredModelIds(), ...grantedModelIds(userId)]);
  return [...ids].filter((id): id is string => !!id && !!getModel(id));
}

export function canUse(userId: string, modelId: string): boolean {
  return allowedModelIds(userId).includes(modelId);
}

/** Replace the models granted to one member alone. */
export function replaceAccess(userId: string, modelIds: string[]): void {
  db.run(`DELETE FROM user_model_access WHERE user_id = ?`, [userId]);
  const valid = new Set(listModels().map((m) => m.id));
  for (const id of [...new Set(modelIds)]) {
    if (valid.has(id)) {
      db.run(`INSERT OR IGNORE INTO user_model_access (user_id, model_id) VALUES (?, ?)`, [userId, id]);
    }
  }
}

/** A member's stored rows for models outside `shown` — the ones the admin grid
 *  leaves out because their provider has no key. The grid saves by replacing a
 *  member's whole list, so these have to be carried over: a key taken out for
 *  an afternoon must not quietly wipe who was allowed those models. */
export function accessOutside(userId: string, shown: Set<string>): string[] {
  return (
    db
      .query(`SELECT model_id FROM user_model_access WHERE user_id = ?`)
      .all(userId) as Array<{ model_id: string }>
  )
    .map((r) => r.model_id)
    .filter((id) => !shown.has(id));
}

export function setAccess(userId: string, modelId: string, on: boolean): void {
  if (on) {
    db.run(`INSERT OR IGNORE INTO user_model_access (user_id, model_id) VALUES (?, ?)`, [userId, modelId]);
  } else {
    db.run(`DELETE FROM user_model_access WHERE user_id = ? AND model_id = ?`, [userId, modelId]);
  }
}

// ── Everyday Maurice: the per-member preferred model ────────────────────────
// The everyday (unspecialized) Maurice has no DB row, so its "model" lives on the
// member. Each member may run a different LLM for it; null = household default.

/** A member's stored everyday-model preference (null if unset or now-unknown). */
export function getEverydayModel(userId: string): string | null {
  const row = db
    .query(`SELECT everyday_model FROM users WHERE id = ?`)
    .get(userId) as { everyday_model: string | null } | undefined;
  const m = row?.everyday_model;
  return m && getModel(m) ? m : null;
}

/** The model the everyday Maurice actually uses for this member (preference, else
 *  household default). */
export function everydayModelFor(userId: string): string {
  return getEverydayModel(userId) ?? householdDefaultModel();
}

/** Set (or clear with null) a member's everyday model. Must be usable by them. */
export function setEverydayModel(userId: string, modelId: string | null): boolean {
  if (modelId !== null && !canUse(userId, modelId)) return false;
  db.run(`UPDATE users SET everyday_model = ? WHERE id = ?`, [modelId, userId]);
  return true;
}

/** A new member needs no row: the household's default is everyone's. Kept
 *  for its callers, which once seeded the grid with it. */
export function seedDefaultAccess(_userId: string): void {}

/** member id → the models granted to them alone (the console's grid). */
export function grantMatrix(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const users = db.query(`SELECT id FROM users`).all() as Array<{ id: string }>;
  for (const u of users) out[u.id] = grantedModelIds(u.id);
  return out;
}

/** member id → allowed model ids (default, offer and grants together). */
export function accessMatrix(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const users = db.query(`SELECT id FROM users`).all() as Array<{ id: string }>;
  for (const u of users) out[u.id] = allowedModelIds(u.id);
  return out;
}

/** model id → number of members who may use it. */
export function accessCounts(): Record<string, number> {
  const matrix = accessMatrix();
  const counts: Record<string, number> = {};
  for (const m of listModels()) counts[m.id] = 0;
  for (const ids of Object.values(matrix)) {
    for (const id of ids) if (id in counts) counts[id] = (counts[id] ?? 0) + 1;
  }
  return counts;
}

/** The roster a member may use, as ModelInfo (for /api/models). */
export function availableModelsForUser(userId: string): ModelInfo[] {
  const allowed = new Set(allowedModelIds(userId));
  const def = householdDefaultModel();
  return availableModels()
    .filter((m) => allowed.has(m.id))
    .map((m) => ({ ...m, is_default: m.id === def }));
}

/** Pick a usable model for a turn: the preferred one if allowed, else the
 *  household default if allowed, else the member's best available (prefer the
 *  default's tier, then any). Returns null if the member has no models. */
export function resolveUsableModel(userId: string, preferred: string | null | undefined, fallback: string): string | null {
  if (preferred && getModel(preferred) && canUse(userId, preferred)) return preferred;
  if (getModel(fallback) && canUse(userId, fallback)) return fallback;
  const allowed = allowedModelIds(userId).filter((id) => getModel(id));
  if (allowed.length === 0) return null;
  // Prefer a cloud model if any (closest to the usual default), else first.
  const cloud = allowed.find((id) => getModel(id)?.tier === "cloud");
  return cloud ?? allowed[0] ?? null;
}
