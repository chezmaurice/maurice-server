/**
 * The request log says which route was called, how it answered and how long
 * it took. It does not carry the query string, nor a path segment that is a
 * credential.
 */
import { expect, test } from "bun:test";
import { Hono } from "hono";
import { logger } from "hono/logger";
import { loggablePath, redactRequestLine } from "../src/services/requestLog";

test("INV-JOURN-01 the query string and secret path segments are not logged", () => {
  expect(loggablePath("/login?token=maur_SECRET&next=/g/x/")).toBe("/login");
  expect(loggablePath("/join?code=SECRET")).toBe("/join");
  expect(loggablePath("/export/SECRET")).toBe("/export/…");
  expect(loggablePath("/api/me/device-code/SECRET")).toBe("/api/me/device-code/…");
  expect(loggablePath("/api/me/guest-invites/SECRET")).toBe("/api/me/guest-invites/…");
  expect(loggablePath("/api/users/invites/SECRET")).toBe("/api/users/invites/…");
  expect(loggablePath("/api/users/me/device-token/SECRET")).toBe("/api/users/me/device-token/…");
  expect(loggablePath("/api/v1/articles/lookup?url=https%3A%2F%2Fexample.com%2F%3FSECRET")).toBe("/api/v1/articles/lookup");
  expect(loggablePath("/api/conversations")).toBe("/api/conversations");
});

test("INV-JOURN-01 a logged request keeps its method, status and timing", async () => {
  const lines: string[] = [];
  const app = new Hono();
  app.use("/*", logger((msg) => lines.push(redactRequestLine(msg))));
  app.get("/login", (c) => c.text("ok"));
  app.get("/export/:token", (c) => c.text("ok"));
  await app.request("/login?token=maur_SECRET");
  await app.request("/export/SECRET");

  expect(lines).toHaveLength(4);
  expect(lines.join("\n")).not.toContain("SECRET");
  expect(lines[0]).toBe("<-- GET /login");
  expect(lines[1]).toMatch(/^--> GET \/login .*200.* \d+m?s$/);
  expect(lines[2]).toBe("<-- GET /export/…");
});
