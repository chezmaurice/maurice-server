import { describe, expect, test } from "bun:test";
import {
  MAX_PAGE_CHARS, formatWebPage, normalizePageUrl, pageFromHtml, pdfPage, readWebPage, webPageCard,
} from "../src/services/webPage";

/** A small, valid PDF: one page per string, each its text layer. */
function tinyPdf(pages: string[], title = ""): Uint8Array {
  const objects: string[] = [];
  const n = pages.length;
  objects.push(`<< /Type /Catalog /Pages 2 0 R >>`);
  objects.push(`<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + 2 * i} 0 R`).join(" ")}] /Count ${n} >>`);
  objects.push(`<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`);
  pages.forEach((text, i) => {
    const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + 2 * i} 0 R >>`);
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  if (title) objects.push(`<< /Title (${title}) >>`);
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${title ? ` /Info ${objects.length} 0 R` : ""} >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

const para = (n: number, word: string) => Array.from({ length: n }, () => word).join(" ");

describe("read_web_page", () => {
  test("a bare domain is read as https", () => {
    expect(normalizePageUrl(" chezmaurice.eu/tarifs ")).toBe("https://chezmaurice.eu/tarifs");
    expect(normalizePageUrl("http://example.org")).toBe("http://example.org");
    expect(() => normalizePageUrl("")).toThrow();
  });

  test("the household's own network is out of reach", async () => {
    await expect(readWebPage("http://localhost:3001/")).rejects.toThrow(/non-public/);
    await expect(readWebPage("http://192.168.1.10/")).rejects.toThrow(/non-public/);
    await expect(readWebPage("file:///etc/passwd")).rejects.toThrow(/http/);
  });

  test("a landing page is read whole, not cut down to one section", () => {
    const html = `<html><head><title>Maison</title></head><body>
      <section><h1>Une maison</h1><p>${para(30, "accueil")}</p></section>
      <section><h2>Les prix</h2><p>${para(30, "tarif")}</p></section>
      <section><h2>Les questions</h2><p>${para(30, "question")}</p></section>
      <footer>Mentions légales</footer></body></html>`;
    const page = pageFromHtml("https://example.org/", html);
    expect(page.text).toContain("tarif");
    expect(page.text).toContain("question");
    expect(page.text).toContain("## Les prix");
    expect(page.thin).toBe(false);
  });

  test("an article keeps its body without the page around it", () => {
    const html = `<html><head><title>Un article</title></head><body>
      <nav><a href="/">Accueil</a> <a href="/a">Rubrique</a></nav>
      <article><h1>Un article</h1>${Array.from({ length: 8 }, () => `<p>${para(60, "texte")}.</p>`).join("")}</article>
      <footer>Pied de page</footer></body></html>`;
    const page = pageFromHtml("https://example.org/article", html);
    expect(page.text).toContain("texte");
    expect(page.text).not.toContain("Pied de page");
  });

  test("an empty page says so instead of letting the title stand in", () => {
    const page = pageFromHtml("https://app.example.org/", `<html><head><title>App</title></head><body><div id="root"></div><script>boot()</script></body></html>`);
    expect(page.thin).toBe(true);
    expect(formatWebPage(page)).toContain("could not read its content");
  });

  test("a long page is cut, and the cut is said", () => {
    const html = `<html><body>${Array.from({ length: 400 }, () => `<p>${para(20, "longueur")}</p>`).join("")}</body></html>`;
    const page = pageFromHtml("https://example.org/long", html);
    expect(page.cut).toBe(true);
    expect(page.text.length).toBe(MAX_PAGE_CHARS);
    expect(formatWebPage(page)).toContain("[Cut at");
  });

  test("the card is the page, as one web source", () => {
    const page = pageFromHtml("https://www.example.org/x", `<html><head><title>Titre</title><meta property="og:description" content="Résumé"></head><body><p>${para(50, "mot")}</p></body></html>`);
    expect(webPageCard(page)).toEqual({
      card: "sources", origin: "web", count: 1,
      results: [{ title: "Titre", kind: "web", url: "https://www.example.org/x", subtitle: "example.org", snippet: "Résumé" }],
    });
  });

  test("a PDF is read for its text, page after page", async () => {
    const words = (w: string) => Array.from({ length: 30 }, () => w).join(" ");
    const page = await pdfPage("https://site.example/docs/tarifs-2026.pdf", tinyPdf([words("tarif"), words("remise")], "Tarifs 2026"));
    expect(page.pdf).toBe(true);
    expect(page.title).toBe("Tarifs 2026");
    expect(page.description).toBe("PDF, 2 pages");
    expect(page.text).toContain("## Page 1");
    expect(page.text).toContain("## Page 2");
    expect(page.text).toContain("remise remise");
    expect(page.thin).toBe(false);
  });

  test("a PDF without text says it is probably a scan", async () => {
    const page = await pdfPage("https://site.example/scan.pdf", tinyPdf([""]));
    expect(page.title).toBe("scan.pdf");
    expect(page.thin).toBe(true);
    expect(formatWebPage(page)).toContain("probably a scan");
  });

  test("what is not a PDF is refused, not guessed at", async () => {
    await expect(pdfPage("https://site.example/x.pdf", new TextEncoder().encode("<html>nope</html>"))).rejects.toThrow(/PDF could not be read/);
  });
});
