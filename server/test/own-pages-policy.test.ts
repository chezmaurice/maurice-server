/**
 * INV-WEB-06: every page the server writes itself leaves with a content
 * security policy under which a script runs only with the nonce of that
 * response — the admin console, the join page, the private-page notice, the
 * book browser. The policy is put on by a middleware around `c.html`, so a
 * route added tomorrow has it without anyone remembering.
 *
 * And the console says what its forms do in `data-` attributes, never in an
 * inline handler: a member's name or a model's name written into the page is
 * text there, whatever characters it holds.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { ownPages, pageNonce, serverPagePolicy } from "../src/services/csp";
import { layout, escape } from "../src/routes/web-admin-html";
import { renderBookBrowser } from "../data-api/services/calibreArtifact";
import { startHousehold, type Household } from "./_household";

const app = new Hono();
app.use("/*", ownPages);
app.get("/page", (c) => c.html(layout("Title", `<p>${escape(`'); alert(1); //`)}</p>`)));
app.get("/plain", (c) => c.html("<!doctype html><p>no script here</p>"));
app.get("/json", (c) => c.json({ ok: true }));
app.get("/elsewhere", () => new Response("<!doctype html><script>1</script>", { headers: { "content-type": "text/html" } }));
app.get("/stated", (c) => { c.header("Content-Security-Policy", "default-src 'none'"); return c.html("<p>x</p>"); });
app.get("/nonce", (c) => c.text(pageNonce()));

const policyOf = (res: Response) => res.headers.get("content-security-policy") ?? "";
const nonceIn = (policy: string) => policy.match(/script-src 'nonce-([^']+)'/)?.[1] ?? "";

describe("INV-WEB-06: the pages the server writes itself", () => {
  test("a page written with c.html carries the policy, and its own script the nonce of that response", async () => {
    const res = await app.request("/page");
    const policy = policyOf(res);
    const nonce = nonceIn(policy);
    expect(nonce.length).toBeGreaterThan(16);
    expect(policy).toBe(serverPagePolicy(nonce));
    expect(policy).toContain("default-src 'none'");
    expect(policy).not.toContain("'unsafe-inline' 'nonce");
    expect(policy).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    const html = await res.text();
    const scripts = [...html.matchAll(/<script([^>]*)>/g)].map((m) => m[1]);
    expect(scripts.length).toBeGreaterThan(0);
    for (const attrs of scripts) expect(attrs).toContain(`nonce="${nonce}"`);
  });

  test("each response draws its own nonce", async () => {
    const a = nonceIn(policyOf(await app.request("/page")));
    const b = nonceIn(policyOf(await app.request("/page")));
    expect(a).not.toBe(b);
    // Two requests in flight do not see each other's.
    const [x, y] = await Promise.all([app.request("/nonce"), app.request("/nonce")]);
    expect(await x.text()).not.toBe(await y.text());
  });

  test("a page without a script has the policy too, and it allows none", async () => {
    const policy = policyOf(await app.request("/plain"));
    expect(policy).toMatch(/^default-src 'none'; script-src 'nonce-/);
  });

  test("what is not a page of the server's is left as it is", async () => {
    expect((await app.request("/json")).headers.has("content-security-policy")).toBe(false);
    // A response that came from elsewhere (the engine, another program behind
    // the proxy): its policy is stated where it is relayed, not here.
    expect((await app.request("/elsewhere")).headers.has("content-security-policy")).toBe(false);
    // A route that stated one keeps it.
    expect(policyOf(await app.request("/stated"))).toBe("default-src 'none'");
  });

  test("outside a request there is no nonce to give", () => {
    expect(pageNonce()).toBe("");
  });

  test("the book browser's own script is blessed before anything from the book is written", async () => {
    const template = `<h1>{{book_title}}</h1><script>const chapters = {{chapters_json}};</script>`;
    const evil = `</script><script>alert(1)</script>`;
    const res = await new Hono().use("/*", ownPages).get("/b", (c) =>
      c.html(renderBookBrowser(template, {
        book: { title: `<script>alert(1)</script>`, authors: [evil] } as never,
        chapters: [{ index: 1, title: evil, wordCount: 1, hasSummary: false }] as never,
        apiBaseUrl: "https://home.example", bookId: "1",
      }))).request("/b");
    const nonce = nonceIn(policyOf(res));
    const html = await res.text();
    const tags = [...html.matchAll(/<script([^>]*)>/g)].map((m) => m[1]);
    // One script tag: the template's, with the nonce. What the book brought is
    // text or JSON, never a tag.
    expect(tags).toEqual([` nonce="${nonce}"`]);
  });
});

describe("INV-WEB-06: the console runs no inline handler", () => {
  const SRC = path.resolve(import.meta.dir, "../src/routes");
  const read = (f: string) => fs.readFileSync(path.join(SRC, f), "utf8");

  test("no on…= attribute and no javascript: address in what the console and the server's other pages write", () => {
    const INDEX = fs.readFileSync(path.resolve(import.meta.dir, "../index.ts"), "utf8");
    const sources: Record<string, string> = {
      "web-admin.ts": read("web-admin.ts"), "web-admin-html.ts": read("web-admin-html.ts"),
      "web-login.ts": read("web-login.ts"), "people.ts": read("people.ts"), "toolServers.ts": read("toolServers.ts"),
      "index.ts": INDEX,
    };
    for (const [name, src] of Object.entries(sources)) {
      expect({ name, handlers: src.match(/\son[a-z]+\s*=\s*["'`]/g) ?? [] }).toEqual({ name, handlers: [] });
      expect({ name, addresses: src.match(/(href|src|action)\s*=\s*["'`]\s*javascript:/gi) ?? [] }).toEqual({ name, addresses: [] });
    }
  });

  test("every script the console writes carries the nonce", () => {
    for (const f of ["web-admin.ts", "web-admin-html.ts"]) {
      const tags = read(f).match(/<script[^>]*>/g) ?? [];
      for (const tag of tags) expect(tag).toContain("nonce=");
    }
  });

  test("a name with a quote in it is text in the page, in an attribute a script reads as text", () => {
    const name = `Zoé'); fetch('/admin/users/x/delete'); //`;
    const form = `<form data-confirm="${escape(`Remove ${name}?`)}"></form>`;
    expect(form).not.toContain(`'`);
    expect(form).toContain("&#39;");
  });
});

describe("INV-WEB-06: the console, through the running server", () => {
  let house: Household;
  let cookie = "";
  // A member whose name would close a quoted string and start a statement.
  const NAME = `Zoé'); alert(1); //`;

  beforeAll(async () => {
    house = await startHousehold();
    const made = await house.call(house.admin.token, "POST", "/api/users", { username: "zoe", display_name: NAME, role: "standard" });
    expect(made.status).toBeLessThan(300);
    const login = await fetch(`${house.base}/admin/login`, {
      method: "POST", redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username: "household-admin", password: "a password for a test household 1" }),
    });
    cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
    expect(cookie).toContain("maurice_admin=");
  });
  afterAll(async () => { await house?.stop(); });

  const page = (url: string) => fetch(`${house.base}${url}`, { headers: { cookie }, redirect: "manual" });

  test("every page of the console carries the policy, and only nonce-bearing scripts", async () => {
    for (const url of ["/admin/login", "/admin/dashboard", "/admin/users/new", "/admin/models/new", "/admin/tokens"]) {
      // The sign-in page is for someone who is not signed in.
      const res = url === "/admin/login" ? await fetch(`${house.base}${url}`, { redirect: "manual" }) : await page(url);
      expect({ url, status: res.status }).toEqual({ url, status: 200 });
      const policy = policyOf(res);
      const nonce = nonceIn(policy);
      expect({ url, policy }).toEqual({ url, policy: serverPagePolicy(nonce) });
      const html = await res.text();
      const tags = [...html.matchAll(/<script([^>]*)>/g)].map((m) => m[1]);
      expect(tags.length).toBeGreaterThan(0);
      for (const attrs of tags) expect({ url, attrs }).toEqual({ url, attrs: ` nonce="${nonce}"` });
      // No handler written into a tag, anywhere in what the browser receives.
      expect({ url, handlers: html.match(/<[^>]*\son[a-z]+\s*=[^>]*>/gi) ?? [] }).toEqual({ url, handlers: [] });
    }
  });

  test("a member's name is text on the dashboard: in the confirmation, an attribute and not code", async () => {
    const html = await (await page("/admin/dashboard")).text();
    expect(html).toContain("data-confirm=");
    expect(html).not.toContain(NAME);              // never raw
    expect(html).toContain("Zoé&#39;); alert(1); //");
    expect(html).not.toMatch(/confirm\('/);
  });

  test("the page a visitor gets where a session is needed has the policy too", async () => {
    const res = await fetch(`${house.base}/g/household-admin/`, { headers: { accept: "text/html" }, redirect: "manual" });
    if ((res.headers.get("content-type") ?? "").startsWith("text/html")) {
      expect(policyOf(res)).toMatch(/^default-src 'none'; script-src 'nonce-/);
    }
  });
});
