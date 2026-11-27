/**
 * The book browser page (data-api/services/calibreArtifact.ts): what comes
 * from a book or from the request is data in it, never markup or script
 * (INV-WEB-02). The page is a template with slots, some inside a `<script>`
 * block; this fills them with hostile values and checks that the page still
 * has the template's scripts and elements, and nothing more.
 */
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const { renderBookBrowser, scriptJson } = await import("../data-api/services/calibreArtifact");

// The slots of tools/calibre/templates/book_browser.html, in the same places.
const FIXTURE = `<!doctype html><html><head><title>{{book_title}}</title></head><body>
<h1 id="bookTitle">{{book_title}}</h1><span id="bookAuthor">{{authors}}</span><span> • {{chapter_count}} chapters</span>
<script>
  const API_BASE = {{api_base_url}};
  const API_KEY = {{api_key}};
  const BOOK_ID = {{book_id}};
  const chapters = {{chapters_json}};
</script></body></html>`;

const real = resolve(import.meta.dir, "../../tools/calibre/templates/book_browser.html");
const templates: [string, string][] = [["fixture", FIXTURE]];
if (existsSync(real)) templates.push(["the shipped template", readFileSync(real, "utf8")]);

const HOSTILE = [
  `</script><script>alert(1)</script>`,
  `</ScRiPt ><img src=x onerror=alert(1)>`,
  `<!--<script>`,
  `"; alert(1); //`,
  `\u2028alert(1)\u2029`,
  `$&$'$\`{{api_key}}{{chapters_json}}`,
  `<svg onload=alert(1)>`,
  `&lt;/script&gt;`,
];

const count = (text: string, re: RegExp) => (text.match(re) ?? []).length;

function render(template: string, evil: string) {
  return renderBookBrowser(template, {
    book: { id: 7, title: evil, authors: [evil, "B"], tags: [], formats: [], series: null, description: evil } as any,
    chapters: [{ index: 0, title: evil, slug: "c0", wordCount: 12, hasSummary: true, summaryWordCount: 3 }],
    apiBaseUrl: `https://foyer.test/${evil}`,
    bookId: 7,
  });
}

for (const [name, template] of templates) {
  test(`${name}: a hostile value opens no script and no element`, () => {
    const scripts = count(template, /<script/gi);
    const closings = count(template, /<\/script/gi);
    const tags = count(template, /<[a-z!/]/gi);
    expect(scripts).toBeGreaterThan(0);
    for (const evil of HOSTILE) {
      const html = render(template, evil);
      expect(count(html, /<script/gi)).toBe(scripts);
      expect(count(html, /<\/script/gi)).toBe(closings);
      expect(count(html, /<[a-z!/]/gi)).toBe(tags); // not one tag more than the template has
      // Every slot is filled; a slot's name inside a value stays as it was written (checked as data below).
      if (!evil.includes("{{")) expect(html).not.toContain("{{");
      // Inside a script the two line separators end a statement; in the page's text they are harmless.
      for (const block of html.match(/<script[^>]*>[\s\S]*?<\/script/gi) ?? []) expect(block).not.toMatch(/[\u2028\u2029]/);
    }
  });

  test(`${name}: the script block still holds the values, as data`, () => {
    for (const evil of HOSTILE) {
      const html = render(template, evil);
      const base = html.match(/const API_BASE = (.*);/)![1];
      expect(JSON.parse(base)).toBe(`https://foyer.test/${evil}`);
      const chapters = JSON.parse(html.match(/const chapters = (.*);/)![1]);
      expect(chapters).toHaveLength(1);
      // The page's script writes a chapter's title as markup: it arrives escaped.
      expect(chapters[0].title).not.toMatch(/[<>"']/);
      // The slot that once carried a key from the address, where a template still has it, holds nothing.
      if (template.includes("{{api_key}}")) expect(html).toMatch(/const API_KEY = "";/);
      expect(html).toMatch(/const BOOK_ID = 7;/);
    }
  });
}

test("scriptJson: valid JSON that cannot end a script block or a statement", () => {
  for (const evil of HOSTILE) {
    const out = scriptJson({ v: evil });
    expect(out).not.toMatch(/[<>&\u2028\u2029]/);
    expect(JSON.parse(out)).toEqual({ v: evil });
  }
});

test("the page takes nothing from the request's address but the book's number", () => {
  const route = readFileSync(resolve(import.meta.dir, "../data-api/routes/calibre/books.ts"), "utf8");
  const handler = route.slice(route.indexOf('books.get("/:bookId/browser"'), route.indexOf("function deriveApiBaseUrl"));
  expect(handler).not.toMatch(/req\.query\(|req\.header\(/);
});
