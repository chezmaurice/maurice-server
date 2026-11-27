/**
 * INV-OPS-01 — what the definition of a hosted household's container grants
 * it. Read from the compose file every hosted household is started from: the
 * kernel capabilities are all dropped, none can be gained back, the number of
 * processes is capped, and nothing is published beyond loopback.
 * Run with `bun test`.
 */

import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const COMPOSE = path.resolve(import.meta.dir, "../../infra/container/compose.household.yml");
/** The file without its comments, so a rule described is not a rule set. */
const text = fs.readFileSync(COMPOSE, "utf-8").split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");

describe("a hosted household's container", () => {
  test("drops every capability and adds none back", () => {
    expect(text).toMatch(/\n    cap_drop:\n      - ALL\n/);
    expect(text).not.toContain("cap_add");
    expect(text).not.toContain("privileged");
  });

  test("cannot gain privileges, and has a cap on processes and on memory", () => {
    expect(text).toMatch(/\n    security_opt:\n      - no-new-privileges:true\n/);
    expect(text).toMatch(/\n    pids_limit: /);
    expect(text).toMatch(/\n    mem_limit: /);
  });

  test("publishes nothing beyond loopback, and mounts the host's secrets read-only", () => {
    const published = [...text.matchAll(/^\s+- "([^"]*:\d+)"$/gm)].map((m) => m[1]!);
    expect(published.length).toBeGreaterThan(0);
    for (const port of published) expect(port.startsWith("127.0.0.1:")).toBe(true);
    expect(text).not.toContain("docker.sock");
    expect(text).not.toMatch(/network_mode:\s*host/);
    expect(text).toContain("./secrets:/run/maurice-secrets:ro");
  });

  test("a restored archive lands owned by root, which is all the container can read", () => {
    const script = fs.readFileSync(path.resolve(import.meta.dir, "../../scripts/container.sh"), "utf-8");
    const restores = script.split("\n").filter((l) => /busybox tar -\w*x/.test(l));
    expect(restores.length).toBeGreaterThan(0);
    for (const line of restores) expect(line).toMatch(/busybox tar -o/);
  });
});
