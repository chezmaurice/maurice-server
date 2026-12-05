/**
 * The brake on guessed PINs and passwords. It counts per client address — the
 * socket's, never a header the client wrote — and per account, so that many
 * addresses do not buy many guesses at one member's PIN.
 */
import { expect, test } from "bun:test";

const { default: db } = await import("../src/db");
const auth = (await import("../src/routes/auth")).default;
const { resolveClientAddress } = await import("../src/middleware/clientAddress");

test("INV-AUTH-03 the client's address is the socket's, not a header's", () => {
  // Straight from the network: whatever the headers say.
  expect(resolveClientAddress("203.0.113.7", "1.2.3.4")).toBe("203.0.113.7");
  expect(resolveClientAddress("192.168.1.30", "1.2.3.4")).toBe("192.168.1.30");
  expect(resolveClientAddress("::ffff:203.0.113.7", undefined)).toBe("203.0.113.7");
  // Handed over by a proxy beside the server: the entry the proxy appended,
  // not the ones the client wrote in front of it.
  expect(resolveClientAddress("127.0.0.1", "6.6.6.6, 198.51.100.9")).toBe("198.51.100.9");
  expect(resolveClientAddress("::1", "198.51.100.9")).toBe("198.51.100.9");
  expect(resolveClientAddress("172.18.0.2", "6.6.6.6,198.51.100.9")).toBe("198.51.100.9");
  expect(resolveClientAddress("127.0.0.1", undefined)).toBe("127.0.0.1");
  // A server that cannot name the peer vouches for nothing.
  expect(resolveClientAddress(null, "1.2.3.4")).toBe("unknown");
});

test("INV-AUTH-03 guesses at one account are counted whatever address they come from", async () => {
  const id = "brake-member";
  const hash = await Bun.password.hash("4826");
  db.run(`INSERT OR REPLACE INTO users (id, username, display_name, role, pin_hash) VALUES (?, 'brakemember', 'Brake', 'standard', ?)`, [id, hash]);
  const login = (pin: string, n: number) =>
    auth.request("/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": `10.77.${Math.floor(n / 200)}.${n % 200}`, "cf-connecting-ip": `10.78.0.${n}` },
      body: JSON.stringify({ user_id: id, pin }),
    });

  for (let n = 0; n < 10; n++) expect((await login("0000", n)).status).toBe(401);
  // The eleventh, from yet another address: refused before the PIN is looked at…
  const eleventh = await login("0000", 10);
  expect(eleventh.status).toBe(429);
  expect(Number(eleventh.headers.get("Retry-After"))).toBeGreaterThan(0);
  // …and so is the right PIN, while the brake holds.
  expect((await login("4826", 11)).status).toBe(429);

  db.run(`DELETE FROM users WHERE id = ?`, [id]);
});

test("INV-AUTH-03 the counts outlive the process: a restart gives nobody a fresh allowance", async () => {
  const { makeLimiter, makeAccountLimiter } = await import("../src/services/loginBrake");
  // The same limiter built twice is what a server is before and after a restart.
  const before = makeLimiter("restart-test", 60_000, 3, 1000);
  expect(before.retryAfter("198.51.100.20")).toBeNull();
  for (let n = 0; n < 3; n++) before.recordFailure("198.51.100.20");
  const after = makeLimiter("restart-test", 60_000, 3, 1000);
  expect(after.retryAfter("198.51.100.20")).toBeGreaterThan(0);
  // Another address is under its own count; the global backstop is counted too.
  expect(after.retryAfter("198.51.100.21")).toBeNull();
  expect((db.query(`SELECT count FROM login_brake WHERE scope = 'restart-test:all'`).get() as { count: number }).count).toBe(3);

  const account = makeAccountLimiter("restart-test-account", [{ windowMs: 60_000, max: 2 }, { windowMs: 3_600_000, max: 3 }]);
  account.recordFailure("m-1");
  account.recordFailure("m-1");
  expect(makeAccountLimiter("restart-test-account", [{ windowMs: 60_000, max: 2 }, { windowMs: 3_600_000, max: 3 }]).retryAfter("m-1")).toBeGreaterThan(0);
  expect(account.retryAfter("m-2")).toBeNull();

  // A window that has ended counts for nothing, and the next failure starts a new one.
  db.run(`UPDATE login_brake SET reset = ? WHERE scope LIKE 'restart-test%'`, [Date.now() - 1]);
  expect(after.retryAfter("198.51.100.20")).toBeNull();
  expect(account.retryAfter("m-1")).toBeNull();
  after.recordFailure("198.51.100.20");
  expect((db.query(`SELECT count FROM login_brake WHERE scope = 'restart-test:ip' AND key = '198.51.100.20'`).get() as { count: number }).count).toBe(1);
  db.run(`DELETE FROM login_brake WHERE scope LIKE 'restart-test%'`);
});

