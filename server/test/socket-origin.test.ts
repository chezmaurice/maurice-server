/**
 * INV-AUTH-12 — a live socket opened with nothing but the browser's cookie is
 * opened by a page of this household. The page of another site, another
 * household of the same domain included, does not listen as the reader.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { socketOriginIsOurs } from "../src/services/corsOrigin";
import { startHousehold, type Household, type Member } from "./_household";

describe("INV-AUTH-12 — whose page a socket's origin is", () => {
  const host = "coline.maurice.example";
  test("this household's own pages, and what is not a page", () => {
    expect(socketOriginIsOurs(undefined, host)).toBe(true);
    expect(socketOriginIsOurs(null, host)).toBe(true);
    expect(socketOriginIsOurs("https://coline.maurice.example", host)).toBe(true);
    expect(socketOriginIsOurs("http://192.168.1.20:3001", "192.168.1.20:3001")).toBe(true);
    // The web UI in development, on another port of the same machine.
    expect(socketOriginIsOurs("http://localhost:4321", "localhost:3001")).toBe(true);
  });

  test("nobody else's", () => {
    for (const origin of [
      "https://basile.maurice.example", // another household, same site for SameSite
      "https://chezmaurice.eu",
      "https://coline.maurice.example.example.com",
      "https://notcoline.maurice.example",
      "https://example.com",
      "null", // a sandboxed frame, a file
      "file://",
      "https://coline.maurice.example/path",
      "nonsense",
    ]) {
      expect(`${origin} ${socketOriginIsOurs(origin, host)}`).toBe(`${origin} false`);
    }
    expect(socketOriginIsOurs("https://coline.maurice.example", "")).toBe(false);
  });
});

describe("INV-AUTH-12 — the running server", () => {
  let house: Household;
  let ada: Member;
  beforeAll(async () => {
    house = await startHousehold();
    ada = await house.join("ada");
  }, 60_000);
  afterAll(async () => { await house?.stop(); });

  /** Open /api/me/ws and say whether the server let the socket in. */
  function open(headers: Record<string, string>, query = ""): Promise<"open" | "refused"> {
    return new Promise((resolve) => {
      const ws = new WebSocket(house.base.replace("http", "ws") + "/api/me/ws" + query, { headers } as any);
      const done = (r: "open" | "refused") => { resolve(r); try { ws.close(); } catch {} };
      ws.onopen = () => done("open");
      ws.onerror = () => done("refused");
      ws.onclose = () => done("refused");
      setTimeout(() => done("refused"), 5000);
    });
  }
  const cookie = () => ({ Cookie: `maurice_session=${ada.token}` });
  const own = () => new URL(house.base).origin;

  test("with the cookie alone: this household's page, or no page", async () => {
    expect(await open({ ...cookie(), Origin: own() })).toBe("open");
    expect(await open(cookie())).toBe("open");
  });

  test("with the cookie alone: another site's page is refused", async () => {
    for (const Origin of ["https://basile.maurice.example", "https://example.com", "null"]) {
      expect(`${Origin} ${await open({ ...cookie(), Origin })}`).toBe(`${Origin} refused`);
    }
  });

  test("a socket that shows its own token is the client's, whatever page opened it", async () => {
    expect(await open({ Authorization: `Bearer ${ada.token}`, Origin: "https://example.com" })).toBe("open");
    expect(await open({ Origin: "https://example.com" }, `?token=${ada.token}`)).toBe("open");
  });

  test("no credential, no socket", async () => {
    expect(await open({ Origin: own() })).toBe("refused");
  });
});
