/**
 * INV-WEB-06 — a garden page leaves with a content security policy that runs
 * only the page's own scripts. (What a browser does with it is checked in
 * web/e2e/csp.spec.ts; this is the policy itself and where it goes.)
 */
import { describe, expect, test } from "bun:test";
import { newNonce, pagePolicy, policyHeaderName, withPagePolicy } from "../src/services/csp";

const page = (headers: Record<string, string> = {}) =>
  new Response("<!doctype html><p>x</p>", { headers: { "content-type": "text/html; charset=utf-8", ...headers } });

describe("INV-WEB-06 — the policy of a garden page", () => {
  test("scripts: this origin and the nonce, nothing inline, no eval", () => {
    const script = pagePolicy("N").split("; ").find((d) => d.startsWith("script-src"));
    expect(script).toBe("script-src 'self' 'nonce-N'");
    expect(pagePolicy("N")).not.toContain("unsafe-eval");
    expect(pagePolicy("N")).not.toMatch(/script-src[^;]*(\*|https:|data:|unsafe-inline)/);
  });

  test("no plugin, no foreign base, form target or frame", () => {
    const policy = pagePolicy("N").split("; ");
    for (const d of ["default-src 'self'", "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'self'", "connect-src 'self'"]) {
      expect(policy).toContain(d);
    }
  });

  test("a nonce is drawn afresh and cannot be guessed", () => {
    const seen = new Set(Array.from({ length: 200 }, () => newNonce()));
    expect(seen.size).toBe(200);
    for (const n of seen) expect(n).toMatch(/^[A-Za-z0-9+/]{24}$/);
  });

  test("a page gets the policy; what is not a page is left alone", () => {
    expect(withPagePolicy(page(), "N", undefined).headers.get("content-security-policy")).toBe(pagePolicy("N"));
    const asset = new Response("x", { headers: { "content-type": "text/javascript" } });
    expect(withPagePolicy(asset, "N", undefined).headers.get("content-security-policy")).toBeNull();
  });

  test("the engine's own word on the subject does not stand", () => {
    const res = withPagePolicy(page({ "content-security-policy": "script-src *" }), "N", undefined);
    expect(res.headers.get("content-security-policy")).toBe(pagePolicy("N"));
  });

  test("status and body go through unchanged", async () => {
    const res = withPagePolicy(new Response("gone", { status: 404, headers: { "content-type": "text/html" } }), "N", undefined);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("gone");
  });

  test("report-only reports without refusing; off sends nothing; the default enforces", () => {
    expect(policyHeaderName(undefined)).toBe("Content-Security-Policy");
    expect(policyHeaderName("anything")).toBe("Content-Security-Policy");
    expect(policyHeaderName("report-only")).toBe("Content-Security-Policy-Report-Only");
    expect(policyHeaderName("off")).toBeNull();
    const reported = withPagePolicy(page(), "N", "report-only");
    expect(reported.headers.get("content-security-policy")).toBeNull();
    expect(reported.headers.get("content-security-policy-report-only")).toBe(pagePolicy("N"));
    expect(withPagePolicy(page(), "N", "off").headers.get("content-security-policy")).toBeNull();
  });
});