test("INV-AUTH-03 what the brake keeps is counts: no PIN, no code, nothing that was typed", async () => {
  const id = "brake-kept";
  db.run(`INSERT OR REPLACE INTO users (id, username, display_name, role, pin_hash) VALUES (?, 'brakekept', 'Kept', 'standard', ?)`, [id, await Bun.password.hash("4826")]);
  const post = (path: string, body: unknown) => auth.request(path, {
    method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": "10.79.0.1" }, body: JSON.stringify(body),
  });
  expect((await post("/login", { user_id: id, pin: "731946" })).status).toBe(401);
  expect((await post("/enroll", { code: "ZQTYPEDCODE" })).status).toBe(401);
  const kept = JSON.stringify(db.query(`SELECT * FROM login_brake`).all());
  expect(kept).not.toContain("731946");
  expect(kept).not.toContain("ZQTYPEDCODE");
  expect(kept).toContain(id); // the account the guesses were at, which is what is counted
  db.run(`DELETE FROM users WHERE id = ?`, [id]);
  db.run(`DELETE FROM login_brake WHERE key = ?`, [id]);
});

test("INV-AUTH-03 every failed sign-in answers the same way, whoever or whatever was wrong", async () => {
  const id = "brake-same";
  db.run(`INSERT OR REPLACE INTO users (id, username, display_name, role, pin_hash) VALUES (?, 'brakesame', 'Same', 'standard', ?)`, [id, await Bun.password.hash("4826")]);
  db.run(`INSERT OR REPLACE INTO users (id, username, display_name, role, password_hash) VALUES ('brake-same-admin', 'brakesameadmin', 'Adm', 'admin', ?)`, [await Bun.password.hash("a long password for a test 1")]);
  db.run(`INSERT OR REPLACE INTO users (id, username, display_name, role) VALUES ('brake-same-nopin', 'brakesamenopin', 'NoPin', 'standard')`);
  let n = 0;
  const answer = async (path: string, body: unknown) => {
    const res = await auth.request(path, {
      method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": `10.80.0.${++n}` }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.text() };
  };

  // By PIN: a member who exists with the wrong PIN, one who does not exist, one who has no PIN yet.
  const pins = [
    await answer("/login", { user_id: id, pin: "0000" }),
    await answer("/login", { user_id: "nobody-at-all", pin: "0000" }),
    await answer("/login", { user_id: "brake-same-nopin", pin: "0000" }),
  ];
  expect(pins[0]!.status).toBe(401);
  expect(pins[1]).toEqual(pins[0]!);
  expect(pins[2]).toEqual(pins[0]!);

  // By password: the wrong password, a name nobody has, a member who is not an administrator.
  const passwords = [
    await answer("/login", { username: "brakesameadmin", password: "not the password at all 1" }),
    await answer("/login", { username: "nobody-named-so", password: "not the password at all 1" }),
    await answer("/login", { username: "brakesame", password: "not the password at all 1" }),
  ];
  expect(passwords[0]!.status).toBe(401);
  expect(passwords[1]).toEqual(passwords[0]!);
  expect(passwords[2]).toEqual(passwords[0]!);

  // By code: one never made, one made and spent.
  const { createInviteCode } = await import("../src/services/auth");
  const spent = createInviteCode(id, -1).code;
  const codes = [await answer("/enroll", { code: "NEVERMADE" }), await answer("/enroll", { code: spent })];
  expect(codes[0]!.status).toBe(401);
  expect(codes[1]).toEqual(codes[0]!);

  db.run(`DELETE FROM users WHERE id IN (?, 'brake-same-admin', 'brake-same-nopin')`, [id]);
  db.run(`DELETE FROM login_brake`);
});

test("INV-AUTH-03 a failed sign-in takes the same work whether the account exists or not", async () => {
  const id = "brake-time";
  db.run(`INSERT OR REPLACE INTO users (id, username, display_name, role, pin_hash) VALUES (?, 'braketime', 'Time', 'standard', ?)`, [id, await Bun.password.hash("4826", { algorithm: "bcrypt", cost: 10 })]);
  db.run(`INSERT OR REPLACE INTO users (id, username, display_name, role, password_hash) VALUES ('brake-time-admin', 'braketimeadmin', 'Adm', 'admin', ?)`, [await Bun.password.hash("a long password for a test 1", { algorithm: "bcrypt", cost: 10 })]);
  db.run(`INSERT OR REPLACE INTO users (id, username, display_name, role) VALUES ('brake-time-nopin', 'braketimenopin', 'NoPin', 'standard')`);
  let n = 0;
  const post = (body: unknown) => auth.request("/login", {
    method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": `10.81.${Math.floor(++n / 200)}.${n % 200}` }, body: JSON.stringify(body),
  });
  /** The quickest of three: what the work costs, without the noise of a busy machine. */
  const cost = async (body: unknown) => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const t = performance.now();
      expect((await post(body)).status).toBe(401);
      best = Math.min(best, performance.now() - t);
    }
    db.run(`DELETE FROM login_brake`);
    return best;
  };
  await post({ username: "warm-up", password: "x" }); // the stand-in hashes are made on first use
  await post({ user_id: "warm-up", pin: "0000" });
  db.run(`DELETE FROM login_brake`);

  const wrongPassword = await cost({ username: "braketimeadmin", password: "not the password at all 1" });
  for (const body of [
    { username: "nobody-named-so", password: "not the password at all 1" },
    { username: "braketime", password: "not the password at all 1" }, // a member, not the administrator
  ]) {
    // A hash is checked in each case: before, these answered in well under a millisecond.
    expect(await cost(body)).toBeGreaterThan(wrongPassword * 0.4);
  }
  const wrongPin = await cost({ user_id: id, pin: "0000" });
  for (const body of [{ user_id: "nobody-at-all", pin: "0000" }, { user_id: "brake-time-nopin", pin: "0000" }]) {
    expect(await cost(body)).toBeGreaterThan(wrongPin * 0.4);
  }
  expect(wrongPassword).toBeGreaterThan(5);
  expect(wrongPin).toBeGreaterThan(5);

  // A request that brings no PIN is answered the same for a member who exists and one who does not.
  const bare = async (user_id: string) => { const r = await post({ user_id }); return { status: r.status, body: await r.text() }; };
  expect(await bare("nobody-at-all")).toEqual(await bare(id));

  db.run(`DELETE FROM users WHERE id IN (?, 'brake-time-admin', 'brake-time-nopin')`, [id]);
  db.run(`DELETE FROM login_brake`);
});

