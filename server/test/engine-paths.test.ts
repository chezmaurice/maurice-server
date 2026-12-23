// INV-WEB-07 — the garden engine is asked only for pages. The endpoints
// the framework adds to every server build (image optimiser, server islands,
// actions) are used by no page of ours and are not forwarded; a Host header
// that is not a host name is not forwarded either.

import { expect, test } from "bun:test";
import { isEngineInternal, isGardenPicture, isPlainHost } from "../src/services/enginePaths";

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

test("a garden's picture is not the engine's to answer, however it is written", () => {
  for (const p of [
    "/images", "/images/", "/images/ada/resources/a.jpg", "/IMAGES/ada/a.jpg", "//images/ada/a.jpg", "/%69mages/ada/a.jpg", "/%2569mages/ada/a.jpg",
    "/images%2fada/a.jpg", "/\\images/ada/a.jpg", "/./images/ada/a.jpg", "/x/..%2fimages/ada/a.jpg", "/x/%2e%2e/images/ada/a.jpg",
  ]) expect({ p, picture: isGardenPicture(p) }).toEqual({ p, picture: true });
  for (const p of ["/", "/notes/images", "/notes/images/a", "/imagery", "/_astro/images/a.png", "/avatars/ada-sq.png", "/favicon.ico", "/notes/100%"]) {
    expect({ p, picture: isGardenPicture(p) }).toEqual({ p, picture: false });
  }
});

test("a Host header is a host name and an optional port", () => {
  for (const h of [undefined, "maison.example", "maison.example:443", "127.0.0.1:3001", "[::1]:3001", "localhost"]) expect(isPlainHost(h)).toBe(true);
  for (const h of ["maison.example:99999", "maison.example:abc", "maison.example:", "a/b", "a b", "evil.example@maison.example", "maison.example:80:80", "-a.example", "a".repeat(300)]) {
    expect(isPlainHost(h)).toBe(false);
  }
});
