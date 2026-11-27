// INV-DEP-01 — Calibre-Web has a Python environment of its own. It pins the
// libraries it uses below a ceiling; installed with the gateway and the tools
// it held their copies (the PDF reader of the mail tool among them) at
// versions with published defects. These read the install files: nothing
// installs it into the shared environment, and its launcher looks in its own
// environment first.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const repo = join(import.meta.dir, "..", "..");
const read = (p: string) => readFileSync(join(repo, p), "utf8");
/** A file's lines that do something: no comments, no blanks. */
const active = (p: string) => read(p).split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));

test("no shared requirements file installs Calibre-Web", () => {
  for (const p of [
    "infra/container/requirements.txt",
    "tools/mcp_gateway/requirements.txt",
    "tools/mcp_gateway/requirements-tools.txt",
    "tools/corpus/requirements.txt",
  ]) {
    expect(active(p).filter((l) => /^calibreweb\b/i.test(l))).toEqual([]);
  }
  expect(active("scripts/install_repo_env.sh").filter((l) => /pip install.*calibreweb/i.test(l))).toEqual([]);
});

test("the image and the Mac install it in an environment of its own, at one version", () => {
  const docker = read("infra/container/Dockerfile");
  const version = docker.match(/ARG CALIBRE_WEB_VERSION=(\S+)/)?.[1];
  expect(version).toBeTruthy();
  expect(docker).toContain("python3 -m venv /opt/calibre-web");
  expect(docker).toContain('/opt/calibre-web/bin/pip install --no-cache-dir "calibreweb==${CALIBRE_WEB_VERSION}"');
  const mac = read("scripts/install-calibre-web.sh");
  expect(mac).toContain(`VERSION="${version}"`);
  expect(mac).toContain('VENV_DIR="$ROOT/.venv-calibre-web"');
});

test("the launcher looks in Calibre-Web's own environment before the shared one", () => {
  const lines = active("scripts/start-calibre-web.sh");
  const at = (needle: string) => lines.findIndex((l) => l.includes(needle));
  expect(at("$REPO/.venv-calibre-web/bin/cps")).toBeGreaterThan(-1);
  expect(at("/opt/calibre-web/bin/cps")).toBeGreaterThan(-1);
  expect(at("$REPO/.venv-calibre-web/bin/cps")).toBeLessThan(at("$REPO/.venv/bin/cps"));
  expect(at("/opt/calibre-web/bin/cps")).toBeLessThan(at("/opt/venv/bin/cps"));
});
