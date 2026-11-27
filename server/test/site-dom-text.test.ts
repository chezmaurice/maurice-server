/**
 * INV-WEB-02: what a member wrote reaches the page as text. Two scripts of the
 * site build nodes from data — the card that replaces a link to a map of
 * content, and the search results — and neither may hand that data to the
 * browser as markup.
 */
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const WEB = path.resolve(import.meta.dir, "../../web");
const read = (f: string) => fs.readFileSync(path.join(WEB, f), "utf8");

/** Every `x.innerHTML = …` statement of a source, up to its semicolon. */
const assignments = (src: string) => [...src.matchAll(/\.innerHTML\s*=\s*([^;]*);/g)].map((m) => m[1]!.trim());

describe("INV-WEB-02: data is text in the pages' own scripts", () => {
  test("the card of a map of content writes its title and description as text", () => {
    const src = read("themes/default/views/NoteDetail.astro");
    for (const value of assignments(src)) {
      // Only a literal: this page's own markup, with nothing joined to it.
      expect(value).toMatch(/^'[^']*'$/);
    }
    expect(src).toContain("titleWrap.textContent = moc.title");
    expect(src).toContain("p.textContent = moc.description");
    // An address inside url() is quoted and cannot close it.
    expect(src).not.toContain("'url(' + moc.image + ')'");
  });

  test("the search results are built as nodes", () => {
    const src = read("src/components/SearchWidget.astro");
    for (const value of assignments(src)) expect(value).toBe("''");
    expect(src).toContain("title.textContent = item.title");
    expect(src).toContain("a.setAttribute('href'");
  });
});
