/**
 * The household's key (services/householdKey.ts): made once, kept in
 * maurice.db so it travels in every archive — the hosted one included — and
 * able to sign a device's nonce that only its own public half verifies, for
 * the household's own address and no other (INV-CLIENT-05: a proof passed on by
 * another server moves no device).
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

const db = (await import("../src/db")).default;
const { householdPublicKey, householdOrigin, proveHousehold, verifyHouseholdProof, resetHouseholdKeyCache, NONCE_RE } = await import("../src/services/householdKey");
const { withoutCredentials } = await import("../src/services/archive");

const savedHost = process.env.MAURICE_PUBLIC_HOST;

beforeAll(() => {
  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
  process.env.MAURICE_PUBLIC_HOST = "foyer.test";
});

afterAll(() => {
  if (savedHost === undefined) delete process.env.MAURICE_PUBLIC_HOST;
  else process.env.MAURICE_PUBLIC_HOST = savedHost;
});

const HOME = "https://foyer.test";

const NONCE = "aBcD1234_efGH-5678ijkl";

test("the key is made once and kept: a fresh process reads the same one", () => {
  const first = householdPublicKey();
  expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32 raw bytes
  resetHouseholdKeyCache();
  expect(householdPublicKey()).toBe(first);
  const row = db.query(`SELECT identity_key FROM households WHERE id = 'default'`).get() as any;
  expect(row.identity_key).toContain("PRIVATE KEY");
});

test("a proof verifies against the household's key, and nothing else does", () => {
  const key = householdPublicKey();
  const { proof, origin } = proveHousehold(NONCE)!;
  expect(origin).toBe(HOME);
  expect(verifyHouseholdProof(key, NONCE, HOME, proof)).toBe(true);
  expect(verifyHouseholdProof(key, NONCE + "x", HOME, proof)).toBe(false);
  // Altered at its start: the last byte of an Ed25519 signature is often zero,
  // so rewriting the end leaves it unchanged one time in sixteen.
  expect(verifyHouseholdProof(key, NONCE, HOME, (proof[0] === "A" ? "B" : "A") + proof.slice(1))).toBe(false);
  const stranger = "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo"; // RFC 8032 test key 1
  expect(verifyHouseholdProof(stranger, NONCE, HOME, proof)).toBe(false);
  expect(verifyHouseholdProof("not a key", NONCE, HOME, proof)).toBe(false);
});

test("a proof is for the household's address: it verifies for no other", () => {
  const key = householdPublicKey();
  const { proof } = proveHousehold(NONCE)!;
  for (const other of ["https://relais.test", "https://foyer.test.relais.test", "https://foyer.test:8443", "http://foyer.test", "https://FOYER.test", ""]) {
    expect(verifyHouseholdProof(key, NONCE, other, proof)).toBe(false);
  }
  // Nor does a nonce chosen to look like "nonce, newline, another address" help: a nonce has no newline (NONCE_RE).
  expect(NONCE_RE.test(`${NONCE}\nhttps://relais.test`)).toBe(false);
});

test("the address signed is the configured one, and without one nothing is signed", () => {
  const set = (v: string | undefined) => { if (v === undefined) delete process.env.MAURICE_PUBLIC_HOST; else process.env.MAURICE_PUBLIC_HOST = v; };
  try {
    for (const [value, origin] of [["Foyer.Test", HOME], ["https://foyer.test/", HOME], [" foyer.test ", HOME], ["foyer.test:8443", "https://foyer.test:8443"]] as const) {
      set(value);
      expect(householdOrigin()).toBe(origin);
    }
    for (const none of [undefined, "", "localhost", "localhost:3001", "foyer.test/path", "a b"]) {
      set(none);
      expect(householdOrigin()).toBeNull();
      expect(proveHousehold(NONCE)).toBeNull();
    }
  } finally {
    set("foyer.test");
  }
});

/**
 * The device's side, as the apps do it (HouseholdMove.swift, HouseholdMove.kt):
 * ask `target` to sign a fresh nonce, and follow only if the answer carries the
 * pinned key, names `target` itself as the address signed, and the signature
 * checks for that address.
 */
async function deviceFollows(target: string, pinned: string, net: (url: string) => Promise<Response>): Promise<boolean> {
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
  const res = await net(`${target}/api/health?proof=${nonce}`);
  if (res.status !== 200) return false;
  const h = (await res.json()) as { identity_key?: string; proof?: string; proof_origin?: string };
  if (h.identity_key !== pinned || !h.proof || h.proof_origin !== new URL(target).origin) return false;
  return verifyHouseholdProof(pinned, nonce, new URL(target).origin, h.proof);
}

/** What `/api/health` answers for the household (index.ts). */
function health(url: string): Response {
  const nonce = new URL(url).searchParams.get("proof");
  const proved = nonce && NONCE_RE.test(nonce) ? proveHousehold(nonce) : null;
  return Response.json({ status: "ok", identity_key: householdPublicKey(), ...(proved ? { proof: proved.proof, proof_origin: proved.origin } : {}) });
}

test("a device follows the household to its address, not to a server that passes the question on", async () => {
  const pinned = householdPublicKey();
  const rewrites: Record<string, (body: any) => any> = {
    "https://relais.test": (b) => b, // the household's answer, as is
    "https://relais-qui-se-nomme.test": (b) => ({ ...b, proof_origin: "https://relais-qui-se-nomme.test" }),
    "https://relais-sans-adresse.test": ({ proof_origin: _drop, ...b }) => b,
  };
  const net = async (url: string): Promise<Response> => {
    const origin = new URL(url).origin;
    if (origin === HOME) return health(url);
    const rewrite = rewrites[origin];
    if (!rewrite) throw new Error("no such host");
    // The relay asks the real household, the way anyone can, and answers with what it got.
    const answer = await (await net(HOME + new URL(url).pathname + new URL(url).search)).json();
    return Response.json(rewrite(answer));
  };
  expect(await deviceFollows(HOME, pinned, net)).toBe(true);
  for (const relay of Object.keys(rewrites)) expect(await deviceFollows(relay, pinned, net)).toBe(false);
});

test("the hosted archive keeps the key: it is the household's, not a member's credential", () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-archive-"));
  const snap = join(dir, "maurice.db");
  db.run(`VACUUM INTO ?`, [snap]);
  withoutCredentials(snap);
  const copy = new Database(snap);
  const row = copy.query(`SELECT identity_key FROM households WHERE id = 'default'`).get() as any;
  copy.close();
  const live = db.query(`SELECT identity_key FROM households WHERE id = 'default'`).get() as any;
  expect(row.identity_key).toBe(live.identity_key);
});

test("only a plain nonce of sane length may be asked for", () => {
  expect(NONCE_RE.test(NONCE)).toBe(true);
  for (const bad of ["short", "x".repeat(129), "has space in it 1234", "slash/slash/slash/1"]) expect(NONCE_RE.test(bad)).toBe(false);
});
