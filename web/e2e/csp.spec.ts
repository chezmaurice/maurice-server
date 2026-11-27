/**
 * INV-WEB-06 — a garden page leaves with a content security policy, and the
 * policy does what it says in a real browser: the page's own scripts run,
 * and a script that reaches the page any other way does not.
 */
import { test, expect, api, state } from "./helpers";

const G = "/g/theo";

test("a garden page carries the policy, with a nonce of its own", async () => {
  const first = await api("theo", `${G}/notes/kansai-journal`);
  const second = await api("theo", `${G}/notes/kansai-journal`);
  const policy = first.headers.get("content-security-policy") ?? "";
  expect(policy).toContain("script-src 'self' 'nonce-");
  expect(policy).not.toContain("unsafe-eval");
  expect(policy.match(/script-src[^;]*/)?.[0]).not.toContain("unsafe-inline");
  expect(policy).toContain("object-src 'none'");
  expect(policy).toContain("frame-ancestors 'self'");
  const nonce = (p: string) => p.match(/'nonce-([^']+)'/)?.[1];
  expect(nonce(policy)).toBeTruthy();
  expect(nonce(second.headers.get("content-security-policy") ?? "")).not.toBe(nonce(policy));
  // The scripts the templates wrote carry it, and no other value.
  const html = await first.text();
  const written = [...html.matchAll(/<script\b[^>]*\bnonce="([^"]*)"/g)].map((m) => m[1]);
  expect(written.length).toBeGreaterThan(0);
  expect(new Set(written)).toEqual(new Set([nonce(policy)]));
});

test("a nonce sent by the client is not the one the engine writes", async () => {
  const res = await api("theo", `${G}/notes/kansai-journal`, { headers: { "X-Maurice-Csp-Nonce": "chosen-by-the-client" } });
  expect(await res.text()).not.toContain("chosen-by-the-client");
});

test("the page's scripts run; markup that arrives later does not", async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ baseURL });
  await ctx.addCookies([{ name: "maurice_session", value: state.sessions.theo!, url: baseURL! }]);
  const page = await ctx.newPage();
  await page.goto(`${G}/notes/kansai-journal`);
  // Ours: the theme script ran before paint and the toggle answers.
  const html = page.locator("html");
  await expect(html).toHaveClass(/\b(dark|light)\b/);
  const before = await html.getAttribute("class");
  await page.locator("[data-theme-toggle]").first().click();
  await expect(html).not.toHaveClass(before!);
  // Not ours: what a note that slipped through the cleaning would amount to.
  const ran = await page.evaluate(async () => {
    const w = window as unknown as { __handler?: boolean; __script?: boolean; __url?: boolean };
    const box = document.createElement("div");
    box.innerHTML = '<img src="/nowhere.png" onerror="window.__handler = true"><a id="js-url" href="javascript:window.__url = true">x</a>';
    document.body.appendChild(box);
    const script = document.createElement("script");
    script.textContent = "window.__script = true";
    document.body.appendChild(script);
    (document.getElementById("js-url") as HTMLAnchorElement).click();
    await new Promise((r) => setTimeout(r, 500));
    return { handler: !!w.__handler, script: !!w.__script, url: !!w.__url };
  });
  expect(ran).toEqual({ handler: false, script: false, url: false });
  await ctx.close();
});
