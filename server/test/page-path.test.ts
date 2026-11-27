// The path a page reasons about is the one a request for it would carry: a
// static build hands the home page "/index.html", and the links derived from
// it (the other language, the canonical address) must not carry that.

import { expect, test } from "bun:test";
import { pagePath } from "../../web/src/lib/page-path";

test("an index file is the folder it stands for", () => {
  expect(pagePath("/index.html")).toBe("/");
  expect(pagePath("/index")).toBe("/");
  expect(pagePath("/")).toBe("/");
  expect(pagePath("/fr/index.html")).toBe("/fr/");
  expect(pagePath("/g/anna/index.html")).toBe("/g/anna/");
});

test("any other page keeps its path", () => {
  for (const p of ["/notes.html", "/notes/welcome", "/fr/notes/a.html", "/reindex.html", "/notes/index-of-things"]) {
    expect(pagePath(p)).toBe(p);
  }
});
