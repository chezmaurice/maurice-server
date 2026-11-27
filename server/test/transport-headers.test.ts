/**
 * INV-WEB-06 — every response tells the browser not to guess a file's type,
 * not to show the page inside another site, not to say where a link was
 * followed from, and — reached over HTTPS — not to come back in clear.
 *
 * INV-AUTH-12 — a session cookie is not readable by a script, is not sent
 * with another site's request, and is never sent in clear by a browser that
 * received it over HTTPS.
 */
import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { setCookie } from "hono/cookie";
import { HSTS, sessionCookie, transportHeaders, viaHttps } from "../src/middleware/transport";
import fs from "node:fs";
import path from "node:path";

const ROUTES_SOURCE = fs.readFileSync(path.join(import.meta.dir, "..", "index.ts"), "utf8");

const app = new Hono();
app.use("/*", transportHeaders);
app.get("/json", (c) => c.json({ ok: true }));
app.get("/file", () => new Response("<script>1</script>", { headers: { "content-type": "text/plain" } }));
// What comes back from the garden engine: a response whose headers are closed.
app.get("/proxied", () => Response.redirect("http://localhost/elsewhere", 302));
app.get("/one-time-link", (c) => c.html("<p>x</p>", 200, { "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY" }));
app.get("/missing", (c) => c.notFound());
app.get("/boom", () => { throw new Error("boom"); });
app.onError((_e, c) => c.json({ error: "Internal error" }, 500));
app.get("/login", (c) => {
  setCookie(c, "maurice_session", "t", sessionCookie(c, "/"));
  return c.redirect("/");
});

const HTTPS = { "x-forwarded-proto": "https" };
const get = (path: string, headers: Record<string, string> = {}) => app.request(path, { headers });

describe("INV-WEB-06 — what every response says", () => {
  for (const path of ["/json", "/file", "/proxied", "/missing", "/boom", "/nowhere"]) {
    test(`${path}: no sniffing, no foreign frame, no referrer out`, async () => {
      const res = await get(path);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
      expect(res.headers.get("referrer-policy")).toBe("same-origin");
    });
  }

  test("a route that said something stricter keeps it", async () => {
    const res = await get("/one-time-link");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("HTTPS is kept once it has been used, and not promised in clear", async () => {
    for (const path of ["/json", "/proxied", "/boom"]) {
      expect((await get(path, HTTPS)).headers.get("strict-transport-security")).toBe(HSTS);
      expect((await get(path)).headers.get("strict-transport-security")).toBeNull();
      expect((await get(path, { "x-forwarded-proto": "http" })).headers.get("strict-transport-security")).toBeNull();
    }
    expect(Number(HSTS.match(/max-age=(\d+)/)![1])).toBeGreaterThanOrEqual(15552000);
  });

  test("the door's word decides how the request came", () => {
    const req = (headers: Record<string, string>, url = "http://maurice:3001/") => ({ req: { url, header: (n: string) => headers[n] } });
    expect(viaHttps(req({ "x-forwarded-proto": "https" }))).toBe(true);
    expect(viaHttps(req({ "x-forwarded-proto": "https, http" }))).toBe(true);
    expect(viaHttps(req({ "x-forwarded-proto": "http", "cf-visitor": '{"scheme":"https"}' }))).toBe(false);
    expect(viaHttps(req({ "cf-visitor": '{"scheme":"https"}' }))).toBe(true);
    expect(viaHttps(req({}))).toBe(false);
    expect(viaHttps(req({}, "https://coline.example/"))).toBe(true);
  });

  test("the server puts it in front of every route", () => {
    const use = ROUTES_SOURCE.indexOf('app.use("/*", transportHeaders)');
    expect(use).toBeGreaterThan(0);
    // Before the first route and before the gate: a refusal carries it too.
    expect(use).toBeLessThan(ROUTES_SOURCE.indexOf("app.get("));
    expect(use).toBeLessThan(ROUTES_SOURCE.indexOf('app.use("/*", proxyAuth)'));
  });
});

describe("INV-AUTH-12 — the session cookie", () => {
  test("over HTTPS it is Secure, HttpOnly, SameSite=Lax", async () => {
    const cookie = (await get("/login", HTTPS)).headers.get("set-cookie")!;
    expect(cookie).toMatch(/; Secure/);
    expect(cookie).toMatch(/; HttpOnly/);
    expect(cookie).toMatch(/; SameSite=Lax/);
  });

  test("on the home network, in clear, it is still HttpOnly and SameSite=Lax", async () => {
    const cookie = (await get("/login")).headers.get("set-cookie")!;
    expect(cookie).not.toMatch(/; Secure/);
    expect(cookie).toMatch(/; HttpOnly/);
    expect(cookie).toMatch(/; SameSite=Lax/);
  });

  test("no session cookie is set any other way", async () => {
    const dir = path.join(import.meta.dir, "..", "src");
    const offenders: string[] = [];
    for (const f of new Bun.Glob("**/*.ts").scanSync(dir)) {
      const src = fs.readFileSync(path.join(dir, f), "utf8");
      for (const m of src.matchAll(/setCookie\(c, "(maurice_session|maurice_admin)"[^;]*;/g)) {
        if (!m[0].includes("sessionCookie(c,")) offenders.push(`${f}: ${m[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
