/**
 * ISO-10 (dépôts de fichiers) : the household has no route that takes a file
 * from whoever holds a session and writes it under the server's own tree. Two
 * did (`/api/v1/uploads`, `/api/v1/bank-transactions`): they checked neither
 * who was sending nor how much, and nothing in the household read what they
 * wrote. They are gone; a member's files go through the files library, which
 * knows whose they are and counts them against a quota.
 */
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { mountedRoutes } from "./_routes";

describe("ISO-10: no anonymous file deposit", () => {
  test("nothing is mounted under the two retired prefixes", async () => {
    const { routes } = await mountedRoutes();
    const left = routes.filter((r) => /^\/api\/v1\/(uploads|bank-transactions)(\/|$)/.test(r.path));
    expect(left).toEqual([]);
  });

  // The server half of what the owner once explored for himself — health,
  // expenses, tasks, coaching, places, signals, research tracks, dossiers,
  // dashboards — is not part of the household that ships.
  test("none of the private explorations is mounted", async () => {
    const { routes } = await mountedRoutes();
    const gone = /^\/(api\/v1\/(health|tasks|signals|compte|places|coaching|layouts|dashboard|tracks|dossiers|briefing-topics|briefings|research|feeds)|dossiers|tracks|reports)(\/|$)/;
    expect(routes.filter((r) => gone.test(r.path)).map((r) => `${r.method} ${r.path}`)).toEqual([]);
  });

  test("their modules are not in the tree", () => {
    const dir = path.resolve(import.meta.dir, "../data-api/routes");
    expect(fs.existsSync(path.join(dir, "uploads.ts"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "bank-transactions.ts"))).toBe(false);
  });
});
