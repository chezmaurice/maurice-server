/**
 * Any service can be the first one loaded. Several reach each other, and a
 * constant read at load time from a module that is not ready yet throws: the
 * server always starts by the same file and never sees it, a script or a test
 * that starts by another one does.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SERVICES = resolve(import.meta.dir, "../src/services");

test("every service loads first", async () => {
  const left = readdirSync(SERVICES).filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts"));
  expect(left.length).toBeGreaterThan(100);
  const failed: string[] = [];
  const worker = async () => {
    for (let f = left.pop(); f; f = left.pop()) {
      const dir = mkdtempSync(join(tmpdir(), "maurice-order-"));
      const p = Bun.spawn([process.execPath, "-e", `await import(${JSON.stringify(join(SERVICES, f))}); process.exit(0);`], {
        env: { ...process.env, MAURICE_DATA_DIR: dir }, stdout: "ignore", stderr: "pipe",
      });
      const said = await new Response(p.stderr).text();
      if ((await p.exited) !== 0) failed.push(`${f}: ${said.match(/\w*Error: .*/)?.[0] ?? said.slice(-200)}`);
      rmSync(dir, { recursive: true, force: true });
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  expect(failed).toEqual([]);
}, 120_000);
