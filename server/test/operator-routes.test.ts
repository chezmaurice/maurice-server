/**
 * INV-AUTH-09 — an administrator's session in the app does not read or
 * remove what belongs to a member. Every route under /api/admin is either
 * one the app's admin screens use, written below, which says nothing of a
 * member's content — or the operator's hand, which answers the machine only.
 * A route added to the router belongs to one of the two, or this fails.
 */
import { afterAll, expect, test } from "bun:test";
import { Hono } from "hono";

const { default: db } = await import("../src/db");
const { createSession } = await import("../src/services/auth");
const { proxyAuth } = await import("../src/middleware/auth");
const { default: admin, OPERATOR_ROUTES } = await import("../src/routes/admin");

const ADMIN = "operator-routes-admin";
db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, 'oproutesadmin', 'Admin', 'admin')`, [ADMIN]);
afterAll(() => {
  db.run(`DELETE FROM sessions WHERE user_id = ?`, [ADMIN]);
  db.run(`DELETE FROM users WHERE id = ?`, [ADMIN]);
});

const app = new Hono();
app.use("*", proxyAuth);
app.route("/api/admin", admin);

// What the app's admin screens call, with the administrator's session.
const APP = new Set([
  "GET /usage", "GET /status", "PATCH /settings",
  "GET /models", "PUT /models/offered", "PUT /models/:id/members",
  "POST /pairing-token",
  "GET /provider", "POST /provider",
  "GET /terminal-budget", "PUT /terminal-budget",
]);

const endpoints = (admin.routes as { method: string; path: string }[]).filter((r) => r.method !== "ALL");
const concrete = (p: string) => p.replace(/:(\w+)/g, "x");

test("every admin route is the app's or the operator's", () => {
  expect(endpoints.length).toBeGreaterThan(15);
  const unclassified = endpoints
    .filter((r) => !APP.has(`${r.method} ${r.path}`) && !OPERATOR_ROUTES.test(concrete(r.path)))
    .map((r) => `${r.method} ${r.path}`);
  expect(unclassified).toEqual([]);
  const both = endpoints.filter((r) => APP.has(`${r.method} ${r.path}`) && OPERATOR_ROUTES.test(concrete(r.path)));
  expect(both).toEqual([]);
});

test("the operator's routes refuse an administrator who is not on the machine", async () => {
  const token = createSession(ADMIN).token;
  const operator = endpoints.filter((r) => OPERATOR_ROUTES.test(concrete(r.path)));
  expect(operator.length).toBeGreaterThan(8);
  for (const r of operator) {
    for (const headers of [{ Host: "coline.chezmaurice.eu" }, { Host: "localhost:3001", "cf-ray": "8f0a-CDG" }, { Host: "192.168.1.20:3001" }]) {
      const res = await app.request(`/api/admin${concrete(r.path)}`, {
        method: r.method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...headers },
        ...(r.method === "GET" ? {} : { body: JSON.stringify({ username: "oproutesadmin", member_id: ADMIN, address: "a@example.invalid", text: "x" }) }),
      });
      expect(`${r.method} ${r.path} ${res.status}`).toBe(`${r.method} ${r.path} 403`);
      expect(((await res.json()) as { code?: string }).code).toBe("machine_only");
    }
  }
});

test("the app's routes still answer the administrator's session from anywhere", async () => {
  const token = createSession(ADMIN).token;
  for (const path of ["/usage", "/status", "/models"]) {
    const res = await app.request(`/api/admin${path}`, { headers: { Authorization: `Bearer ${token}`, Host: "coline.chezmaurice.eu" } });
    expect(`${path} ${res.status}`).toBe(`${path} 200`);
  }
});
