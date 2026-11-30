// INV-DEP-01 — the image installs its Python packages from a locked list:
// every package at one exact version, with the hashes of its files, and
// nothing outside the list. These read the files: the image is built from the
// list with --require-hashes, every line of the list is exact and hashed, and
// the list holds every package the requirements files ask for, at a version
// they allow. scripts/lock-python.sh writes the list; the dependency audit
// reads it.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const repo = join(import.meta.dir, "..", "..");
const read = (p: string) => readFileSync(join(repo, p), "utf8");
const canonical = (name: string) => name.toLowerCase().replace(/[-_.]+/g, "-");

/** The locked list: name → { version, hashes }. A line that is not exact or carries no hash throws. */
function locked(): Map<string, { version: string; hashes: number }> {
  const out = new Map<string, { version: string; hashes: number }>();
  const entries = read("infra/container/requirements.lock").replace(/\\\n/g, " ").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  for (const e of entries) {
    const m = e.match(/^([A-Za-z0-9_.-]+)==([^\s;]+)/);
    if (!m) throw new Error(`not an exact version: ${e.slice(0, 60)}`);
    const hashes = (e.match(/--hash=sha256:[0-9a-f]{64}/g) ?? []).length;
    if (!hashes) throw new Error(`no hash: ${m[1]}`);
    out.set(canonical(m[1]!), { version: m[2]!, hashes });
  }
  return out;
}

/** What a requirements file asks for, following its `-r` lines: name → the floor it gives, if any. */
function asked(p: string, out = new Map<string, string | null>()): Map<string, string | null> {
  for (const raw of read(p).split("\n")) {
    const [spec, marker] = raw.replace(/#.*/, "").split(";");
    const line = spec!.trim();
    // A line with a condition (an older Python, another system) is not asked of the image.
    if (!line || marker?.trim()) continue;
    const include = line.match(/^-r\s+(\S+)/);
    if (include) { asked(join(p, "..", include[1]!), out); continue; }
    const m = line.match(/^([A-Za-z0-9_.-]+)\s*(.*)$/);
    if (!m) throw new Error(`not read: ${raw}`);
    const floor = m[2]!.match(/(?:>=|==)\s*([0-9][^,\s]*)/)?.[1] ?? null;
    const name = canonical(m[1]!);
    const before = out.get(name);
    out.set(name, floor && before && atLeast(before, floor) ? before : floor ?? before ?? null);
  }
  return out;
}

const parts = (v: string) => v.split(".").map((x) => parseInt(x, 10) || 0);
function atLeast(version: string, floor: string): boolean {
  const a = parts(version), b = parts(floor);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

test("the image installs the locked list, and refuses what it does not name", () => {
  const docker = read("infra/container/Dockerfile");
  expect(docker).toContain("pip install --no-cache-dir --require-hashes -r /build/infra/container/requirements.lock");
  // No other install into the tools' environment: the remaining `pip install`s are pip itself and Calibre-Web's own.
  const installs = docker.split("\n").filter((l) => /pip install/.test(l) && !l.trim().startsWith("#"));
  expect(installs.filter((l) => !/--upgrade pip|--require-hashes|calibreweb==/.test(l))).toEqual([]);
});

test("every line of the list is one exact version with its hashes", () => {
  const list = locked();
  expect(list.size).toBeGreaterThan(50);
});

test("the list holds everything the requirements files ask for, at a version they allow", () => {
  const list = locked();
  const wants = asked("infra/container/requirements.txt");
  expect(wants.size).toBeGreaterThan(30);
  const missing: string[] = [], below: string[] = [];
  for (const [name, floor] of wants) {
    const got = list.get(name);
    if (!got) missing.push(name);
    else if (floor && !atLeast(got.version, floor)) below.push(`${name} ${got.version} < ${floor}`);
  }
  expect(missing).toEqual([]);
  expect(below).toEqual([]);
});

test("the audit reads the same list", () => {
  expect(read(".github/workflows/dependency-audit.yml")).toContain("--requirement infra/container/requirements.lock --require-hashes");
});