test("INV-AUTH-03 guesses sent together are counted one by one, and a right PIN is not counted", async () => {
  const id = "brake-burst";
  const hash = await Bun.password.hash("4826");
  db.run(`DELETE FROM login_brake`);
  db.run(`INSERT OR REPLACE INTO users (id, username, display_name, role, pin_hash) VALUES (?, 'brakeburst', 'Burst', 'standard', ?)`, [id, hash]);
  const login = (pin: string, n: number) =>
    auth.request("/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": `10.79.0.${n}` },
      body: JSON.stringify({ user_id: id, pin }),
    });

  // The right PIN, several times: none of them uses up the allowance.
  for (let n = 0; n < 12; n++) expect((await login("4826", n)).status).toBe(200);

  // Forty wrong PINs at once, none waiting for another's answer: ten are
  // looked at, the others are refused unread.
  const burst = await Promise.all(Array.from({ length: 40 }, (_, n) => login(String(1000 + n), n)));
  expect(burst.filter((r) => r.status === 401).length).toBe(10);
  expect(burst.filter((r) => r.status === 429).length).toBe(30);
  expect((await login("4826", 41)).status).toBe(429);

  db.run(`DELETE FROM users WHERE id = ?`, [id]);
  db.run(`DELETE FROM sessions WHERE user_id = ?`, [id]);
  db.run(`DELETE FROM login_brake`);
});
