/** An electronic invoice (UBL, what Peppol carries) may hold the PDF its
 *  issuer made for people to look at. */
const EMBEDDED = /<(?:[\w-]+:)?EmbeddedDocumentBinaryObject\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?EmbeddedDocumentBinaryObject>/g;

/** That PDF, or null. */
export function pdfInside(xml: string): Buffer | null {
  for (const m of xml.matchAll(EMBEDDED)) {
    const b = Buffer.from(m[1]!.replace(/\s/g, ""), "base64");
    if (b.subarray(0, 5).toString("latin1") === "%PDF-") return b;
  }
  return null;
}
