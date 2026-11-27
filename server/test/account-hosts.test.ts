/**
 * INV-IA-07: a request the server makes for a member reaches neither its own
 * loopback, nor a private network, nor the host's metadata service, redirects
 * included. The address of a contacts server and the host of a mailbox are a
 * member's to give: they are held to public hosts, a login follows a redirect
 * only within the site it was sent to, and a refusal says nothing of what was
 * found there.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.MAURICE_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), "maurice-account-hosts-"));

const hosts = await import("../src/services/accountHosts");
const dav = await import("../src/services/carddav");
const mail = await import("../src/services/mailAccounts");

afterEach(() => { delete process.env.MAURICE_PRIVATE_ACCOUNT_HOSTS; });
afterAll(() => dav.setCardDavFetcher(null));

describe("INV-IA-07: an account's host is a public one", () => {
  const PRIVATE = [
    "http://127.0.0.1:3001/", "https://127.0.0.1/", "http://[::1]/", "http://10.0.0.5/dav", "http://192.168.1.1/",
    "http://172.16.4.4/", "http://169.254.169.254/latest/meta-data/", "http://100.64.0.1/", "http://0.0.0.0/",
    "ftp://203.0.113.9/", "not a url",
  ];
  test("addresses of the machine, the home network and the host's metadata are refused, without a word on why", async () => {
    for (const url of PRIVATE) {
      const err = await hosts.assertAccountUrl(url).then(() => null, (e) => e as Error);
      expect({ url, refused: err instanceof hosts.AccountHostError }).toEqual({ url, refused: true });
      expect(err!.message).toBe("that address is not one this household may call");
    }
    await hosts.assertAccountUrl("https://203.0.113.9/dav/");   // a public address passes, no lookup needed
  });

  test("a host the operator named may be private; nothing else is opened by it", async () => {
    process.env.MAURICE_PRIVATE_ACCOUNT_HOSTS = "127.0.0.1, nas.home.example";
    await hosts.assertAccountUrl("http://127.0.0.1:5232/");
    expect(hosts.privateHostAllowed("NAS.home.example")).toBe(true);
    await expect(hosts.assertAccountUrl("http://10.0.0.5/")).rejects.toThrow(hosts.AccountHostError);
    await expect(hosts.assertAccountHost("192.168.1.10")).rejects.toThrow(hosts.AccountHostError);
    await hosts.assertAccountHost("127.0.0.1");
  });

  test("the same site, and nothing wider", () => {
    for (const [a, b] of [["contacts.icloud.com", "p42-contacts.icloud.com"], ["dav.example.com", "example.com"], ["a.b.example.co.uk", "c.example.co.uk"], ["host.example", "HOST.example"]]) {
      expect({ a, b, same: hosts.sameSite(a!, b!) }).toEqual({ a, b, same: true });
    }
    for (const [a, b] of [["example.com", "evil.com"], ["example.co.uk", "evil.co.uk"], ["icloud.com", "icloud.com.evil.example"], ["203.0.113.9", "203.0.113.10"], ["localhost", "example.com"], ["com", "com"].map((x, i) => (i ? "other.com" : x))]) {
      expect({ a, b, same: hosts.sameSite(a!, b!) }).toEqual({ a, b, same: false });
    }
  });
});

describe("INV-IA-07: a contacts server's redirects", () => {
  type Seen = { url: string; auth: string | null };
  function network(routes: Record<string, { status: number; location?: string; body?: string }>) {
    const seen: Seen[] = [];
    const fetcher = async (url: string, init: RequestInit) => {
      seen.push({ url, auth: (init.headers as Record<string, string>).Authorization ?? null });
      const r = routes[url] ?? { status: 404 };
      return new Response(r.body ?? "", { status: r.status, headers: r.location ? { location: r.location } : {} });
    };
    return { seen, fetcher };
  }
  const login = { url: "https://dav.example.com/", username: "anna", password: "app-pw" };

  test("the login does not follow a redirect to another site, nor down to http", async () => {
    const n = network({
      "https://dav.example.com/": { status: 302, location: "https://elsewhere.example.net/collect" },
      "https://elsewhere.example.net/collect": { status: 302, location: "http://dav.example.com/plain" },
      "http://dav.example.com/plain": { status: 302, location: "https://books.example.com/" },
      "https://books.example.com/": { status: 404 },
    });
    dav.setCardDavFetcher(n.fetcher);
    await dav.discoverAddressBooks(login).catch(() => {});
    const auth = Object.fromEntries(n.seen.map((s) => [s.url, s.auth !== null]));
    expect(auth["https://dav.example.com/"]).toBe(true);
    expect(auth["https://elsewhere.example.net/collect"]).toBe(false);   // another site
    expect(auth["http://dav.example.com/plain"]).toBe(false);            // same site, in clear
    expect(auth["https://books.example.com/"]).toBe(true);               // same site again, https
  });

  test("a redirect to an address the household may not call is not followed, and the error says no more than that", async () => {
    const n = network({ "https://dav.example.com/": { status: 302, location: "http://169.254.169.254/latest/meta-data/" } });
    // The real check, on addresses that need no lookup.
    dav.setCardDavFetcher(n.fetcher, async (url) => { if (!url.startsWith("https://dav.example.com/")) await hosts.assertAccountUrl(url); });
    const err = await dav.discoverAddressBooks(login).then(() => null, (e) => e as Error);
    expect(err).toBeInstanceOf(dav.CardDavError);
    expect(err!.message).toBe("the contacts server could not be reached");
    expect(n.seen.map((s) => s.url)).not.toContain("http://169.254.169.254/latest/meta-data/");
  });

  test("a network failure reads the same, whatever it was", async () => {
    dav.setCardDavFetcher(async () => { throw new Error("connect ECONNREFUSED 10.0.0.5:8443"); });
    const err = await dav.discoverAddressBooks(login).then(() => null, (e) => e as Error);
    expect(err!.message).toBe("the contacts server could not be reached");
    expect(err!.message).not.toContain("10.0.0.5");
  });
});

describe("INV-IA-07: a mailbox's host and port", () => {
  test("a private host is refused before anything is tried", async () => {
    for (const h of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "::1", "a host"]) {
      await expect(mail.assertMailHost(h)).rejects.toThrow("that mail server is not one this household may call");
    }
    await mail.assertMailHost(null);            // none given: the provider's own
    await mail.assertMailHost("203.0.113.9");
  });

  test("a mailbox is reached on a mail port, unless the operator named the host", () => {
    const db = require("../src/db").default;
    const M = "account-hosts-member";
    db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, 'M', 'standard')`, [M, M]);
    const input = (port: number, host = "imap.example.com") => ({ address: `anna.${port}@example.com`, password: "pw", host, port });
    for (const port of [22, 80, 3001, 6379, 8710]) expect(() => mail.createMailAccount(M, input(port))).toThrow("a mailbox is reached on port 993 or 143");
    for (const port of [993, 143]) expect(mail.createMailAccount(M, input(port)).port).toBe(port);
    process.env.MAURICE_PRIVATE_ACCOUNT_HOSTS = "127.0.0.1";
    expect(mail.createMailAccount(M, input(1143, "127.0.0.1")).port).toBe(1143);   // a mail bridge on the machine
    expect(() => mail.createMailAccount(M, input(1144, "imap.example.com"))).toThrow("a mailbox is reached on port 993 or 143");
    db.run(`DELETE FROM users WHERE id = ?`, [M]);
  });
});
