/**
 * Which origins may call the API with a member's cookie. The comparison is on
 * the whole host: look-alike names get nothing, and neither does another
 * household under the same domain.
 */
import { expect, test } from "bun:test";
import { corsOrigin } from "../src/services/corsOrigin";

const HOST = "martin.chezmaurice.eu";

test("INV-AUTH-12 the origins the apps and the home network use are allowed", () => {
  for (const o of [
    "https://chezmaurice.eu",
    "https://www.chezmaurice.eu",
    "http://localhost:4321",
    "http://127.0.0.1:3001",
    "http://192.168.1.20:3001",
    "https://mini.tail1234.ts.net",
    "http://mini.tail1234.ts.net:3001",
  ]) expect(corsOrigin(o, HOST)).toBe(o);
  expect(corsOrigin(undefined, HOST)).toBe("*");
});

test("INV-AUTH-12 a name that only looks like an allowed one gets nothing", () => {
  for (const o of [
    "https://claude.ai",
    "https://app.claude.ai",
    "https://example.com",
    "http://localhost.example.com",
    "http://192.168.example.com",
    "http://192.168.1.20.example.com",
    "https://x.ts.net.example.com",
    "https://notchezmaurice.eu",
    "http://chezmaurice.eu",
    "null",
    "not an origin",
    "https://chezmaurice.eu/path",
  ]) expect(corsOrigin(o, HOST)).toBe("");
});

test("INV-ISO-11 another household on the same domain is not an allowed origin", () => {
  expect(corsOrigin("https://dupont.chezmaurice.eu", HOST)).toBe("");
  expect(corsOrigin("https://martin.chezmaurice.eu:8443", HOST)).toBe("https://martin.chezmaurice.eu:8443");
});
