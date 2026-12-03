/**
 * What a push into a member's notes may bring (3 December 2026). Run by git
 * itself as the `pre-receive` hook of a push served by services/gitHttp.ts,
 * with the pushed objects in quarantine: refusing here leaves nothing behind.
 *
 * A push writes files the server did not write, into the live notes the web
 * pages and the corpus read. So, on top of what git's own configuration
 * already refuses (a non-fast-forward, a deletion, a malformed object):
 *
 *   - only the branch the notes have checked out is written, nothing else;
 *   - a push must start from what the notes hold now — when Maurice wrote in
 *     between, the member pulls first (said in words rather than as git's
 *     "non-fast-forward");
 *   - no symbolic link and no submodule: a link would let the server read
 *     outside the member's notes, wherever they point;
 *   - nothing under `_maurice/`, which the night's export rewrites;
 *   - none of what the notes' .gitignore keeps out (databases, a vault's own
 *     settings and bin): they stay on each device;
 *   - no file over MAX_FILE_BYTES.
 *
 * Every refusal is printed on stderr, which git shows its user as `remote:`
 * lines, in English and French like the rest of the git answers.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { GARDEN_IGNORES } from "./gardenIgnore";

export const MAX_FILE_BYTES = 50 * 1024 * 1024;
const ZERO = /^0+$/;

type Entry = { newMode: string; newSha: string; status: string; path: string };

function git(args: string[], input?: string): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("git", args, { encoding: "utf8", input, maxBuffer: 256 * 1024 * 1024 });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** Parse `--raw -z --no-renames` output: ":old new oldsha newsha S\0path\0". */
export function parseRaw(out: string): Entry[] {
  const parts = out.split("\0");
  const entries: Entry[] = [];
  for (let i = 0; i < parts.length - 1; i++) {
    const head = parts[i].replace(/^\n+/, "");
    if (!head.startsWith(":")) continue;
    const [, newMode, , newSha, status] = head.slice(1).split(" ");
    entries.push({ newMode, newSha, status: status[0], path: parts[++i] });
  }
  return entries;
}

/** Is this path one of what GARDEN_IGNORES keeps out of the notes' repository? */
export function isIgnoredPath(p: string): boolean {
  const segments = p.split("/");
  const name = segments[segments.length - 1];
  for (const rule of GARDEN_IGNORES) {
    if (rule.endsWith("/")) {
      if (segments.slice(0, -1).includes(rule.slice(0, -1))) return true;
    } else if (rule.startsWith("*")) {
      if (name.endsWith(rule.slice(1))) return true;
    } else if (name === rule) return true;
  }
  return false;
}

/** The reasons to refuse these entries, one line each (empty: accept). */
export function refusals(entries: Entry[], sizeOf: (sha: string) => number): string[] {
  const out = new Set<string>();
  for (const e of entries) {
    if (e.path === "_maurice" || e.path.startsWith("_maurice/")) {
      out.add(`${e.path}: _maurice/ is written by Maurice every night — leave it as it is.`);
      continue;
    }
    if (e.status === "D") continue;
    if (e.newMode === "120000") out.add(`${e.path}: symbolic links are not accepted.`);
    else if (e.newMode === "160000") out.add(`${e.path}: submodules are not accepted.`);
    else if (e.path === ".gitmodules") out.add(`${e.path}: submodules are not accepted.`);
    else if (isIgnoredPath(e.path)) out.add(`${e.path}: databases and vault settings stay on your device (see .gitignore).`);
    else if (sizeOf(e.newSha) > MAX_FILE_BYTES) out.add(`${e.path}: over ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
  }
  return [...out];
}

function sizes(shas: string[]): Map<string, number> {
  const map = new Map<string, number>();
  if (!shas.length) return map;
  const r = git(["cat-file", "--batch-check=%(objectname) %(objectsize)"], shas.join("\n") + "\n");
  for (const line of r.stdout.split("\n")) {
    const [sha, size] = line.split(" ");
    if (sha && size) map.set(sha, Number(size));
  }
  return map;
}

function refuse(lines: string[]): never {
  process.stderr.write(
    "\nPush refused — envoi refusé:\n" + lines.map((l) => `  ${l}\n`).join("") + "\n",
  );
  process.exit(1);
}

function main() {
  const input = readFileSync(0, "utf8");
  const head = git(["symbolic-ref", "-q", "HEAD"]).stdout.trim();
  for (const line of input.split("\n").filter(Boolean)) {
    const [oldSha, newSha, ref] = line.split(" ");
    if (ref !== head) {
      refuse([`${ref}: only ${head.replace("refs/heads/", "")} can be pushed to these notes.`]);
    }
    if (ZERO.test(newSha)) refuse([`${ref}: these notes cannot be deleted by a push.`]);
    if (ZERO.test(oldSha)) refuse([`${ref}: these notes have no branch to push to yet; clone them first.`]);
    if (git(["merge-base", "--is-ancestor", oldSha, newSha]).status !== 0) {
      refuse([
        "Maurice has written in your notes since your last pull: pull, then push again.",
        "Maurice a écrit dans vos notes depuis votre dernier pull : faites un pull, puis renvoyez.",
      ]);
    }
    const raw =
      git(["log", "--raw", "-z", "--no-renames", "--no-merges", "--format=", `${oldSha}..${newSha}`]).stdout +
      git(["diff", "--raw", "-z", "--no-renames", oldSha, newSha]).stdout;
    const entries = parseRaw(raw);
    const known = sizes([...new Set(entries.filter((e) => e.status !== "D").map((e) => e.newSha))]);
    const why = refusals(entries, (sha) => known.get(sha) ?? 0);
    if (why.length) refuse(why);
  }
}

if (import.meta.main) main();
