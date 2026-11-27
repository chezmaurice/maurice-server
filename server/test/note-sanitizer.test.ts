/**
 * INV-WEB-02 — what a note carries as HTML is cleaned before it is shown, and
 * stays clean once a browser has read it.
 *
 * The cleaning works on a tree and the browser reads text: the check here is
 * made on the far side, by parsing what the cleaning wrote the way a browser
 * would and looking at the elements that come out. A handler or a script that
 * is only born at that second reading is caught here and nowhere else.
 *
 * It runs the site's own pipeline, so it needs web/node_modules; where that
 * is missing the suite says so and skips rather than pass for nothing.
 */
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const WEB = path.resolve(import.meta.dir, "../../web");
const ready = fs.existsSync(path.join(WEB, "node_modules", "rehype-sanitize"));
if (!ready) console.warn("[note-sanitizer] web/node_modules missing — the suite is SKIPPED, not passed");

type Clean = (html: string) => string;
type Render = (md: string) => Promise<string>;
let sanitizeHtml: Clean = (h) => h;
let renderNote: Render = async (m) => m;
let parseFragment: (html: string) => any = () => ({});

if (ready) {
  const lib = await import(path.join(WEB, "src/lib/sanitize.ts"));
  const { createMarkdownProcessor } = await import(path.join(WEB, "node_modules/@astrojs/markdown-remark/dist/index.js"));
  ({ parseFragment } = await import(path.join(WEB, "node_modules/parse5/dist/index.js")));
  sanitizeHtml = lib.sanitizeHtml;
  const md = await createMarkdownProcessor({ rehypePlugins: lib.sanitizeNotePlugins });
  renderNote = async (source) => (await md.render(source)).code;
}

const FORBIDDEN = new Set(["script", "iframe", "object", "embed", "base", "meta", "link", "form", "style", "template", "math"]);

/** What a browser would find active in this HTML. */
function active(html: string): string[] {
  const found: string[] = [];
  const walk = (node: any) => {
    if (node.tagName) {
      if (FORBIDDEN.has(node.tagName)) found.push(`<${node.tagName}>`);
      for (const a of node.attrs ?? []) {
        if (/^on/i.test(a.name)) found.push(`${node.tagName} ${a.name}`);
        if (/^\s*javascript:/i.test(String(a.value).replace(/[\t\n\r]/g, ""))) found.push(`${node.tagName} ${a.name}=javascript:`);
      }
    }
    if (node.nodeName === "#comment") found.push("comment");
    for (const child of node.childNodes ?? []) walk(child);
    if (node.content) walk(node.content);
  };
  walk(parseFragment(html));
  return found;
}

/** Every element and attribute a browser would find, whatever their nesting. */
function inventory(html: string): string[] {
  const found: string[] = [];
  const walk = (node: any) => {
    if (node.tagName) {
      found.push(node.tagName);
      for (const a of node.attrs ?? []) found.push(`${node.tagName} ${a.name}=${a.value}`);
    }
    for (const child of node.childNodes ?? []) walk(child);
    if (node.content) walk(node.content);
  };
  walk(parseFragment(html));
  return found.sort();
}

const HANDLER = "<img src=x onerror=alert(1)>";

// Markup whose meaning depends on what surrounds it: each case puts a closing
// tag inside an attribute, where it is harmless until the element around it
// starts being read as plain text.
const CONTEXT_CASES = [
  `<math><title><a title="</title>${HANDLER}">x</a></title></math>`,
  `<math><svg><desc><title><a title="</title>${HANDLER}">x</a></title></desc></svg></math>`,
  `<math><svg><title><title><a title="</title>${HANDLER}">x</a></title></title></svg></math>`,
  `<svg><desc><math><title><a title="</title>${HANDLER}">x</a></title></math></desc></svg>`,
  `<svg><title><math><title><a title="</title>${HANDLER}">x</a></title></math></title></svg>`,
  `<svg><foreignObject><math><title><a title="</title>${HANDLER}">x</a></title></math></foreignObject></svg>`,
  `<math><annotation-xml encoding="text/html"><title><a title="</title>${HANDLER}">x</a></title></annotation-xml></math>`,
  `<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;/mglyph&gt;&lt;img src=1 onerror=alert(1)&gt;">`,
  `<title><a title="</title>${HANDLER}">x</a></title>`,
  `<svg><title><a title="</title>${HANDLER}">x</a></title></svg>`,
  `<svg><style><a title="</style>${HANDLER}"></style></svg>`,
  `<noscript><p title="</noscript>${HANDLER}">`,
  `<textarea><a title="</textarea>${HANDLER}">`,
  `<xmp><a title="</xmp>${HANDLER}">`,
  `<style><a title="</style>${HANDLER}">`,
  `<select><option><a title="</option></select>${HANDLER}">`,
  `<img src="x" title="--><script>alert(1)</script>">`,
  `<!-->${HANDLER}-->`,
  `<svg><title><![CDATA[</title>${HANDLER}]]></title></svg>`,
  `<details open ontoggle=alert(1)>x</details>`,
  `<a href="java&#9;script:alert(1)">x</a>`,
  `<svg><a xlink:href="javascript:alert(1)"><text>x</text></a></svg>`,
  `<button formaction="javascript:alert(1)" type="submit">x</button>`,
];

