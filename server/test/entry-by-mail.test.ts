/**
 * Entering by mail (docs/entry-by-mail.md): the tower attests that an address
 * answered, the household finds the member and decides. A household of one
 * asks nothing more; with several members a PIN is asked or chosen; an
 * attestation serves this household only, once, with a nonce it handed out.
 */
import { beforeEach, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";

const tower = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");
const pubOf = (k: typeof tower) => k.publicKey.export({ format: "jwk" }).x as string;
process.env.MAURICE_ATTEST_KEYS = JSON.stringify([{ kid: "t1", public: pubOf(tower) }]);
process.env.MAURICE_ATTEST_ISSUER = "https://account.tower.example";

const { default: db } = await import("../src/db");
const { addressFingerprint, household: size } = await import("../src/services/entryByMail");
const { householdPublicKey } = await import("../src/services/householdKey");
const { hashPin, createSession } = await import("../src/services/auth");
const auth = (await import("../src/routes/auth")).default;

const OWNER = "entry-owner";
const TOM = "entry-tom";
let ipN = 0;
const post = (path: string, body: unknown = {}) =>
  auth.request(path, { method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": `10.9.${ipN++ % 250}.1` }, body: JSON.stringify(body) });
const nonce = async () => (await (await post("/nonce")).json()).nonce as string;

function attest(email: string, n: string, over: Record<string, unknown> = {}, key = tower, kid = "t1") {
  const now = Math.floor(Date.now() / 1000);
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const head = enc({ alg: "EdDSA", kid });
  const claims = enc({ iss: "https://account.tower.example", aud: householdPublicKey(), sub: addressFingerprint(email), use: "enter", nonce: n, iat: now, exp: now + 120, jti: crypto.randomUUID(), ...over });
  return `${head}.${claims}.${sign(null, Buffer.from(`${head}.${claims}`), key.privateKey).toString("base64url")}`;
}

// The database is shared with every other suite: this one touches its own
// two members only, and says itself how many the household has.
function household(members: number) {
  size.members = () => members;
  db.run(`DELETE FROM sessions WHERE user_id IN (?, ?)`, [OWNER, TOM]);
  db.run(`DELETE FROM account_events WHERE user_id IN (?, ?)`, [OWNER, TOM]);
  db.run(`DELETE FROM users WHERE id IN (?, ?)`, [OWNER, TOM]);
  db.run(`DELETE FROM login_brake WHERE scope LIKE 'entry-%' OR key IN (?, ?)`, [`id:${OWNER}`, `id:${TOM}`]);
  db.run(`INSERT INTO users (id, username, display_name, role, email) VALUES (?, 'entryclaire', 'Claire', 'admin', 'Claire@example.org')`, [OWNER]);
  if (members > 1) db.run(`INSERT INTO users (id, username, display_name, role, email) VALUES (?, 'entrytom', 'Tom', 'standard', 'tom@example.org')`, [TOM]);
}

beforeEach(() => household(1));

test("the fingerprint ignores case, spaces and the form of an accent", () => {
  expect(addressFingerprint("  Zoé@example.org ")).toBe(addressFingerprint("zoé@example.org"));
  expect(addressFingerprint("a@example.org")).not.toBe(addressFingerprint("b@example.org"));
});

test("alone in the household: the attestation is enough, once", async () => {
  const a = attest("claire@example.org", await nonce());
  const res = await post("/attested", { attestation: a, device: { kind: "phone", label: "iPhone", install_id: "install-0001" } });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.user_id).toBe(OWNER);
  expect(typeof body.token).toBe("string");
  expect((db.query(`SELECT install_id FROM sessions WHERE user_id = ?`).get(OWNER) as any).install_id).toBe("install-0001");
  expect((await post("/attested", { attestation: a })).status).toBe(401);
});

test("an address nobody here has", async () => {
  const res = await post("/attested", { attestation: attest("zoe@example.org", await nonce()) });
  expect(res.status).toBe(404);
  expect((await res.json()).code).toBe("unknown_member");
});

test("refused: another signer, another household, a nonce not ours, too old, too long", async () => {
  const n = await nonce();
  const bad = [
    attest("claire@example.org", n, {}, other),
    attest("claire@example.org", n, {}, tower, "nobody"),
    attest("claire@example.org", n, { aud: pubOf(other) }),
    attest("claire@example.org", n, { iss: "https://elsewhere.example" }),
    attest("claire@example.org", "not-a-nonce-of-ours"),
    attest("claire@example.org", n, { iat: Math.floor(Date.now() / 1000) - 600, exp: Math.floor(Date.now() / 1000) - 480 }),
    attest("claire@example.org", n, { exp: Math.floor(Date.now() / 1000) + 3600 }),
    attest("claire@example.org", n, { use: "admin" }),
    "a.b.c",
  ];
  for (const a of bad) {
    const res = await post("/attested", { attestation: a });
    expect(res.status).toBe(401);
    expect((await res.json()).code).toBe("attestation_invalid");
  }
  expect(db.query(`SELECT 1 FROM sessions WHERE user_id = ?`).get(OWNER)).toBeNull();
});

test("several members: a PIN is chosen on arrival, then asked", async () => {
  household(2);
  const a = attest("tom@example.org", await nonce(), { use: "invite" });
  const first = await post("/attested", { attestation: a });
  expect(first.status).toBe(409);
  expect((await first.json()).code).toBe("pin_to_choose");
  expect((await (await post("/attested", { attestation: a, new_pin: "1234" })).json()).code).toBe("pin_weak");
  // The same attestation comes back with the answer.
  expect((await post("/attested", { attestation: a, new_pin: "7391" })).status).toBe(200);

  const b = attest("tom@example.org", await nonce());
  const asked = await post("/attested", { attestation: b });
  expect(asked.status).toBe(401);
  expect((await asked.json()).code).toBe("pin_required");
  expect((await (await post("/attested", { attestation: b, pin: "0000" })).json()).wrong).toBe(true);
  expect((await post("/attested", { attestation: b, pin: "7391" })).status).toBe(200);
  // A second device in an account in use is told to the member.
  expect((db.query(`SELECT kind FROM account_events WHERE user_id = ?`).get(TOM) as any).kind).toBe("device_by_mail");
});

test("a forgotten PIN: a new one by mail closes the member's other sessions", async () => {
  household(2);
  db.run(`UPDATE users SET pin_hash = ? WHERE id = ?`, [await hashPin("7391"), TOM]);
  createSession(TOM);
  const a = attest("tom@example.org", await nonce(), { use: "pin" });
  expect((await (await post("/attested", { attestation: a })).json()).code).toBe("pin_to_choose");
  const res = await post("/attested", { attestation: a, new_pin: "8642" });
  expect(res.status).toBe(200);
  expect((db.query(`SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?`).get(TOM) as any).n).toBe(1);
  const b = attest("tom@example.org", await nonce());
  expect((await post("/attested", { attestation: b, pin: "7391" })).status).toBe(401);
  expect((await post("/attested", { attestation: b, pin: "8642" })).status).toBe(200);
});

test("two members cannot share an address", () => {
  household(2);
  expect(() => db.run(`UPDATE users SET email = 'CLAIRE@example.org' WHERE id = ?`, [TOM])).toThrow();
});

const { afterAll } = await import("bun:test");
afterAll(() => {
  db.run(`DELETE FROM users WHERE id IN (?, ?)`, [OWNER, TOM]);
});
