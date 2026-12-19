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
const authModule = await import("../src/routes/auth");
const auth = authModule.default;
const pushed: { userId: string; title: string }[] = [];
authModule.entryPush.send = async (userId, push) => { pushed.push({ userId, title: push.title }); };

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
  expect(pushed.at(-1)).toEqual({ userId: TOM, title: "A new device entered your Maurice" });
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

// ── Inviting by address: the household asks the tower, signed with its key ──

const { verify, createPublicKey, createHash } = await import("node:crypto");
const usersRoute = (await import("../src/routes/users")).default;
const { resetTowerClock } = await import("../src/services/tower");

const asked: { method: string; path: string; body: any; signed: boolean }[] = [];
let towerSays: { status: number; body: unknown } = { status: 200, body: { id: "inv-1" } };
const fakeTower = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    const text = await req.text();
    const date = req.headers.get("Maurice-Date") ?? "";
    const message = `maurice-household-request:v1\n${req.method}\n${url.pathname}${url.search}\n${date}\n${createHash("sha256").update(text).digest("hex")}`;
    const pub = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: req.headers.get("Maurice-Household") ?? "" }, format: "jwk" });
    const signed = req.headers.get("Maurice-Household") === householdPublicKey()
      && Math.abs(Date.now() - Date.parse(date)) < 300_000
      && verify(null, Buffer.from(message), pub, Buffer.from(req.headers.get("Maurice-Signature") ?? "", "base64url"));
    asked.push({ method: req.method, path: url.pathname, body: text ? JSON.parse(text) : null, signed });
    if (req.method === "GET") return Response.json({ state: "undeliverable" });
    return Response.json(towerSays.body, { status: towerSays.status });
  },
});
afterAll(() => fakeTower.stop(true));

const asOwner = (method: string, path: string, body?: unknown) =>
  usersRoute.request(path, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${createSession(OWNER).token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

function towerOn() {
  process.env.MAURICE_ATTEST_ISSUER = `http://127.0.0.1:${fakeTower.port}`;
  asked.length = 0;
  towerSays = { status: 200, body: { id: "inv-1" } };
  resetTowerClock();
  db.run(`DELETE FROM users WHERE email IN ('nadia@example.org', 'nadja@example.org')`);
}

test("the owner chooses a PIN before the first invitation, then the tower mails it", async () => {
  towerOn();
  const early = await asOwner("POST", "/", { display_name: "Nadia", email: "Nadia@example.org" });
  expect(early.status).toBe(409);
  expect((await early.json()).code).toBe("owner_pin_first");
  expect(asked.length).toBe(0);

  db.run(`UPDATE users SET pin_hash = ? WHERE id = ?`, [await hashPin("7391"), OWNER]);
  const res = await asOwner("POST", "/", { display_name: "Nadia", email: "Nadia@example.org" });
  expect(res.status).toBe(201);
  const made = await res.json();
  expect(made.email).toBe("nadia@example.org");
  expect(made.invitation).toBe("sent");
  expect(made.username).toBe("nadia");
  expect(asked[0]).toEqual({ method: "POST", path: "/api/household/addresses", signed: true,
    body: { email: "nadia@example.org", lang: "en", invite: { first_name: "Nadia", inviter_name: "Claire" } } });

  // The same address twice, and an address that is not one.
  expect((await (await asOwner("POST", "/", { display_name: "Nad", email: "nadia@example.org" })).json()).code).toBe("email_taken");
  expect((await (await asOwner("POST", "/", { display_name: "Nad", email: "nadia" })).json()).code).toBe("email_invalid");

  // The Members list hears that the mail could not be delivered.
  const list = await (await asOwner("GET", "/")).json();
  expect(list.find((u: any) => u.id === made.id).invitation).toBe("undeliverable");

  // Corrected: the invitation goes to the new address, the old one is forgotten.
  towerSays = { status: 200, body: { id: "inv-2" } };
  const fixed = await asOwner("PATCH", `/${made.id}`, { email: "nadja@example.org" });
  expect(fixed.status).toBe(200);
  expect((await fixed.json()).invitation).toBe("sent");
  await Bun.sleep(50);
  expect(asked.some((a) => a.method === "DELETE" && a.signed && a.path === `/api/household/addresses/${encodeURIComponent(addressFingerprint("nadia@example.org"))}`)).toBe(true);

  // Sent again; the tower's limit is passed on; an unreachable tower makes no member.
  expect((await asOwner("POST", `/${made.id}/invitation`)).status).toBe(200);
  towerSays = { status: 429, body: { retry_after: 3600 } };
  const limited = await asOwner("POST", `/${made.id}/invitation`);
  expect(limited.status).toBe(429);
  expect((await limited.json()).code).toBe("invitations_limited");
  towerSays = { status: 500, body: {} };
  expect((await asOwner("POST", "/", { display_name: "Zoé", email: "zoe@example.org" })).status).toBe(502);
  expect(db.query(`SELECT 1 FROM users WHERE email = 'zoe@example.org'`).get()).toBeNull();
  db.run(`DELETE FROM users WHERE id = ?`, [made.id]);
});

test("the review instance lets its one address in with its word, and no other household has the route", async () => {
  household(1);
  delete process.env.MAURICE_REVIEW_ENTRY;
  expect((await post("/review", { email: "claire@example.org", word: "a-long-enough-word" })).status).toBe(404);
  process.env.MAURICE_REVIEW_ENTRY = "Claire@example.org:a-long-enough-word";
  expect((await post("/review", { email: "claire@example.org", word: "another-word-entirely" })).status).toBe(401);
  expect((await post("/review", { email: "tom@example.org", word: "a-long-enough-word" })).status).toBe(401);
  const res = await post("/review", { email: " CLAIRE@example.org", word: "a-long-enough-word" });
  expect(res.status).toBe(200);
  expect((await res.json()).user_id).toBe(OWNER);
  delete process.env.MAURICE_REVIEW_ENTRY;
});
