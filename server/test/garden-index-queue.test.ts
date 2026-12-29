// The pushes to the semantic index (data-api/services/gardenIndex.ts): a few
// at a time however many are asked for, a dropped call tried again, and a
// late try never undoing what was written since.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, expect, test } from "bun:test";
import { indexGardenPaths, setGardenIndexDeps, unindexGardenPath } from "../data-api/services/gardenIndex";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maurice-index-"));
const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await Bun.sleep(5); };
afterEach(() => setGardenIndexDeps(null));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

test("several hundred removals reach the index, never more than four at once", async () => {
  let now = 0, most = 0, done = 0;
  setGardenIndexDeps({ call: async () => { most = Math.max(most, ++now); await Bun.sleep(1); now--; done++; } });
  for (let i = 0; i < 300; i++) unindexGardenPath("m", path.join(dir, `gone-${i}.md`));
  await until(() => done === 300);
  expect(done).toBe(300);
  expect(most).toBe(4);
});

test("a dropped call is tried again, three times in all", async () => {
  let tries = 0;
  setGardenIndexDeps({ call: async () => { tries++; throw new Error("closed"); }, retryMs: [1, 1] });
  unindexGardenPath("m", path.join(dir, "gone.md"));
  await until(() => tries === 3);
  await Bun.sleep(20);
  expect(tries).toBe(3);
});

test("a file written again before the second try is not removed from the index", async () => {
  const file = path.join(dir, "back.md");
  const calls: boolean[] = [];
  setGardenIndexDeps({ call: async (_m, _t, a) => { calls.push(!!a.deleted); if (a.deleted) throw new Error("closed"); }, retryMs: [20, 1] });
  unindexGardenPath("m", file);
  await Bun.sleep(5);
  fs.writeFileSync(file, "x");
  indexGardenPaths("m", [file, path.join(dir, "picture.jpg")]);
  await Bun.sleep(60);
  expect(calls).toEqual([true, false]);
});
