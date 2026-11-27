import { promises as fs } from "node:fs";
import { pageNonce } from "../../src/services/csp";
import path from "node:path";

import type { BookMetadata, ChapterInfo } from "./calibre";

const TEMPLATE_PATH =
  process.env.CALIBRE_ARTIFACT_TEMPLATE ??
  path.resolve(
    process.cwd(),
    "../tools/calibre/templates/book_browser.html",
  );

let cachedTemplate: string | null = null;

async function loadTemplate(): Promise<string> {
  if (cachedTemplate) {
    return cachedTemplate;
  }

  cachedTemplate = await fs.readFile(TEMPLATE_PATH, "utf-8");
  return cachedTemplate;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * A value written inside the template's `<script>` block: JSON, with the
 * characters that could end the block or the statement written as escapes
 * (`<`, `>`, `&`, U+2028, U+2029). JSON alone leaves `</script>` as it is.
 */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

interface RenderOptions {
  book: BookMetadata;
  chapters: ChapterInfo[];
  apiBaseUrl: string;
  bookId: number;
}

export async function renderBookBrowserArtifact(
  options: RenderOptions,
): Promise<string> {
  return renderBookBrowser(await loadTemplate(), options);
}

/**
 * The template with its `{{…}}` slots filled. What comes from the book (its
 * title, its authors, its chapters' titles) or from the request is data here:
 * HTML-escaped where the template writes it as HTML — a chapter's title too,
 * which the page's script inserts as markup — and `scriptJson` inside the
 * script. The page signs its requests with the reader's session, so the slot
 * that once carried a key from the address is filled with an empty string.
 */
export function renderBookBrowser(template: string, options: RenderOptions): string {
  const { book, chapters, apiBaseUrl, bookId } = options;
  const authors = book.authors.join(", ");

  const chapterPayload = scriptJson(
    chapters.map((chapter) => ({
      index: Number(chapter.index),
      title: escapeHtml(String(chapter.title ?? "")),
      wordCount: Number(chapter.wordCount) || 0,
      hasSummary: Boolean(chapter.hasSummary),
    })),
  );

  const replacements: Record<string, string> = {
    book_title: escapeHtml(book.title),
    authors: escapeHtml(authors),
    chapter_count: `${chapters.length}`,
    api_base_url: scriptJson(apiBaseUrl),
    api_key: scriptJson(""),
    book_id: `${Number(bookId)}`,
    chapters_json: chapterPayload,
  };

  // The template's own script carries the response's nonce (services/csp.ts).
  // It is written into the template before any slot is filled, so nothing that
  // comes from the book or the request can end up inside a tag that has it.
  const nonce = pageNonce();
  const blessed = nonce ? template.replace(/<script(?=[\s>])/g, `<script nonce="${nonce}"`) : template;

  // One pass, with a function: a value is never read as a replacement pattern
  // (`$&`), and a slot's name inside a value is not filled in turn.
  return blessed.replace(/{{(\w+)}}/g, (slot, key: string) => (key in replacements ? replacements[key] : slot));
}