describe.skipIf(!ready)("INV-WEB-02 — a note's HTML is still clean after a browser reads it", () => {
  test("fragments: nothing active is born at the second reading", () => {
    for (const input of CONTEXT_CASES) {
      expect({ input, active: active(sanitizeHtml(input)) }).toEqual({ input, active: [] });
    }
  });

  test("notes: the same through the markdown pipeline", async () => {
    for (const input of CONTEXT_CASES) {
      expect({ input, active: active(await renderNote(input)) }).toEqual({ input, active: [] });
    }
  });

  test("MathML goes with what it holds", () => {
    expect(sanitizeHtml("avant<math><mi>x</mi><title>t</title></math>après")).toBe("avantaprès");
  });

  test("a caption is kept inside a drawing and nowhere else", () => {
    const svg = '<svg viewBox="0 0 10 10"><title>Un schéma</title><desc>Deux cercles</desc><circle cx="5" cy="5" r="4"></circle></svg>';
    expect(sanitizeHtml(svg)).toBe(svg);
    expect(sanitizeHtml("<p>a</p><title>b</title><desc>c</desc>")).toBe("<p>a</p>bc");
  });

  // The fixed cases are the ones somebody thought of. This draws nested
  // markup at random from the elements whose reading rules differ (foreign
  // content, plain-text elements, tables, selects), with closing tags hidden
  // in attributes and text, and asks two things of each result: nothing
  // active after a second reading, and a second cleaning that removes
  // nothing — if the cleaning finds something to take out of its own result,
  // a browser read that result differently from the tree that was checked.
  // (Nesting may move: a button closes the button it is written in.)
  test("random nesting: clean, and nothing left to clean", () => {
    let seed = 20261124;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const pick = <T,>(list: T[]): T => list[Math.floor(rnd() * list.length)];
    const tags = [
      "math", "svg", "title", "desc", "style", "script", "textarea", "noscript", "xmp", "select", "option",
      "table", "tr", "td", "p", "a", "div", "foreignObject", "annotation-xml", "mtext", "mi", "mglyph",
      "malignmark", "g", "text", "template", "noembed", "noframes", "iframe", "plaintext", "button",
      "details", "img", "form", "caption", "li", "ul", "pre", "font", "b", "span", "input", "object",
      "optgroup", "image", "path",
    ];
    const closers = [
      "</title>", "</style>", "</script>", "</textarea>", "</svg>", "</math>", "</desc>", "-->", "</xmp>",
      "</noscript>", "</select>", "</template>", "]]>", "</p>", "</table>", "</iframe>", "</a>",
    ];
    const attribute = () => {
      const r = rnd();
      if (r < 0.45) return ` title="${pick(closers)}${HANDLER}"`;
      if (r < 0.55) return ` id='${pick(closers)}${HANDLER}'`;
      if (r < 0.62) return ' encoding="text/html"';
      if (r < 0.7) return ` class="${pick(closers)}${pick(closers)}${HANDLER}"`;
      if (r < 0.8) return ` data-x="${pick(closers)}${HANDLER}"`;
      return "";
    };
    const markup = (depth: number): string => {
      let out = "";
      const n = 1 + Math.floor(rnd() * 3);
      for (let i = 0; i < n; i++) {
        if (depth > 5 || rnd() < 0.1) {
          out += pick(["x", "<!--", "<![CDATA[", pick(closers), "&lt;/title&gt;&lt;img src=x onerror=alert(1)&gt;", `<!-- ${pick(closers)}${HANDLER}`]);
          continue;
        }
        const tag = pick(tags);
        out += `<${tag}${attribute()}>${markup(depth + 1)}${rnd() < 0.8 ? `</${tag}>` : ""}`;
      }
      return out;
    };
    for (let i = 0; i < 3000; i++) {
      const input = markup(0);
      const once = sanitizeHtml(input);
      expect({ input, active: active(once) }).toEqual({ input, active: [] });
      expect({ input, kept: inventory(sanitizeHtml(once)) }).toEqual({ input, kept: inventory(once) });
    }
  });
});
