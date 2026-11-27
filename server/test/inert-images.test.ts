/**
 * An image served from the household's origin — a member's, or one relayed
 * from the web — is never something the browser runs there: a bitmap is a
 * picture, and anything else (an SVG is a document that can carry script) is
 * served sandboxed.
 */
import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.MAURICE_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), "maurice-inert-"));
const { inertHeaders } = await import("../src/services/images");

const SANDBOX = /^sandbox;/;

test("INV-WEB-03 a bitmap is served as a picture, anything else sandboxed", () => {
  for (const type of ["image/png", "image/jpeg", "image/webp", "image/gif", "IMAGE/PNG; charset=binary"]) {
    const h = inertHeaders(type);
    expect(h["X-Content-Type-Options"]).toBe("nosniff");
    expect(h["Content-Security-Policy"]).toBeUndefined();
  }
  for (const type of ["image/svg+xml", "image/svg+xml; charset=utf-8", "application/octet-stream", "image/x-anything", "text/html"]) {
    const h = inertHeaders(type);
    expect(h["X-Content-Type-Options"]).toBe("nosniff");
    expect(h["Content-Security-Policy"]).toMatch(SANDBOX);
  }
});
