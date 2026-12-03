import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gardenMembers } from "../src/services/gardenManifest";

describe("garden manifest", () => {
  let dir: string;
  let previous: string | undefined;
  beforeAll(() => {
    previous = process.env.MAURICE_GARDENS_DIR;
    dir = mkdtempSync(join(tmpdir(), "garden-manifest-"));
    process.env.MAURICE_GARDENS_DIR = dir;
  });
  afterAll(() => {
    if (previous === undefined) delete process.env.MAURICE_GARDENS_DIR;
    else process.env.MAURICE_GARDENS_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });

  const write = (manifest: object, at: number) => {
    const path = join(dir, "gardens.json");
    writeFileSync(path, JSON.stringify(manifest));
    utimesSync(path, at, at);
  };

  test("no manifest: no gardens", () => {
    expect(gardenMembers().size).toBe(0);
  });

  test("a garden added after the first read is seen without a restart", () => {
    write({ alice: { base: "/g/alice/" } }, 1_000);
    expect([...gardenMembers()]).toEqual(["alice"]);
    write({ alice: { base: "/g/alice/" }, bob: { base: "/g/bob/" }, root: { base: "/" } }, 2_000);
    expect(gardenMembers().has("bob")).toBe(true);
    expect(gardenMembers().has("root")).toBe(false);
  });

  test("a manifest caught mid-write keeps the last good set", () => {
    writeFileSync(join(dir, "gardens.json"), "{\"alice\": ");
    utimesSync(join(dir, "gardens.json"), 3_000, 3_000);
    expect(gardenMembers().has("bob")).toBe(true);
  });
});
