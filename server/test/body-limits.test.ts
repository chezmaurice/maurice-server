/**
 * What a request, a page or an archive may make the server hold, before it is
 * read whole.
 *
 *  - A request body is capped by its route: small before sign-in, ordinary on
 *    a signed-in route, large only where an archive, a book or a repository
 *    arrives — with or without a Content-Length (middleware/bodyCap.ts), and
 *    the cap is in place before anything that reads a body.
 *  - A zip entry (an EPUB's page) inflates to a bounded size, on the server's
 *    one thread.
 *  - A web page fetched for a member is read no further than its cap, with or
 *    without a Content-Length.
 *  - A member archive says what it unpacks to before it is unpacked.
 */
import { expect, test } from "bun:test";
import { Hono } from "hono";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";

const { bodyCap, bodyCapFor, PUBLIC_CAP, DEFAULT_CAP } = await import("../src/middleware/bodyCap");
const { ZipReader, ZipError, MAX_ENTRY_BYTES } = await import("../data-api/services/zipReader");
const { readTextCapped } = await import("../data-api/services/articleExtract");
const { archiveListing } = await import("../src/services/memberArchive");

const MB = 1024 * 1024;

function app() {
  const a = new Hono();
  a.use("/*", bodyCap);
  a.post("/*", async (c) => c.json({ got: (await c.req.text()).length }));
  return a;
}

/** A body sent in chunks, without a Content-Length. */
function chunked(bytes: number): ReadableStream<Uint8Array> {
  let left = bytes;
  return new ReadableStream({
    pull(ctl) {
      if (left <= 0) return ctl.close();
      const n = Math.min(left, 256 * 1024);
      left -= n;
      ctl.enqueue(new Uint8Array(n).fill(120));
    },
  });
}

test("before sign-in, a body larger than the public cap is refused, with or without a Content-Length", async () => {
  const a = app();
  const big = "x".repeat(PUBLIC_CAP + 1);
  expect((await a.request("/api/auth/login", { method: "POST", body: big })).status).toBe(413);
  expect((await a.request("/token", { method: "POST", body: big })).status).toBe(413);
  const res = await a.request("/api/auth/login", { method: "POST", body: chunked(PUBLIC_CAP + 1), duplex: "half" } as RequestInit);
  expect(res.status).toBe(413);
  expect((await a.request("/api/auth/login", { method: "POST", body: "x".repeat(1000) })).status).toBe(200);
});

test("a signed-in route takes an ordinary body and refuses one past the default cap", async () => {
  const a = app();
  expect((await a.request("/api/conversations/c1/messages", { method: "POST", body: "x".repeat(2 * MB) })).status).toBe(200);
  const res = await a.request("/api/conversations/c1/messages", { method: "POST", body: chunked(DEFAULT_CAP + 1), duplex: "half" } as RequestInit);
  expect(res.status).toBe(413);
});

test("only the routes that receive files get more than the default", () => {
  expect(bodyCapFor("/api/import/chatgpt")).toBeGreaterThan(DEFAULT_CAP);
  expect(bodyCapFor("/api/me/import")).toBeGreaterThan(DEFAULT_CAP);
  expect(bodyCapFor("/api/files")).toBeGreaterThan(DEFAULT_CAP);
  expect(bodyCapFor("/git/anna.git/git-receive-pack")).toBeGreaterThan(DEFAULT_CAP);
  expect(bodyCapFor("/api/me/sessions/close-others")).toBe(DEFAULT_CAP);
  expect(bodyCapFor("/api/importx")).toBe(DEFAULT_CAP);
  expect(bodyCapFor("/api/auth/enroll")).toBe(PUBLIC_CAP);
  expect(bodyCapFor("/api/auth")).toBe(PUBLIC_CAP);
});

test("the server puts the cap in place before anything reads a body", () => {
  const src = fs.readFileSync(path.join(import.meta.dir, "..", "index.ts"), "utf8");
  const cap = src.indexOf('app.use("/*", bodyCap)');
  expect(cap).toBeGreaterThan(-1);
  for (const later of ['app.use("/*", proxyAuth)', 'app.post("/export/', 'app.route("/api/auth"', 'app.route("/api/import"']) {
    expect([later, src.indexOf(later) > cap]).toEqual([later, true]);
  }
});

/** A one-entry zip whose entry is `bytes` zeros, deflated. */
function zipOfZeros(name: string, bytes: number): Buffer {
  const data = deflateRawSync(Buffer.alloc(bytes));
  const n = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18); local.writeUInt32LE(bytes, 22); local.writeUInt16LE(n.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20); central.writeUInt32LE(bytes, 24); central.writeUInt16LE(n.length, 28);
  central.writeUInt32LE(0, 42);
  const cdOffset = 30 + n.length + data.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(46 + n.length, 12); end.writeUInt32LE(cdOffset, 16);
  return Buffer.concat([local, n, data, central, n, end]);
}

test("a zip entry that inflates past its cap is refused, not inflated", () => {
  const ok = new ZipReader(zipOfZeros("OEBPS/page.xhtml", 1 * MB));
  expect(ok.read("OEBPS/page.xhtml")!.length).toBe(1 * MB);
  const bomb = new ZipReader(zipOfZeros("OEBPS/page.xhtml", MAX_ENTRY_BYTES + MB));
  expect(() => bomb.read("OEBPS/page.xhtml")).toThrow(ZipError);
});

test("a page is read no further than its cap, with or without a Content-Length", async () => {
  const cap = 1 * MB;
  expect(await readTextCapped(new Response("hello"), cap)).toBe("hello");
  await expect(readTextCapped(new Response(chunked(cap + 1)), cap)).rejects.toThrow(/too large/);
  await expect(readTextCapped(new Response("x", { headers: { "content-length": String(cap + 1) } }), cap)).rejects.toThrow(/too large/);
});

test("a member archive says what it unpacks to before it is unpacked", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maurice-archive-size-"));
  try {
    fs.mkdirSync(path.join(dir, "in", "maurice"), { recursive: true });
    fs.writeFileSync(path.join(dir, "in", "maurice", "big.json"), Buffer.alloc(20 * MB));
    fs.writeFileSync(path.join(dir, "in", "manifest.json"), "{}");
    const out = path.join(dir, "a.tar.gz");
    expect(Bun.spawnSync(["tar", "-czf", out, "-C", path.join(dir, "in"), "."]).exitCode).toBe(0);
    expect(fs.statSync(out).size).toBeLessThan(1 * MB);
    const { bytes, entries } = archiveListing(out);
    expect(bytes).toBeGreaterThanOrEqual(20 * MB);
    expect(entries).toBeGreaterThanOrEqual(3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
