// INV-WEB-07 — the garden engine is asked only for pages. The endpoints
// the framework adds to every server build (image optimiser, server islands,
// actions) are used by no page of ours and are not forwarded; a Host header
// that is not a host name is not forwarded either.

import { expect, test } from "bun:test";
import { isEngineInternal, isPlainHost } from "../src/services/enginePaths";

test("the framework's own endpoints are not the engine's to answer", () => {
  for (const p of [
    "/_image", "/_image/", "/_image?href=x".split("?")[0]!, "//_image", "/_IMAGE", "/%5Fimage", "/_im%61ge", "/\\_image",
    "/_server-islands/Card", "/_server-islands", "/_actions/save", "/_actions",
  ]) expect(isEngineInternal(p)).toBe(true);
});

test("pages and the engine's assets pass", () => {
  for (const p of ["/", "/notes/a", "/fr/notes/a", "/_astro/index.abc.css", "/_imagery", "/notes/_image", "/images/a.png", "/_actionsheet"]) {
    expect(isEngineInternal(p)).toBe(false);
  }
});

test("a Host header is a host name and an optional port", () => {
  for (const h of [undefined, "maison.example", "maison.example:443", "127.0.0.1:3001", "[::1]:3001", "localhost"]) expect(isPlainHost(h)).toBe(true);
  for (const h of ["maison.example:99999", "maison.example:abc", "maison.example:", "a/b", "a b", "evil.example@maison.example", "maison.example:80:80", "-a.example", "a".repeat(300)]) {
    expect(isPlainHost(h)).toBe(false);
  }
});
