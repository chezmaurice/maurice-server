/**
 * INV-IA-07: an outbound request a member or the model triggers reaches neither
 * loopback, nor a private network, nor the host's metadata service — DNS
 * resolution included (data-api/services/articleExtract.ts, `safeFetch`).
 *
 * Every fetch of an address that came from a member or a page goes through
 * `safeFetch`: link cards, read_web_page, articles, fiches, personal tool
 * servers. These tests state what must hold of it:
 *
 *  1. The address the guard checked is the address the request connects to.
 *     A name that answers a public address to the check and a loopback one to
 *     the connection (a resolver with no cache, a TTL of zero) must not reach
 *     what listens on loopback. The resolver is simulated: the check is told
 *     "localhost" is public, the connection resolves it for real.
 *  2. The non-public ranges are refused however they are written: IPv6 in
 *     brackets, NAT64 and 6to4 wrappings of loopback, benchmarking and
 *     IETF-protocol ranges, the whole of fe80::/10.
 */
import { afterAll, beforeAll, expect, mock, test } from "bun:test";

const PUBLIC = "93.184.216.34";
let pretendPublic = new Set<string>();

// The check's resolver: a name listed here answers a public address, once.
// mock.module replaces the module for every file of the run: keep the real
// function, not the namespace, which the mock updates in place.
const realDns = { ...(await import("node:dns/promises")) };
const realLookup = realDns.lookup as any;
mock.module("node:dns/promises", () => ({
  ...realDns,
  lookup: async (host: string, opts?: any) => {
    if (pretendPublic.has(host)) return opts?.all ? [{ address: PUBLIC, family: 4 }] : { address: PUBLIC, family: 4 };
    return realLookup(host, opts);
  },
}));

const { safeFetch, assertPublicHttpUrl } = await import("../data-api/services/articleExtract");

const SECRET = "ZQLOOPBACK what only the machine itself may read";
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(SECRET) });
});
afterAll(() => {
  server.stop(true);
  pretendPublic = new Set();
});

test("INV-IA-07: a name that resolves public to the check and loopback to the connection does not reach loopback", async () => {
  pretendPublic.add("localhost");
  let body = "";
  try {
    const res = await safeFetch(`http://localhost:${server.port}/`, { signal: AbortSignal.timeout(800) });
    body = await res.text();
  } catch {
    // Refused: what must hold.
  } finally {
    pretendPublic.delete("localhost");
  }
  expect(body).not.toContain(SECRET);
});

test("INV-IA-07: a redirect to such a name does not reach loopback either", async () => {
  const hop = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: () => new Response(null, { status: 302, headers: { location: `http://localhost:${server.port}/` } }),
  });
  // The first hop is itself a public-looking name that leads to the redirect.
  pretendPublic.add("localhost");
  let body = "";
  try {
    const res = await safeFetch(`http://localhost:${hop.port}/`, { signal: AbortSignal.timeout(800) });
    body = await res.text();
  } catch {
    // Refused.
  } finally {
    pretendPublic.delete("localhost");
    hop.stop(true);
  }
  expect(body).not.toContain(SECRET);
});

test("INV-IA-07: non-public ranges are refused however they are written", async () => {
  const refused = [
    "http://[::1]/",
    "http://[::]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:7f00:1]/",
    "http://[64:ff9b::7f00:1]/",        // NAT64 of 127.0.0.1
    "http://[64:ff9b::a9fe:a9fe]/",     // NAT64 of the metadata address
    "http://[2002:7f00:1::]/",          // 6to4 of 127.0.0.1
    "http://[fe90::1]/",                // fe80::/10 beyond the "fe80" prefix
    "http://[febf::1]/",
    "http://198.18.0.1/",               // benchmarking
    "http://198.19.255.1/",
    "http://192.0.0.8/",                // IETF protocol assignments
    "http://127.1/",
    "http://2130706433/",
    "http://0x7f000001/",
    "http://169.254.169.254/",
  ];
  const passed: string[] = [];
  for (const url of refused) {
    try { await assertPublicHttpUrl(url); passed.push(url); } catch { /* refused */ }
  }
  expect(passed).toEqual([]);
});

test("INV-IA-07: a public address is still allowed", async () => {
  await expect(assertPublicHttpUrl("http://93.184.216.34/")).resolves.toBeUndefined();
  await expect(assertPublicHttpUrl("http://[2606:2800:220:1:248:1893:25c8:1946]/")).resolves.toBeUndefined();
});
