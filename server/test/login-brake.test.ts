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
